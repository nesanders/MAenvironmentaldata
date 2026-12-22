---
layout: post
title: "(DRAFT) Seven years of Massachusetts stormwater compliance: what MS4 annual reports reveal"
ancillary: 0
---

*This post is in DRAFT status. It has not yet been fully completed and reviewed.*

Massachusetts cities and towns discharge stormwater directly to rivers, ponds, and coastal waters through networks of pipes and drains — Municipal Separate Storm Sewer Systems, or **MS4s**. Unlike combined sewers, MS4s are designed to carry only stormwater, but they remain a major pathway for phosphorus, bacteria, metals, and road salt into waterways. Since 2019, municipalities regulated under the [Massachusetts Small MS4 General Permit](https://www.epa.gov/npdes-permits/massachusetts-small-ms4-general-permit) have been required to submit annual compliance reports to EPA documenting their stormwater management programs.

These reports — submitted as PDFs with no structured data API — contain seven years of compliance activity across {{ site.data.facts_MS4.n_municipalities }} municipalities: outfall inspections, illicit discharge investigations, construction site enforcement, and TMDL pollution reduction progress. This analysis extracts and synthesizes that record.

*The data behind this analysis is documented on the [MS4 annual reports data page]({{ site.baseurl }}/data/MS4_annual_reports.html). [Analysis code](https://github.com/nesanders/MAenvironmentaldata/blob/master/analysis/MS4_compliance_viz.py) and [extraction pipeline](https://github.com/nesanders/MAenvironmentaldata/blob/master/get_data/get_MS4_annual_reports.py) are available on GitHub.*

---

## Background: The MS4 permit and what municipalities must report

Under [Section 402 of the Clean Water Act](https://www.epa.gov/cwa-404/clean-water-act-section-402-national-pollutant-discharge-elimination-system), operators of small MS4s must obtain NPDES stormwater permits and implement programs across six **Minimum Control Measures (MCMs)**:

| # | MCM | What municipalities must do | Metrics extracted |
|---|---|---|---|
| 1 | Public Education & Outreach | Distribute educational materials on stormwater impacts | Activities/events count |
| 2 | Public Participation | Involve the public in program development | Activities/meetings count |
| 3 | Illicit Discharge Detection & Elimination (IDDE) | Map outfalls, screen for non-stormwater flows, eliminate illicit connections | Outfalls total; outfalls screened; outfalls not accessed; illicit discharges found; illicit discharges eliminated; whether sampling was conducted; cumulative vs. current-period count type |
| 4 | Construction Site Runoff Control | Inspect active sites, enforce erosion controls | Sites inspected; violations found |
| 5 | Post-Construction Stormwater Management | Require and inspect best management practices (BMPs) for new development | Sites inspected; BMPs inspected |
| 6 | Pollution Prevention / Good Housekeeping | Inspect and maintain municipal facilities and infrastructure | Facilities inspected (catch basins or facilities per notes) |

The current permit took effect on July 1, 2018. Its five-year term ended in 2022, but it remains in force until EPA issues a new one. This analysis covers its first seven annual reports (FY2019–FY2025; each fiscal year runs from July through June). Municipalities additionally report progress toward waterbody-specific **Total Maximum Daily Load (TMDL)** pollution reduction targets where applicable.

**Data note:** This analysis uses AI-extracted structured data from {{ site.data.facts_MS4.n_reports }} annual report PDFs across {{ site.data.facts_MS4.n_municipalities }} municipalities, covering FY2019–FY2025. Non-traditional MS4 permittees (universities, state agencies, military installations) are excluded from municipal comparisons. Records with low extraction confidence are excluded. See the [data page]({{ site.baseurl }}/data/MS4_annual_reports.html) for methodology and known data gaps.

---

## Key findings

- **{{ site.data.facts_MS4.total_illicit_found }}** illicit discharges found and **{{ site.data.facts_MS4.total_illicit_eliminated }}** eliminated in reports that count each year separately. Another {{ site.data.facts_MS4.pct_reports_cumulative }}% of reports count from the start of the permit and are left out, so the true totals are higher
- **{{ site.data.facts_MS4.n_municipalities_tmdl_quantitative }}** municipalities reported a TMDL pollution reduction in lbs/yr, primarily for Charles River phosphorus
- Outfall screening activity peaked in FY2021, when the permit's three-year screening deadline fell, and has been lower since; construction site inspection rates have been steady
- The share of municipalities reporting a complete system map rose from 43% in FY2019 to about two thirds by FY2023, then leveled off
- Municipalities with active CSO systems report finding more illicit discharges than others

---

## Permit compliance trajectory

How has participation in key MCM activities changed over the seven-year permit cycle? The chart below shows the fraction of municipalities reporting non-zero activity for three metrics each year: MCM3 outfall screening (among municipalities whose counts are for the year, not cumulative), MCM4 construction site inspections, and MCM6 facility inspections.

{% include charts/MS4_participation_rate.html %}

MCM6 facility inspection participation is highest and most stable, reflecting that catch basin and municipal facility inspections are an established routine for most communities. MCM4 construction site inspection rates are lower, at 74–81% — not all municipalities have active construction every year. MCM3 outfall screening does not show steady growth: it rose from 36% in FY2019 to 73% in FY2021, fell back to 36% in FY2023, and was 53% in FY2025. The permit required each outfall to be screened within three years of its effective date, which may explain the FY2021 peak.

The chart below shows the distribution of outfall screening completion rates each year across the {{ site.data.facts_MS4.n_municipalities }} municipalities with at least one usable report. Two grey segments distinguish municipalities with no usable annual report for the year (dark grey) from those that filed a report without the figures needed to compute a yearly screening rate (light grey).

{% include charts/MS4_mcm3_screening_rate.html %}

Both grey segments are gaps in the record, but different ones. A missing report may mean that the municipality did not file, or that the report was not posted by EPA or could not be read by our extraction. The light grey segment is much larger. It includes municipalities that did not state a total outfall count, and those that report screening cumulatively, for which a yearly rate cannot be computed. Outfall mapping is itself a core MCM3 permit deliverable, so a missing total suggests either that the inventory is incomplete or that it was not carried through into the annual report. The AI extraction cannot distinguish between these cases from report text alone.

Only 33 to 74 municipalities a year report both counts for the current period, and their rates vary widely. In FY2021 and FY2022, 39–50% of them screened at least three quarters of their outfalls. In FY2024 and FY2025, only 15–26% did, and most screened less than a quarter. A low rate in later years is not necessarily a shortfall, since a municipality that finished its initial screening has less left to do.

---

## Illicit discharge detection and elimination

Illicit discharges — non-stormwater flows such as sanitary sewage, industrial effluent, or waste water — entering the separated storm sewer system are among the most direct water quality threats MS4 programs are designed to address. The chart below shows the total number of illicit discharges found and eliminated across all municipalities by report year, restricted to municipalities that report current-period (not cumulative) counts.

{% include charts/MS4_idde_activity.html %}

Across these reports, municipalities identified **{{ site.data.facts_MS4.total_illicit_found }}** illicit discharges and eliminated **{{ site.data.facts_MS4.total_illicit_eliminated }}** between FY{{ site.data.facts_MS4.first_year }} and FY{{ site.data.facts_MS4.last_year }}. The gap between found and eliminated reflects discharges still under investigation or remediation at the time of reporting, as well as some municipalities that track eliminated counts with a lag. These totals are a lower bound: the {{ site.data.facts_MS4.pct_reports_cumulative }}% of reports that count from the start of the permit are left out, because adding them up would count the same discharges again each year. The set of municipalities reporting yearly counts also changes from year to year, so the chart should not be read as a trend.

---

## Stormwater system mapping progress

Before outfalls can be screened for illicit discharges, they must be located and mapped. The permit requires municipalities to complete stormwater system mapping — a foundational compliance task that many communities were still working through in the early permit years. The chart below shows how municipalities are distributed across five completion brackets by report year.

{% include charts/MS4_mapping_progress.html %}

The stacked bars show the count of municipalities in each completion range. The 100%-complete group visible from 2019 onward reflects municipalities that reported a finished map in their first annual report. The total bar height grows because a municipality is counted from the first year it reports a figure; {{ site.data.facts_MS4.pct_null_system_mapping_pct_complete }}% of all reports leave the field blank.

**Note on methodology:** Raw reported values are non-monotonic — in 191 cases a municipality reported a lower value than in its previous report, almost certainly due to methodology changes (e.g. switching from percent of pipe-miles mapped to percent of outfalls mapped) rather than actual loss of mapping. This chart uses the running historical maximum per municipality, carried forward across years where the field was left blank. By construction, a municipality can therefore never move to a lower bracket. The leveling-off after FY2023 is visible despite this.

---

## TMDL reduction progress

Municipalities with impaired waterbodies subject to Total Maximum Daily Load requirements must report progress toward meeting their wasteload allocations. The chart below shows reported phosphorus reduction achieved (lbs/yr) for the 66 municipalities that report a phosphorus figure against their own TMDL requirements, stacked by municipality.

{% include charts/MS4_tmdl_progress.html %}

Phosphorus dominates the quantitative TMDL record: 76 of the 84 municipalities with any figure report it. About three quarters of the reported phosphorus reduction is for the Charles River, whose TMDL is written into the permit with explicit reduction requirements for each municipality. Other pollutants (nitrogen, bacteria, metals, chloride) appear in TMDL compliance sections but rarely with quantities — municipalities typically report these as "in progress" or "not applicable." Nitrogen is the largest of the others, at about 2,000 lbs in FY2025, and a few reports give very large figures for road salt or solids that are not comparable to nutrient reductions.

The growth in the chart should be read with caution. It partly reflects more municipalities reporting a figure (35 entries in FY2023, 51 in FY2025), and some figures are doubtful: Waltham's FY2025 total includes 1,254 lbs attributed to the Assabet River, which does not flow through Waltham, and is close to its Charles River figure. TMDL quantitative coverage is uneven overall: many municipalities list TMDL waterbodies without reporting numerical reduction achieved or wasteload allocation.

---

## Cross-dataset: illicit discharge detection in CSO municipalities

{{ site.data.facts_MS4.n_cso_municipalities }} Massachusetts municipalities appear both in the [EEA Data Portal CSO discharge records]({{ site.baseurl }}/data/EEADP_all.html) and in the MS4 dataset with yearly illicit discharge counts. CSO municipalities tend to have older, more interconnected sewer infrastructure with greater potential for cross-connections between storm and sanitary sewers. The chart below shows illicit discharges found in these municipalities each year, broken out by municipality.

{% include charts/MS4_idde_vs_cso.html %}

New Bedford (43), Chelsea (27, nearly all in FY2021), Gloucester (21), and Lawrence (18) account for 72% of the illicit discharges found in CSO municipalities. On average, CSO municipalities found {{ site.data.facts_MS4.cso_illicit_found_mean }} each over the period (median {{ site.data.facts_MS4.cso_illicit_found_median }}), compared with {{ site.data.facts_MS4.noncso_illicit_found_mean }} (median {{ site.data.facts_MS4.noncso_illicit_found_median }}) across the {{ site.data.facts_MS4.n_noncso_municipalities }} other municipalities with yearly counts. The difference holds per report filed (3.5 against 0.5) and is unlikely to be due to chance. These figures are not adjusted for size, however, and CSO municipalities are mostly larger cities with more pipes and outfalls. The difference may also reflect genuine infrastructure complexity in CSO systems and more mature IDDE programs in communities that have been managing combined sewer issues for decades.

---

## Data gaps

The following data limitations apply throughout this analysis:

| Field | ~% null | Implication |
|---|---|---|
| `mcm3_outfalls_total` | {{ site.data.facts_MS4.pct_null_mcm3_outfalls_total }}% | Cannot compute outfall screening rate for most municipalities; these appear as "not reported" in the screening rate chart. May indicate incomplete outfall inventory (a permit deliverable) or a reporting omission. |
| `mcm5_sites_inspected` | {{ site.data.facts_MS4.pct_null_mcm5_sites_inspected }}% | Post-construction inspection is the most poorly reported MCM; excluded from trend charts |
| `system_mapping_pct_complete` | {{ site.data.facts_MS4.pct_null_system_mapping_pct_complete }}% | Mapping chart has wide coverage gaps, especially in earlier years |
| `mcm2_activities_count` | {{ site.data.facts_MS4.pct_null_mcm2_activities_count }}% | Public participation counts inconsistently reported |

MCM3 IDDE counts: {{ site.data.facts_MS4.pct_reports_cumulative }}% of reports count illicit discharges cumulatively since the permit began rather than per period, and a few percent do not say. These reports are excluded from the illicit discharge and outfall screening charts and totals above.

TMDL quantitative coverage is uneven — many municipalities list TMDL waterbodies without reporting numerical reduction achieved or wasteload allocation. The TMDL progress chart includes only municipalities that report a phosphorus reduction; most do not also state their allocation, so progress toward targets cannot be shown.

---

## Limitations and future work

- **Cumulative vs. period count ambiguity:** The `mcm3_count_type` field distinguishes current-period from cumulative reporters, but relies on AI extraction of sometimes ambiguous report text. Misclassification is possible.
- **Extraction confidence:** 11 reports with low extraction confidence are excluded. A further 28% of records are classified medium confidence, meaning some fields may be imprecise.
- **Non-traditional MS4s excluded:** Universities, state agencies, and military installations have fundamentally different infrastructure and are not comparable to municipal permittees.
- **Environmental justice:** This report does not include analysis of MS4 compliance by environmental justice factors. EJSCREEN data is at census block-group level with no direct municipality join; EJ analysis requires spatial aggregation of block-group data to town boundaries and is deferred.
- **Join to DEP enforcement:** MS4 permit violations and enforcement actions are not yet linked to this dataset; joining via permit number to the EEA Data Portal enforcement table in AMEND would allow this.
- **Join to 303(d) impairment trends:** Do municipalities showing TMDL progress correspond to improving 303(d) assessment unit status? This cross-dataset join is planned but not yet implemented. Given that very few 303(d) impairment statuses change with time, we expect to see little signal here.
