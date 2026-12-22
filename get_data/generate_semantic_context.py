"""Generate a semantic context file for the AMEND database (queried with DuckDB in the browser).

Produces docs/assets/db_semantic_context.txt, a plain-text file that is fetched
by the AI Analysis page and injected into the LLM system prompt in place of the
raw CREATE TABLE statements. The format follows the LangChain SQLDatabase pattern:
schema + sample rows + AMEND-specific semantic notes.

Run from the get_data/ directory after assemble_db.py:
    conda run -n amend_python python generate_semantic_context.py [AMEND.db]
"""

import re
import sqlite3
import sys
from datetime import date

from parquet_types import column_types

# ─── Per-table descriptions ────────────────────────────────────────────────────
TABLE_DESCRIPTIONS = {
    'MAEEADP_CSO': (
        'EEA Data Portal: Combined Sewer Overflow (CSO) and Sanitary Sewer Overflow (SSO) '
        'discharge incidents reported to MassDEP. Each row is one discharge event at a '
        'specific outfall. Key fields: waterBody, municipality, volumeOfEvent / volumnOfEvent (gallons), '
        'latitude/longitude, incidentDate, Year. '
        'IMPORTANT: Data spans June 2022 to present — years available: {cso_year_range}. '
        'Do NOT assume data ends in an earlier year; always query the full range and check MAX(Year) if unsure.'
    ),
    'MAEEADP_Enforcement': (
        'EEA Data Portal: MassDEP enforcement actions against regulated entities, 1996–present. '
        'Each row is one action. Key fields: Town, Program, EnforcementType, PenaltyAssessed, '
        'FacilityId, FacilityName, EnforcementDate. Use with MAEEADP_Facility via FacilityId.'
    ),
    'MAEEADP_Facility': (
        'EEA Data Portal: Regulated facilities tracked by MassDEP/EEA. '
        'Key fields: Id (joins to FacilityId in other tables), Town, FacilityType, '
        'FacilityName, Program, Active.'
    ),
    'MAEEADP_Inspection': (
        'EEA Data Portal: MassDEP inspection records for regulated facilities. '
        'Key fields: Town, Program, FacilityId, FacilityName, InspectionType, InspectionDate.'
    ),
    'MAEEADP_Permit': (
        'EEA Data Portal: Environmental permits issued by MassDEP. '
        'Key fields: Town, PermitType, Subtype, Program, Status, FacilityId, FacilityName, '
        'FinalDecisionDate.'
    ),
    'MAEEADP_DrinkingWater': (
        'EEA Data Portal: Annual drinking water quality monitoring results by water system. '
        'Key fields: Year, PWSName (public water system name), ContaminantGroup, Result.'
    ),
    'MADEP_enforcement': (
        'Historical MassDEP enforcement actions extracted from annual reports (through 2017). '
        'Different schema from MAEEADP_Enforcement. Contains fine amounts and topic labels. '
        'Key fields: Year, Date, Fine, municipality. Boolean columns (order_*, law_*) indicate '
        'action type and applicable law.'
    ),
    'MADEP_staff': (
        'MassDEP staffing roster from MA Comptroller/VisibleGovernment data (through 2016). '
        'Each row is one employee-year. Key fields: CalendarYear, EmployeeName, JobTitle, '
        'Earnings, Seniority.'
    ),
    'MADEP_staff_Comptroller': (
        'MassDEP staffing data from MA Comptroller payroll via SODA API (more recent, '
        'updated weekly). Each row is one employee-year. Key fields: year, name_first, '
        'name_last, position_title, pay_total_actual, pay_base_actual.'
    ),
    'MassBudget_summary': (
        'Annual MA environmental agency budget totals (FY2001–present). PREFERRED table for '
        'budget trend queries. Key fields: Year, FiscalYear, DEPAdministration_inf_float '
        '(inflation-adjusted DEP budget), TotalBudget_inf_float, GovernorsBudget.'
    ),
    'MassBudget_infadjusted': (
        'MA environmental budget line items, inflation-adjusted. Wide-format pivot: each '
        'column is a fiscal year (FY01_float through FY24_Sen_float). Use MassBudget_summary '
        'instead for simpler trend queries.'
    ),
    'MassBudget_noinfadjusted': (
        'MA environmental budget line items, nominal dollars (not inflation-adjusted). '
        'Wide-format pivot. Use MassBudget_summary for trend queries.'
    ),
    'EPARegion1_permits': (
        'EPA Region 1 NPDES (water discharge) permit listings for MA facilities. '
        'Key fields: Facility_Name, Permit_Number, Date_of_Issuance, Watershed, State, Stage.'
    ),
    'ECOS_budgets': (
        'ECOS (Environmental Council of the States) budget survey comparing state environmental '
        'agency budgets nationally. Data covers FY2009–FY2023 from four published Green Reports. '
        'Key fields: State (full name, e.g. "Massachusetts"), BudgetDetail (spending category, '
        'e.g. "Environmental Agency Budget", "Amount from Federal Government"), value (dollars), Year. '
        'Values are total dollar amounts, not per-capita. To compute per-capita spending, '
        'join to Census_statepop on State name and divide by the population for that year. '
        'IMPORTANT: the latest ECOS Year is \'2023\' (Census_statepop goes to 2024, but there is '
        'no ECOS 2024). Year is TEXT and some values end in "_old" (superseded figures from an '
        'earlier report): exclude them with Year NOT LIKE \'%_old\'. Each state has one row per '
        'BudgetDetail per year, so filter to one category (usually '
        'BudgetDetail = \'Environmental Agency Budget\') rather than summing all rows, which '
        'mixes dollars and percents. Example: SELECT e.State, TRY_CAST(e.value AS DOUBLE) / p."2023" '
        'AS per_capita FROM ECOS_budgets e JOIN Census_statepop p ON p.State = e.State '
        'WHERE e.Year = \'2023\' AND e.BudgetDetail = \'Environmental Agency Budget\' '
        'ORDER BY per_capita DESC.'
    ),
    'MA_precipitation_daily': (
        'Daily precipitation averages across Massachusetts weather stations (NOAA ACIS). '
        'Key fields: date (YYYY-MM-DD), precip_in_avg (inches), n_stations.'
    ),
    'NECIR_CSO_2011': (
        'New England Center for Investigative Reporting: CSO outfall locations and 2011 '
        'discharge volumes. Key fields: Municipality, DischargesBody, 2011_Discharges_MGal, '
        'Latitude, Longitude.'
    ),
    'Census_ACS': (
        'Census American Community Survey data for MA subdivisions. '
        'Key fields: Subdivision, population_acs52014, per_capita_income_acs52014.'
    ),
    'Census_statepop': (
        'US state population estimates by year (2000–2024). Wide format: one row per state, '
        'year columns named as integers (e.g. "2014", "2020"). State column contains full names '
        'matching ECOS_budgets.State (e.g. "Massachusetts"). To join with ECOS_budgets for a '
        'specific year, reference the year column directly: '
        'JOIN Census_statepop p ON p.State = e.State ... e.value / p."2020" AS per_capita. '
        'Sources: Census intercensal 2000–2009, vintage-2019 2010–2019, vintage-2024 2020–2024.'
    ),
    'SSAWages': (
        'Social Security Administration Average Wage Index by year (used to adjust '
        'staffing pay for inflation). Key fields: Year, AWI, Average amount.'
    ),
    'EPA_EJSCREEN_2017': (
        'EPA EJScreen environmental justice screening data for MA census block groups (2017). '
        '150+ columns of demographic and environmental burden percentiles. '
        'Key fields: ID (GEOID), STATE_NAME, MINORPCT, LOWINCPCT, PM25, CANCER, RESP, PNPL. '
        'Percentile columns prefixed P_, indicator columns prefixed B_, text labels prefixed T_.'
    ),
    'EPA_EJSCREEN_2023': (
        'EPA EJScreen environmental justice screening data for MA census block groups (2023). '
        '150+ columns. Similar structure to EPA_EJSCREEN_2017 with additional indicators. '
        'Key fields: ID (GEOID), STATE_NAME, CNTY_NAME, MINORPCT, LOWINCPCT, PM25, CANCER.'
    ),
    'CSO_WatershedMapping': (
        'Lookup table mapping each MAEEADP_CSO.waterBody value to its containing major '
        'MA watershed (matching the GeoJSON polygon names in the watershed choropleth map). '
        'JOIN: MAEEADP_CSO.waterBody = CSO_WatershedMapping.waterBody. '
        'Use this table whenever producing a watershed-level choropleth of CSO data. '
        'watershed values match the short ALL-CAPS names in the GeoJSON '
        '(e.g. MYSTIC, CHARLES, BLACKSTONE, MERRIMACK). watershed is NULL for the catch-all "Other" entry.'
    ),
    'EPA_303d_Impairments': (
        'MassGIS / EPA ATTAINS: Massachusetts 303(d) Integrated List of Waters. '
        'Section 303(d) of the Clean Water Act requires MA to identify waterbodies that fail '
        'to meet water quality standards. MA submits a biennial Integrated List to EPA on '
        'April 1 of even-numbered years; EPA typically approves it within 6-18 months. '
        'Available cycles: 2010, 2012, 2014, 2016, 2018, 2022 (2020 not published by MassGIS; '
        '2024/2026 cycle is in draft as of April 2026). '
        'One row per (assessment unit x designated use x impairment cause x reporting cycle). '
        'Key fields: reportingCycle (year), auId (assessment unit ID), waterbody (name), '
        'watershed (MA watershed name), waterType, category (1/2/3/4A/4B/4C/5 — see below), '
        'designatedUse, attainment, cause (specific pollutant or stressor), hasTmdl. '
        'Category meanings: 1=Fully Supporting, 2=Attaining some uses, others not assessed, 3=Insufficient info, '
        '4A=Impaired+TMDL completed, 4B=Impaired+other plan, 4C=Impaired but not by a pollutant (no TMDL required), '
        '5=Impaired+TMDL needed (the 303(d) list proper). '
        'A TMDL (Total Maximum Daily Load) is a cleanup plan. hasTmdl=1 means category is 4A. '
        'Join to MAEEADP_CSO via CSO_303d_Mapping (39 of 56 CSO waterbodies matched). '
        'Key question: Are CSO operators discharging into already-impaired waters?'
    ),
    'CSO_303d_Mapping': (
        'Lookup table: manually verified mapping from CSO waterBody names (ALL CAPS, from MAEEADP_CSO) '
        'to 303(d) waterbody names (mixed case, from EPA_303d_Impairments). '
        '39 of 56 CSO-reporting waterways are matched; unmatched ones are absent from this table. '
        'IMPORTANT: This table has ONLY TWO columns: csoWaterBody and waterbody303d. '
        'It has NO reportingCycle, NO hasTmdl, NO attainment, NO category column. '
        'Those columns live in EPA_303d_Impairments. Always apply reportingCycle filters to '
        'EPA_303d_Impairments, never to CSO_303d_Mapping. '
        'Join: MAEEADP_CSO.waterBody = CSO_303d_Mapping.csoWaterBody, '
        'then CSO_303d_Mapping.waterbody303d = EPA_303d_Impairments.waterbody. '
        'Note: one waterbody name may correspond to multiple assessment units (AUs) in EPA_303d_Impairments '
        'since large rivers are divided into segments.'
    ),
    'MS4_AnnualReports': (
        'AI-extracted structured data from Massachusetts MS4 (Municipal Separate Storm Sewer System) annual compliance reports '
        'submitted to EPA Region 1. One row per report (~1787 rows covering FY2019–FY2026, 316 municipalities). '
        'Fields cover all six Minimum Control Measures (MCMs): MCM1 public education, MCM2 public participation, '
        'MCM3 IDDE (illicit discharge detection), MCM4 construction site inspections, MCM5 post-construction BMP inspections, '
        'MCM6 pollution prevention. '
        'IMPORTANT: permit_year is null for ~35% of reports where report_year is also null (Gemini could not extract it). '
        'permit_year_imputed=1 where permit_year was imputed from report_year. '
        'For trend analysis use report_year (2019–2026) rather than permit_year. '
        'mcm3_count_type distinguishes current_period vs cumulative_since_permit_start counts — '
        'filter to current_period for trend analysis. '
        'extraction_confidence (high/medium/low) reflects AI extraction quality; exclude low for analysis. '
        'municipality_normalized is uppercased with "Town of"/"City of" prefix stripped for joins to MAEEADP_CSO.municipality. '
        'TMDL data is in the separate MS4_TMDL table (joined on source_url).'
    ),
    'MS4_TMDL': (
        'Exploded TMDL (Total Maximum Daily Load) waterbody entries from MS4 annual reports. '
        'One row per (municipality, report_year, waterbody, pollutant) combination. '
        'Joined to MS4_AnnualReports on source_url. '
        'IMPORTANT: only rows where tmdl_municipality_specific=1 in MS4_AnnualReports reflect municipality-specific obligations '
        '(many municipalities list the general permit TMDL table, not their own applicable TMDLs). '
        'Only rows where BOTH reduction_achieved_lbs_per_year AND wasteload_allocation_lbs_per_year are non-null '
        'have quantitative progress data suitable for analysis. '
        'Charles River phosphorus dominates the quantitative data; other watersheds have fewer records.'
    ),
    'MA_Lobbying_Employers': (
        'MA Secretary of State lobbying disclosures: one row per (lobbying firm, client/employer, semi-annual filing period). '
        'CRITICAL DISTINCTION: entity_name = the lobbying firm (e.g. "Smith & Jones Lobbying LLC"); '
        'client_name = the actual employer paying for lobbying (e.g. "National Grid USA"). '
        'Always use client_name for employer-level analysis. '
        'Key fields: entity_name, client_name, year, period_end, compensation (dollars paid by client to firm for that '
        'H1/H2 filing — sum both periods for an annual total), reg_type (registration type). '
        'period_end is the last day of the filing period (Jun 30 for H1, Dec 31 for H2); a client that recurs in '
        'both H1 and H2 filings from the same entity in the same year has TWO rows, one per period — do not assume '
        'one row per (entity_name, client_name, year). '
        'Data covers 2009–present; older years have sparse compensation data. '
        'Join to MA_Lobbying_Bills on (entity_name, client_name, year) to see which bills a client lobbied '
        '(add period_end too for period-exact joins). '
        'IMPORTANT: this table has NO spending column called total_expenditure — the column is compensation.'
    ),
    'MA_Lobbying_Bills': (
        'MA SoS lobbying disclosures: fact table linking employers to bills they lobbied. '
        'One row per (entity_name, client_name, general_court, bill_number, year, period_end) — see period_end note below. '
        'CRITICAL DISTINCTION: entity_name = lobbying firm; client_name = paying employer. '
        'Key fields: entity_name, client_name, year, period_end, general_court, bill_number, bill_id, bill_prefix, '
        'bill_title, position ("Support", "Oppose", "Neutral", or empty), chamber, amount (per-bill spend if reported). '
        'period_end is the last day of the filing period (Jun 30 for H1, Dec 31 for H2); the same bill/client can '
        'appear once per filing period the entity lobbied it in. '
        'bill_id is a derived column combining bill_prefix + bill_number (e.g. H1234, S5678). '
        'bill_prefix is derived from chamber: "House Bill"/"HB" → "H"; "Senate Bill"/"SB" → "S"; '
        '"House Docket"/"HD" → "HD"; "Senate Docket"/"SD" → "SD". '
        'PREFERRED join to MA_Lobbying_Bills_Scored: use (bill_id, general_court) — '
        'do NOT use (bill_number, general_court) alone as H and S bills can share the same integer bill_number. '
        'Join to MA_Legislature_Bills on (bill_id, general_court) for passed status. '
        'Join to MA_Lobbying_Employers on (entity_name, client_name, year) for total compensation '
        '(add period_end too for period-exact joins). '
        'IMPORTANT: this table has NO single spending column — compensation lives in MA_Lobbying_Employers.'
    ),
    'MA_Legislature_Bills': (
        'MA Legislature OpenAPI: one row per bill. '
        'Key fields: bill_id (full prefixed ID, e.g. H1234, S5678), bill_number (integer), bill_prefix (H/S/HD/SD), '
        'general_court (session number), title (bill title), sponsor_name, status (final status text), '
        'passed (1 if signed/enacted, 0 otherwise). '
        'PREFERRED join to MA_Lobbying_Bills: JOIN ON (bill_id, general_court) — '
        'do NOT use (bill_number, general_court) as H and S bills can share the same integer. '
        'NOTE: environmental relevance scoring lives in MA_Lobbying_Bills_Scored, not here.'
    ),
    'MA_Lobbying_Bills_Scored': (
        'Environmental relevance scores for MA lobbying bills, derived from Gemini embeddings. '
        'One row per unique (bill_number, general_court). '
        'Key fields: bill_number, general_court, bill_title, bill_id (e.g. H1234), '
        'env_relevance_score (float; differential cosine similarity to env vs non-env example bills; '
        'higher = more environmentally relevant), '
        'is_environmental (1 if env_relevance_score >= 0.05), '
        'cluster_id (integer topic cluster 0–24; -1 = unassigned; 25 clusters total). '
        'Join to MA_Lobbying_Bills on (bill_number, general_court) to find which clients lobbied env bills. '
        'Join to MA_Bill_Cluster_Labels on cluster_id for human-readable cluster topic labels. '
        'IMPORTANT: is_environmental is per-bill; no cluster is purely environmental.'
    ),
    'MA_Bill_Cluster_Labels': (
        'Topic cluster labels for MA lobbying bill clusters derived from k-means on Gemini embeddings. '
        'One row per cluster_id (0–24); 25 clusters total. '
        'Key fields: cluster_id (join key to MA_Lobbying_Bills_Scored.cluster_id), '
        'label (3–5 word topic description, e.g. "Massachusetts Clean Energy Transition"), '
        'n_bills (total bills in cluster), n_env_bills (environmental bills in cluster). '
        'IMPORTANT: this table has NO bill_number or general_court column — it is a lookup table only. '
        'To get bills by topic, join MA_Lobbying_Bills_Scored on cluster_id, then join MA_Lobbying_Bills.'
    ),
    'MA_Lobbying_Lobbyists': (
        'Maps individual lobbyists to the entity (firm) that employs them, per year, with the salary '
        'the entity paid that lobbyist. One row per (lobbyist_name, entity_name, year). '
        'Use to see who works for which firm. NOTE: salary here is the entity-to-lobbyist payment '
        '(internal cost), which is SEPARATE from client compensation in MA_Lobbying_Employers — do not '
        'add salaries to client compensation when totaling lobbying spend.'
    ),
    'MA_Lobbying_CampaignContributions': (
        'Political campaign contributions made by lobbyists, disclosed in their lobbying reports. '
        'One row per contribution: date, lobbyist_name (the donor), recipient_name (candidate/committee), '
        'office_sought, amount, plus the reporting entity_name and year. '
        'Use to analyze lobbyist donations to legislators/candidates. Independent of bills and compensation.'
    ),
    'MA_Lobbying_Expenses': (
        'Itemized lobbying expenses reported by entities. One row per expense: expense_type '
        "(one of 'operating', 'meals_entertainment_travel', 'additional'), date, payee, description, amount, "
        'plus reporting entity_name and year. Blank $0 template rows are excluded. '
        'Separate from client compensation (MA_Lobbying_Employers) and salaries (MA_Lobbying_Lobbyists).'
    ),
    'MA_Lobbying_ClientPurposes': (
        'Per-client annual summary from the registrant summary page: the annual amount a client paid and '
        'a free-text purpose-of-employment description of what was lobbied for. '
        'One row per (entity_name, client_name, year). The purpose text is richer than bill titles and good '
        'for topic search. The amount is the summary-page annual per-client total (often a cleaner single '
        'figure than summing per-period rows in MA_Lobbying_Bills).'
    ),
}

# ─── Column-level notes for key tables ────────────────────────────────────────
COLUMN_NOTES = {
    'MS4_AnnualReports': {
        'mcm3_count_type': 'Filter to current_period for trend analysis; cumulative_since_permit_start reporters inflate year-over-year counts.',
        'tmdl_municipality_specific': 'Only True/1 rows reflect municipality-specific TMDL obligations. Many municipalities copy the general permit TMDL list (False/0), which is not analytically meaningful.',
        'municipality': 'Mixed case with "Town of"/"City of" prefix (e.g. "Town of Palmer"). Use municipality_normalized for joins.',
        'municipality_normalized': 'Uppercased, prefix-stripped municipality name for joining to MAEEADP_CSO.municipality.',
        'report_year': 'Null for ~35% of records where Gemini could not extract it from the PDF. Use for trend analysis.',
        'permit_year': 'Null where report_year is also null. permit_year_imputed=1 where derived from report_year.',
        'extraction_confidence': 'high/medium/low. Exclude low records from analysis.',
        'mcm3_outfalls_total': '~72% null. Absence may indicate an incomplete outfall inventory (a core MCM3 permit deliverable due by Permit Year 3/FY2021) or a reporting omission. Cannot compute outfall screening rate without this field.',
        'mcm3_outfalls_screened': '~72% null (mirrors mcm3_outfalls_total missingness). Only compute screening rate (mcm3_outfalls_screened / mcm3_outfalls_total) when both are non-null and mcm3_outfalls_total > 0.',
        'system_mapping_pct_complete': 'Raw reported mapping completion %. ~58% null. Non-monotonic: municipalities sometimes report lower values in later years due to methodology changes (e.g. switching from % pipe miles to % outfalls), not actual unmapping.',
        'system_mapping_pct_display': 'Forward-imputed version of system_mapping_pct_complete — running historical maximum per municipality, propagated forward across years where the municipality did not report the field. Non-null for all years after a municipality first reports. Use for trend analysis; use raw column only when investigating individual reports.',
    },
    'MS4_TMDL': {
        'reduction_achieved_lbs_per_year': 'Null for most rows — only municipalities with quantitative TMDL targets report this. Phosphorus is the dominant pollutant with quantitative data (Charles River watershed).',
        'wasteload_allocation_lbs_per_year': 'Null for most rows. Rows where both this and reduction_achieved_lbs_per_year are non-null are the analytically useful subset.',
        'pollutant': 'Title-cased and normalized: "Total Phosphorus" and "Phosphorous" are merged into "Phosphorus". Phosphorus accounts for >98% of reported lbs/yr reduction.',
        'waterbody': 'Free-text waterbody name as reported by municipality; spelling varies.',
    },
    'MAEEADP_CSO': {
        'waterBody': 'ALL CAPS (e.g. MYSTIC RIVER, CHARLES RIVER). Use UPPER() for filtering.',
        'municipality': 'ALL CAPS town name (e.g. BOSTON, CAMBRIDGE). Use UPPER() for filtering.',
        'volumnOfEvent': 'Discharge volume in gallons. Source data uses this misspelled name; volumeOfEvent is an alias with identical values — prefer volumeOfEvent in new queries. NULL where the reported value was a placeholder (see dataCorrections).',
        'dataCorrections': 'NULL for almost all rows. Otherwise lists impossible reported values (placeholder volumes, rainfall over 20 inches, coordinates outside Massachusetts) that were set to NULL, with the original value.',
        'volumeOfEvent': 'Discharge volume in gallons. Correctly-spelled alias for volumnOfEvent.',
        'permiteeName': 'Operator name, ALL CAPS. Spelled permiteeName (ONE "t"; there is no permitteeName column). '
                        'e.g. CITY OF NEW BEDFORD, MASSACHUSETTS WATER RESOURCES AUTHORITY.',
        'month': 'Month number of the incident. Because this column exists, GROUP BY month binds to it, NOT to a '
                 'SELECT alias named month: give a year-month alias another name (e.g. ym) or GROUP BY 1.',
        'Year': 'Calendar year as INTEGER (e.g. 2023).',
        'incidentDate': 'Format: YYYY-MM-DD HH:MM:SS datetime string (e.g. "2022-07-02 00:00:00"). NOT a plain date — use substr(incidentDate, 1, 10) to get the YYYY-MM-DD portion for date comparisons.',
        'eventType': 'Values include: "CSO – UnTreated", "CSO – Treated", "Partially Treated – Blended", "SSO – System Surcharging Under High Flow Conditions", etc. WARNING: there is NO simple "CSO" value — to filter for CSO events use: eventType LIKE \'CSO%\'',
        'latitude': '~97% of records have coordinates (filled from state outfall registry). Do NOT filter on latitude IS NOT NULL.',
        'longitude': '~97% of records have coordinates. Do NOT filter on longitude IS NOT NULL.',
    },
    'MAEEADP_Enforcement': {
        'Town': 'ALL CAPS town name. Use UPPER() for filtering.',
        'EnforcementDate': 'Format: YYYY-MM-DD string.',
        'PenaltyAssessed': 'Penalty in dollars. NULL or 0 for non-monetary actions.',
        'Program': 'Only two values: "REGULATED ACTIVITY(S)" and "WATER SUPPLY/DRINKING WATER". '
                   'Every row is a MassDEP action, so do NOT filter on Program to select DEP.',
        'FacilityId': 'Joins to MAEEADP_Facility.Id.',
    },
    'MAEEADP_Facility': {
        'Town': 'ALL CAPS town name. Use UPPER() for filtering.',
        'Id': 'Primary key. Joins to FacilityId in MAEEADP_Enforcement, MAEEADP_Inspection, MAEEADP_Permit.',
        'Active': 'Boolean: 1 = active facility.',
    },
    'MAEEADP_Inspection': {
        'Town': 'ALL CAPS town name. Use UPPER() for filtering.',
        'InspectionDate': 'Format: YYYY-MM-DD string.',
        'FacilityId': 'Joins to MAEEADP_Facility.Id.',
    },
    'MAEEADP_Permit': {
        'Town': 'ALL CAPS town name. Use UPPER() for filtering.',
        'FinalDecisionDate': 'Format: YYYY-MM-DD string.',
        'FacilityId': 'Joins to MAEEADP_Facility.Id.',
        'Status': 'e.g. Active, Expired, Terminated.',
    },
    'MADEP_enforcement': {
        'municipality': 'Mixed case town name.',
        'Fine': 'Penalty in dollars.',
        'Year': 'Calendar year of enforcement action.',
    },
    'MADEP_staff_Comptroller': {
        'year': 'Calendar year (integer).',
        'pay_total_actual': 'Total annual compensation in dollars.',
    },
    'MassBudget_summary': {
        'DEPAdministration_inf_float': 'DEP budget, inflation-adjusted to current dollars.',
        'TotalBudget_inf_float': 'Total EEA agency budget, inflation-adjusted.',
        'GovernorsBudget': "Governor's recommended budget for DEP.",
        'FiscalYear': 'Fiscal year label (e.g. FY2023).',
    },
    'CSO_WatershedMapping': {
        'waterBody': 'ALL CAPS waterBody value from MAEEADP_CSO. Joins on MAEEADP_CSO.waterBody.',
        'watershed': 'ALL CAPS major watershed name matching GeoJSON polygon (e.g. MYSTIC, CHARLES, BLACKSTONE). NULL for the "Other" catch-all row.',
    },
    'EPA_303d_Impairments': {
        'reportingCycle': 'Integer year of biennial assessment (2010, 2012, 2014, 2016, 2018, 2022). Use MAX(reportingCycle) to get most recent.',
        'auId': 'Assessment unit identifier (e.g. MA51-07). One waterbody may have multiple AUs (river segments).',
        'waterbody': 'Mixed case (e.g. "Charles River"). NOT all-caps. Use CSO_303d_Mapping for joins to MAEEADP_CSO.',
        'watershed': 'MA watershed name (mixed case, e.g. "Blackstone", "Cape Cod"). Different from CSO_WatershedMapping watershed (which is ALL CAPS short names).',
        'waterType': 'Values: RIVER, FRESHWATER LAKE, ESTUARY, COASTAL, WETLAND.',
        'category': 'Assessment category: 1=Fully Supporting, 2=Attaining, 3=Insufficient Info, 4A=TMDL completed, 4B=Other plan, 4C=Impaired but not by a pollutant (no TMDL required), 5=Impaired+TMDL needed.',
        'designatedUse': 'Designated use being assessed: Aquatic Life, Recreation, Fish Consumption, Water Supply, Shellfish Harvesting, etc.',
        'attainment': 'Whether designated use is met: "Not Supporting", "Fully Supporting", "Not Assessed", "Threatened".',
        'cause': 'Specific pollutant or stressor causing impairment (e.g. FECAL COLIFORM, PHOSPHORUS, MERCURY IN FISH TISSUE). NULL if not impaired.',
        'source': 'Probable source of impairment (e.g. Municipal point source, Urban runoff). NULL if not impaired.',
        'tmdlId': 'TMDL document identifier if a cleanup plan exists. NULL means none on record.',
        'hasTmdl': 'Derived: 1 if category is 4A (all required TMDLs completed); 0 otherwise. For the share of waters with a cleanup plan, divide by categories 4A + 5 only: 4C waters need no TMDL. Category 5 waters can have a TMDL for some pollutants (see tmdlId).',
    },
    'CSO_303d_Mapping': {
        'csoWaterBody': 'ALL CAPS waterBody value from MAEEADP_CSO. Joins on MAEEADP_CSO.waterBody.',
        'waterbody303d': 'Mixed case waterbody name from EPA_303d_Impairments. Joins on EPA_303d_Impairments.waterbody. WARNING: this table has no other columns — reportingCycle, hasTmdl, attainment all come from EPA_303d_Impairments, not this table.',
    },
    'MA_Lobbying_Employers': {
        'entity_name': 'Lobbying firm name (e.g. "Smith Advocacy LLC"). NOT the employer — use client_name for employer analysis.',
        'client_name': 'Paying employer/client (e.g. "National Grid USA"). Use this for employer-level analysis, NOT entity_name.',
        'year': 'Calendar year of the filing. Compensation data is sparse before 2019; 2019–present is complete.',
        'period_end': 'Last day of the semi-annual filing period this row reports (2026-06-30 for H1, 2026-12-31 for H2). '
                      'A client paying the same entity in both halves of a year has two rows — sum compensation across '
                      'period_end values for an annual total; do not just filter to one row per (entity_name, client_name, year).',
        'compensation': 'Dollars paid by client_name to entity_name for lobbying in that filing period (see period_end). IMPORTANT: the column is "compensation", NOT "total_expenditure".',
        'reg_type': 'Registration type (e.g. "Lobbying Entity"). Use to filter out non-employer rows if needed.',
    },
    'MA_Lobbying_Bills': {
        'entity_name': 'Lobbying firm. IMPORTANT: use client_name (not entity_name) to identify the paying employer.',
        'client_name': 'Paying employer. Join key to MA_Lobbying_Employers.client_name. Use this for all employer-level analysis.',
        'bill_number': 'Integer bill number (e.g. 1234). WARNING: H and S bills can share the same integer — '
                       'always combine with bill_id (or bill_prefix) to distinguish them.',
        'bill_id': 'Derived chamber-prefixed bill ID (e.g. H1234, S5678). '
                   'PREFERRED join key to MA_Lobbying_Bills_Scored and MA_Legislature_Bills: '
                   'JOIN ON (bill_id, general_court). NULL for rows where chamber is not H/S/HD/SD.',
        'bill_prefix': 'Derived bill chamber prefix: "H", "S", "HD", or "SD". NULL for non-standard chamber values (Executive, FY, etc.).',
        'general_court': 'MA legislative session (e.g. 193 = 2023–2024). Joins to MA_Legislature_Bills.general_court.',
        'chamber': 'Raw chamber string from SoS portal: "House Bill", "Senate Bill", "House Docket", "Senate Docket", "HB", "SB", "Executive", "FY", etc.',
        'position': 'Lobbying position: "Support", "Oppose", "Neutral", or empty string. Use for coalition/opposition analysis.',
        'year': 'Filing year. Join to MA_Lobbying_Employers on (entity_name, client_name, year) for compensation.',
        'period_end': 'Last day of the semi-annual filing period (Jun 30 for H1, Dec 31 for H2) — same bill/client can appear once per period lobbied.',
        'amount': 'Per-bill spend in dollars (often NULL — use MA_Lobbying_Employers.compensation for spending analysis).',
    },
    'MA_Legislature_Bills': {
        'bill_id': 'Full chamber-prefixed bill ID (e.g. H1234, S5678). PREFERRED join key — use (bill_id, general_court) to join to MA_Lobbying_Bills and MA_Lobbying_Bills_Scored.',
        'bill_number': 'Integer bill number. WARNING: H and S bills can share the same integer — always use bill_id for joins, not bill_number alone.',
        'bill_prefix': 'Chamber prefix: H, S, HD, or SD.',
        'general_court': 'Session number. 185=2009-10, 186=2011-12, ..., 192=2021-22, 193=2023-24, 194=2025-26.',
        'passed': '1 if the bill was signed into law or enacted; 0 if it died or is still pending.',
    },
    'MA_Lobbying_Bills_Scored': {
        'bill_number': 'MA bill number. Join key to MA_Lobbying_Bills and MA_Legislature_Bills.',
        'general_court': 'MA legislative session number. Join key to MA_Lobbying_Bills.',
        'bill_id': 'Chamber-prefixed bill ID (e.g. H1234, S567). Used for Legislature API lookups.',
        'env_relevance_score': 'Differential cosine similarity: max_sim(env_examples) - max_sim(non_env_examples). Positive = more env-like than non-env. Threshold for is_environmental is 0.05.',
        'is_environmental': '1 if env_relevance_score >= 0.05. Use this to filter to environmentally relevant bills.',
        'cluster_id': 'Topic cluster integer (0–24; 25 clusters). -1 means unassigned. Join to MA_Bill_Cluster_Labels for label.',
    },
    'MA_Bill_Cluster_Labels': {
        'cluster_id': 'Integer cluster ID (0–24). Join key to MA_Lobbying_Bills_Scored.cluster_id.',
        'label': '3–5 word topic label generated by Gemini 2.5 Flash (e.g. "Clean Energy Policy").',
        'n_bills': 'Total number of bills assigned to this cluster.',
        'n_env_bills': 'Number of bills in this cluster flagged is_environmental=1.',
    },
}

# ─── Columns to skip in sample rows (too wide / noisy) ────────────────────────
SKIP_SAMPLE_COLS = {
    'EPA_EJSCREEN_2017': {'Shape_Length', 'Shape_Area', 'OBJECTID'},
    'EPA_EJSCREEN_2023': {'Shape_Length', 'Shape_Area', 'OID_'},
    'MassBudget_infadjusted': set(),
    'MassBudget_noinfadjusted': set(),
}

# Tables to exclude from detailed schema (too wide, rarely queried directly)
SKIP_SCHEMA_TABLES = {'AMEND_metadata'}

# Tables where we show schema but skip sample rows (too wide to be useful)
SKIP_SAMPLE_TABLES = {
    'MassBudget_infadjusted', 'MassBudget_noinfadjusted',
    'EPA_EJSCREEN_2017', 'EPA_EJSCREEN_2023',
}

# Size knobs. The context is sent to the LLM on every question, so keep it lean.
SAMPLE_ROWS = 3
SAMPLE_MAX_COLS = 12
CELL_MAX_CHARS = 40
AUTO_NOTE_MAX_VALUES = 12
# pandas artifacts: never useful to the model, and "index" is a reserved word.
HIDDEN_COLS = {'index', 'Unnamed: 0'}

JOIN_RELATIONSHIPS = """
## Key Join Relationships

- **Town-level joins** (use UPPER() on both sides):
  MAEEADP_CSO.municipality ↔ MAEEADP_Enforcement.Town ↔ MAEEADP_Facility.Town ↔ MAEEADP_Inspection.Town ↔ MAEEADP_Permit.Town

- **Facility-level joins** (integer key):
  MAEEADP_Facility.Id = MAEEADP_Inspection.FacilityId = MAEEADP_Enforcement.FacilityId = MAEEADP_Permit.FacilityId

- **Staffing + budget by year**:
  MADEP_staff_Comptroller.year = MassBudget_summary.Year

- **Precipitation + CSO by month** (IMPORTANT: incidentDate is YYYY-MM-DD HH:MM:SS, date is YYYY-MM-DD — never join them directly with =, always aggregate to month first):
  WITH monthly_cso AS (
    SELECT substr(incidentDate, 1, 7) AS ym, SUM(volumnOfEvent) AS total_vol
    FROM MAEEADP_CSO WHERE eventType LIKE 'CSO%' GROUP BY 1
  ), monthly_precip AS (
    SELECT substr(date, 1, 7) AS ym, SUM(precip_in_avg) AS total_precip
    FROM MA_precipitation_daily GROUP BY 1
  )
  SELECT c.ym, c.total_vol, p.total_precip FROM monthly_cso c JOIN monthly_precip p ON c.ym = p.ym ORDER BY 1

- **CSO watershed choropleth** (use this pattern for watershed-level CSO aggregations):
  MAEEADP_CSO JOIN CSO_WatershedMapping ON MAEEADP_CSO.waterBody = CSO_WatershedMapping.waterBody
  → group by CSO_WatershedMapping.watershed → produce choropleth with geography='watersheds'

- **303(d) status or TMDL for a named waterbody** (direct lookup — do NOT use CSO_303d_Mapping):
  SELECT waterbody, hasTmdl, attainment, category FROM EPA_303d_Impairments
  WHERE waterbody LIKE '%Mystic%'
  AND reportingCycle = (SELECT MAX(reportingCycle) FROM EPA_303d_Impairments)
  → reportingCycle and hasTmdl are columns of EPA_303d_Impairments; never put them on CSO_303d_Mapping

- **EJSCREEN environmental justice + CSO by county** (no direct municipality join; use county approximation):
  SELECT e.CNTY_NAME, AVG(e.MINORPCT) AS avg_minority_pct, SUM(c.volumnOfEvent) AS total_cso_gal
  FROM MAEEADP_CSO c
  JOIN EPA_EJSCREEN_2023 e ON e.CNTY_NAME = (
    CASE UPPER(c.municipality)
      WHEN 'BOSTON' THEN 'Suffolk' WHEN 'CAMBRIDGE' THEN 'Middlesex'
      WHEN 'LOWELL' THEN 'Middlesex' WHEN 'WORCESTER' THEN 'Worcester'
      ELSE NULL END)
  WHERE c.eventType LIKE 'CSO%'
  GROUP BY e.CNTY_NAME
  NOTE: EPA_EJSCREEN_2023 has no municipality field — only CNTY_NAME (county). There is NO direct join
  between EJSCREEN and MAEEADP_CSO.municipality. Always warn the user that results are county-level approximations.

- **MS4 stormwater reports + TMDL entries** (one-to-many):
  MS4_AnnualReports JOIN MS4_TMDL ON MS4_AnnualReports.source_url = MS4_TMDL.source_url
  → use WHERE MS4_AnnualReports.tmdl_municipality_specific = 1 to filter to municipality-specific obligations
  → use WHERE MS4_TMDL.reduction_achieved_lbs_per_year IS NOT NULL for quantitative TMDL analysis

- **MS4 + CSO cross-dataset** (municipality join):
  MS4_AnnualReports.municipality_normalized = MAEEADP_CSO.municipality
  Example: SELECT m.municipality_normalized, AVG(m.mcm3_illicit_found) as avg_illicit, SUM(c.volumnOfEvent) as total_cso
  FROM MS4_AnnualReports m JOIN MAEEADP_CSO c ON m.municipality_normalized = c.municipality
  WHERE m.extraction_confidence != 'low' AND c.eventType LIKE 'CSO%' GROUP BY 1

- **Lobbying tables** (keys only; worked query patterns are in the MA_Lobbying_Bills and
  MA_Lobbying_Employers sections):
  MA_Lobbying_Bills → MA_Lobbying_Bills_Scored / MA_Legislature_Bills ON (bill_id, general_court), never (bill_number, general_court).
  MA_Lobbying_Bills → MA_Lobbying_Employers ON (entity_name, client_name, year). Spend is MA_Lobbying_Employers.compensation.

- **CSO discharges to 303(d) impaired waters** (two-step join):
  MAEEADP_CSO JOIN CSO_303d_Mapping ON MAEEADP_CSO.waterBody = CSO_303d_Mapping.csoWaterBody
  JOIN EPA_303d_Impairments ON CSO_303d_Mapping.waterbody303d = EPA_303d_Impairments.waterbody
  WHERE EPA_303d_Impairments.reportingCycle = (SELECT MAX(reportingCycle) FROM EPA_303d_Impairments)
  → shows which CSO discharge events occur in waters listed as "Not Supporting"
  Column ownership: CSO_303d_Mapping has only (csoWaterBody, waterbody303d) — it is a mapping table with no other columns.
  reportingCycle, hasTmdl, attainment, category all belong to EPA_303d_Impairments.
  NOTE: 39 of 56 CSO waterways are mapped; unmatched waterways won't appear in results.
"""

# Worked query patterns shown inside a single table's section rather than in the
# global preamble, so they are only sent to the LLM when that table is selected
# (see table selection in docs/assets/ai_analysis.js).
TABLE_QUERY_PATTERNS = {
    'MA_Lobbying_Bills': """
- **Lobbying spend on environmental bills by year** (proportional allocation):
  -- For each (entity, client, year): env_fraction = env_bills / total_bills; env_spend = compensation × env_fraction
  -- Use (bill_id, general_court) to join MA_Lobbying_Bills → MA_Lobbying_Bills_Scored (avoids H/S collision)
  WITH bill_counts AS (
    SELECT entity_name, client_name, year, COUNT(DISTINCT bill_id) AS n_all
    FROM MA_Lobbying_Bills WHERE bill_id IS NOT NULL GROUP BY entity_name, client_name, year
  ), env_counts AS (
    SELECT l.entity_name, l.client_name, l.year, COUNT(DISTINCT l.bill_id) AS n_env
    FROM MA_Lobbying_Bills l
    JOIN MA_Lobbying_Bills_Scored s ON l.bill_id = s.bill_id AND l.general_court = s.general_court
    WHERE s.is_environmental = 1
    GROUP BY l.entity_name, l.client_name, l.year
  )
  SELECT e.year, SUM(e.compensation * CAST(ec.n_env AS DOUBLE) / bc.n_all) AS env_spend
  FROM MA_Lobbying_Employers e
  JOIN bill_counts bc ON e.entity_name = bc.entity_name AND e.client_name = bc.client_name AND e.year = bc.year
  JOIN env_counts ec ON e.entity_name = ec.entity_name AND e.client_name = ec.client_name AND e.year = ec.year
  GROUP BY e.year ORDER BY e.year
  NOTE: compensation is in MA_Lobbying_Employers (column name is "compensation", NOT "total_expenditure").
  NOTE: is_environmental is in MA_Lobbying_Bills_Scored, NOT in MA_Legislature_Bills.
  NOTE: Join key between MA_Lobbying_Bills and MA_Lobbying_Employers is (entity_name, client_name, year) — three columns.
  NOTE: ALWAYS join MA_Lobbying_Bills to MA_Lobbying_Bills_Scored via (bill_id, general_court) not (bill_number, general_court).


- **Top clients on environmental bills** (most recent year):
  SELECT e.client_name, SUM(e.compensation) AS total_spend
  FROM MA_Lobbying_Employers e
  WHERE e.year = (SELECT MAX(year) FROM MA_Lobbying_Employers)
  AND EXISTS (
    SELECT 1 FROM MA_Lobbying_Bills l
    JOIN MA_Lobbying_Bills_Scored s ON l.bill_id = s.bill_id AND l.general_court = s.general_court
    WHERE l.entity_name = e.entity_name AND l.client_name = e.client_name
      AND l.year = e.year AND s.is_environmental = 1
  )
  GROUP BY e.client_name ORDER BY total_spend DESC LIMIT 15


- **Lobbying activity by topic cluster** (how many clients per cluster):
  SELECT c.label, COUNT(DISTINCT l.client_name) AS n_clients, COUNT(DISTINCT l.bill_id) AS n_bills
  FROM MA_Lobbying_Bills l
  JOIN MA_Lobbying_Bills_Scored s ON l.bill_id = s.bill_id AND l.general_court = s.general_court
  JOIN MA_Bill_Cluster_Labels c ON s.cluster_id = c.cluster_id
  GROUP BY c.label ORDER BY n_clients DESC


- **Support vs. oppose positions on environmental bills by year**:
  SELECT l.year, l.position, COUNT(DISTINCT l.client_name) AS n_clients
  FROM MA_Lobbying_Bills l
  JOIN MA_Lobbying_Bills_Scored s ON l.bill_id = s.bill_id AND l.general_court = s.general_court
  WHERE s.is_environmental = 1 AND l.position IN ('Support', 'Oppose', 'Neutral')
  GROUP BY l.year, l.position ORDER BY l.year, l.position
  NOTE: position column is on MA_Lobbying_Bills, not MA_Lobbying_Employers.


- **Bill passage rate by lobbying intensity**:
  SELECT
    CASE WHEN client_count >= 10 THEN 'Heavily lobbied (10+ clients)'
         WHEN client_count >= 3  THEN 'Moderately lobbied (3–9 clients)'
         ELSE 'Lightly lobbied (1–2 clients)' END AS lobby_tier,
    AVG(CAST(b.passed AS DOUBLE)) AS pass_rate,
    COUNT(*) AS n_bills
  FROM (
    SELECT l.bill_id, l.general_court, COUNT(DISTINCT l.client_name) AS client_count
    FROM MA_Lobbying_Bills l WHERE l.bill_id IS NOT NULL GROUP BY l.bill_id, l.general_court
  ) counts
  JOIN MA_Lobbying_Bills_Scored s ON counts.bill_id = s.bill_id AND counts.general_court = s.general_court
  JOIN MA_Legislature_Bills b ON counts.bill_id = b.bill_id AND counts.general_court = b.general_court
  WHERE s.is_environmental = 1
  GROUP BY lobby_tier
""",
    'MA_Lobbying_Employers': """
- **Top clients (employers) by total lobbying spend** (most recent year):
  SELECT e.client_name, SUM(e.compensation) AS total_spend
  FROM MA_Lobbying_Employers e
  WHERE e.year = (SELECT MAX(year) FROM MA_Lobbying_Employers)
    AND e.client_name != 'Total salaries received'
  GROUP BY e.client_name
  ORDER BY total_spend DESC LIMIT 15
  NOTE: use client_name (paying employer), NOT entity_name (lobbying firm).


- **Lobbying spend vs. enforcement count by year** (dual-axis):
  WITH spend AS (
    SELECT year, SUM(compensation) AS lobbying_spend FROM MA_Lobbying_Employers
    WHERE client_name != 'Total salaries received' GROUP BY year
  ), enforcement AS (
    SELECT CAST(substr(EnforcementDate, 1, 4) AS INTEGER) AS year, COUNT(*) AS n_actions FROM MAEEADP_Enforcement GROUP BY 1
  )
  SELECT s.year, s.lobbying_spend, e.n_actions FROM spend s LEFT JOIN enforcement e ON s.year = e.year ORDER BY s.year
""",
}

GLOBAL_NOTES = """
## Global Data Notes

- **SQL dialect: DuckDB** (not SQLite). LIKE is case-sensitive: use ILIKE, or UPPER() on both sides.
  `/` returns a decimal (`//` is integer division). Window functions and QUALIFY are supported.
  SQLite's julianday(), datetime(), date('now') and total() do not exist: use current_date,
  date_diff('day', a, b), sum(). VARCHAR columns holding numbers need TRY_CAST(col AS DOUBLE).
  Every non-aggregated SELECT column must be in GROUP BY. In GROUP BY, a name that is also a table
  column means the column, not your SELECT alias: prefer GROUP BY 1, 2 or aliases unlike column names.

- **ALL CAPS strings**: Geographic text fields (municipality, Town, waterBody, DischargesBody) are stored in ALL CAPS.
  Always filter with: WHERE UPPER(column) = UPPER('value')  or  WHERE UPPER(column) LIKE UPPER('%value%')

- **Preferred tables for common queries**:
  - CSO discharges → MAEEADP_CSO
  - Enforcement actions (recent) → MAEEADP_Enforcement
  - Enforcement with fines/topics (historical, through 2017) → MADEP_enforcement
  - Staffing (recent) → MADEP_staff_Comptroller
  - Budget trends → MassBudget_summary (not the wide infadjusted/noinfadjusted tables)
  - Environmental justice → EPA_EJSCREEN_2023 (more current than 2017)

- **EJSCREEN joins**: EPA_EJSCREEN_2023 is at the census block group level (ID is a 12-digit FIPS code).
  It has NO municipality or town field. CNTY_NAME is county-level. There is NO direct join to CSO municipality names.
  To connect EJ data to CSO events, the best approach is to aggregate EJSCREEN to county level using CNTY_NAME
  and match to CSO data aggregated by UPPER(municipality) → county via a manual lookup, OR note the limitation
  to the user and provide county-level results instead of town-level.
  Census_ACS.Subdivision contains MA town names in Title Case (e.g. "Lowell") that can be UPPER()-compared to
  MAEEADP_CSO.municipality, but Census_ACS has no EJSCREEN percentile data.

- **Date formats**: InspectionDate, EnforcementDate, FinalDecisionDate are YYYY-MM-DD strings.
  incidentDate (MAEEADP_CSO) is YYYY-MM-DD HH:MM:SS. Dates are VARCHAR, so strftime() fails on them:
  use substr(col, 1, 4) for the year, substr(col, 1, 7) for YYYY-MM, substr(col, 1, 10) for the date,
  and CAST(substr(col, 1, 10) AS DATE) before date arithmetic.
"""


def get_distinct_values(cur, table, col, limit=30):
    """Return top distinct values for a column, ordered by frequency."""
    try:
        rows = cur.execute(
            f'SELECT "{col}", COUNT(*) as n FROM "{table}" '
            f'WHERE "{col}" IS NOT NULL GROUP BY "{col}" ORDER BY n DESC LIMIT {limit}'
        ).fetchall()
        return [str(r[0]) for r in rows if r[0] is not None]
    except Exception:
        return []


def looks_numeric(values):
    """True if (almost) all values are numbers, possibly with commas/$/%."""
    vals = [str(v).strip() for v in values if str(v).strip()]
    if not vals:
        return False
    num = sum(1 for v in vals if re.fullmatch(r'[-+$]?[\d,]*\.?\d+%?', v))
    return num >= 0.8 * len(vals)


def is_all_caps(values):
    """Check if text values appear to be stored in ALL CAPS."""
    str_vals = [v for v in values[:10] if isinstance(v, str) and any(c.isalpha() for c in v)]
    return bool(str_vals) and all(v == v.upper() for v in str_vals)


def _trunc(v, n=CELL_MAX_CHARS):
    v = str(v).replace('\n', ' ').replace('\t', ' ')
    return v if len(v) <= n else v[:n - 1] + '…'


_SIMPLE_IDENT = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')


def compact_create_table(table, col_types, width=110):
    """CREATE TABLE text from [(column, DuckDB type)] (parquet_types.column_types:
    the types the browser's DuckDB sees, hidden pandas columns already dropped),
    several columns per line (one-per-line costs ~2 tokens/column)."""
    cols = []
    for name, ctype in col_types:
        ident = name if _SIMPLE_IDENT.match(name) else '"' + name.replace('"', '""') + '"'
        cols.append(f'{ident} {ctype}'.strip())
    lines, cur_line = [], ''
    for c in cols:
        piece = c + ', '
        if cur_line and len(cur_line) + len(piece) > width:
            lines.append('  ' + cur_line.rstrip())
            cur_line = ''
        cur_line += piece
    if cur_line:
        lines.append('  ' + cur_line.rstrip().rstrip(','))
    return f'CREATE TABLE "{table}" (\n' + '\n'.join(lines) + '\n)'


def format_sample_rows(cur, table, col_names, n=SAMPLE_ROWS):
    """Return sample rows formatted as tab-separated text."""
    skip = SKIP_SAMPLE_COLS.get(table, set()) | HIDDEN_COLS
    show_cols = [c for c in col_names if c not in skip][:SAMPLE_MAX_COLS]  # cap width
    try:
        col_list = ', '.join('"' + c + '"' for c in show_cols)
        rows = cur.execute(
            f'SELECT {col_list} FROM "{table}" LIMIT {n}'
        ).fetchall()
    except Exception:
        return None, None
    return show_cols, rows


def generate_semantic_context(db_path):
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    # Dynamically patch descriptions that depend on DB contents.
    try:
        years = cur.execute(
            'SELECT CAST(Year AS INTEGER) FROM MAEEADP_CSO '
            'WHERE Year IS NOT NULL GROUP BY 1 ORDER BY 1'
        ).fetchall()
        year_list = ', '.join(str(r[0]) for r in years)
        TABLE_DESCRIPTIONS['MAEEADP_CSO'] = TABLE_DESCRIPTIONS['MAEEADP_CSO'].format(
            cso_year_range=year_list
        )
    except Exception:
        TABLE_DESCRIPTIONS['MAEEADP_CSO'] = TABLE_DESCRIPTIONS['MAEEADP_CSO'].format(
            cso_year_range='2022 onward'
        )

    tables = [
        r[0] for r in cur.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ).fetchall()
        if r[0] not in SKIP_SCHEMA_TABLES
    ]

    parts = [
        f'# AMEND Database Semantic Context',
        f'Generated: {date.today()}',
        '',
        GLOBAL_NOTES.strip(),
        '',
        JOIN_RELATIONSHIPS.strip(),
        '',
        '---',
        '',
        '## Table Schemas and Sample Data',
        '',
    ]

    for table in tables:
        row_count = cur.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
        col_infos = cur.execute(f'PRAGMA table_info("{table}")').fetchall()
        col_names = [r[1] for r in col_infos]
        col_types = {r[1]: r[2] for r in col_infos}

        desc = TABLE_DESCRIPTIONS.get(table, '')
        parts.append(f'### {table} ({row_count:,} rows)')
        if desc:
            parts.append(desc)
        parts.append('')

        # Compact CREATE TABLE (hidden pandas columns dropped)
        parts.append('```sql')
        parts.append(compact_create_table(table, column_types(conn, table)))
        parts.append('```')
        parts.append('')

        # Sample rows
        if table not in SKIP_SAMPLE_TABLES:
            show_cols, rows = format_sample_rows(cur, table, col_names)
            if show_cols and rows:
                parts.append(f'/* {len(rows)} rows from {table}:')
                parts.append('\t'.join(show_cols))
                for row in rows:
                    parts.append('\t'.join(_trunc(v) if v is not None else 'NULL' for v in row))
                parts.append('*/')
                parts.append('')
        else:
            parts.append('*(Wide table — sample rows omitted. See column notes below.)*')
            parts.append('')

        # Column notes
        col_notes = COLUMN_NOTES.get(table, {})

        # Auto-detect interesting categorical columns and ALL CAPS pattern
        auto_notes = []
        for col in col_names:
            if col in HIDDEN_COLS:
                continue
            ctype = (col_types.get(col) or '').upper()
            is_text = not any(t in ctype for t in ['INT', 'FLOAT', 'DOUBLE', 'REAL', 'NUMERIC', 'BOOL'])

            if is_text and col not in col_notes:
                try:
                    distinct = cur.execute(
                        f'SELECT COUNT(DISTINCT "{col}") FROM "{table}"'
                    ).fetchone()[0]
                except Exception:
                    continue

                # Only list values for genuinely categorical columns: skip
                # near-unique columns (small tables make every column look
                # categorical) and numbers stored as text (e.g. budget amounts).
                if distinct > 10 and distinct > 0.3 * row_count:
                    continue
                if 0 < distinct <= 80:
                    vals = get_distinct_values(cur, table, col, limit=40)
                    if looks_numeric(vals):
                        continue
                    caps = is_all_caps(vals)
                    val_str = ', '.join(_trunc(v) for v in vals[:AUTO_NOTE_MAX_VALUES])
                    if distinct > AUTO_NOTE_MAX_VALUES:
                        val_str += f', ... ({distinct} total)'
                    note = f'{val_str}'
                    if caps:
                        note = f'ALL CAPS. {note}'
                    auto_notes.append((col, note))

        # Combine explicit notes + auto-detected
        all_notes = list(col_notes.items()) + [(c, n) for c, n in auto_notes if c not in col_notes]

        if all_notes:
            parts.append('**Column notes:**')
            for col, note in all_notes:
                parts.append(f'- `{col}`: {note}')
            parts.append('')

        if table in TABLE_QUERY_PATTERNS:
            parts.append('**Query patterns:**')
            parts.append(TABLE_QUERY_PATTERNS[table].strip())
            parts.append('')

        parts.append('---')
        parts.append('')

    conn.close()
    return '\n'.join(parts)


if __name__ == '__main__':
    db_path = sys.argv[1] if len(sys.argv) > 1 else 'AMEND.db'
    output_path = '../docs/assets/db_semantic_context.txt'

    print(f'Generating semantic context from {db_path}...')
    context = generate_semantic_context(db_path)

    with open(output_path, 'w') as f:
        f.write(context)

    size_kb = len(context.encode()) / 1024
    print(f'Written to {output_path} ({size_kb:.1f} KB)')
