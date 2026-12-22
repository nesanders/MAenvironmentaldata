---
layout: post
title: "(DRAFT) Three and a half years of MA sewage pollution data: trends, rainfall, and persistent environmental justice disparities"
ancillary: 0
---

*This post is in DRAFT status. It has not yet been fully completed and reviewed.*

*This post extends the analysis from our earlier posts, ["Revisiting the environmental justice implications of CSOs with 2022 data"]({% post_url 2023-02-04-eea-dp-cso-ej %}) and ["The first year of data from MA's new sewage pollution notification system"]({% post_url 2023-10-20-eea-dp-cso-ej %}), now incorporating the full dataset through December 2025.*

In January 2021, Massachusetts [enacted the Sewage Notification Act](https://malegislature.gov/Laws/SessionLaws/Acts/2020/Chapter322), which [requires public notification](https://www.mass.gov/regulations/314-CMR-1600-notification-requirements-to-promote-public-awareness-of-sewage-pollution) of combined sewer overflow (CSO) discharges.  The first discharge report in the [MA EEA Data Portal]({{ site.url }}{{ site.baseurl }}/data/EEADP_all.html) is dated June 30, 2022.  We now have nearly three and a half years of data — enough to begin examining year-over-year trends, to assess whether reported discharge volumes are correlated with rainfall, and to evaluate whether the environmental justice disparities documented in our earlier analyses persist over time.

The [environmental justice data used in this analysis]({{ site.url }}{{ site.baseurl }}/data/EPA_EJSCREEN.html) comes from the US EPA EJSCREEN tool (2023 demographics; note that [EJScreen was removed from EPA's website](https://envirodatagov.org/epa-removes-ejscreen-from-its-website/) in early 2025 — archived data remains available on [our data page]({{ site.url }}{{ site.baseurl }}/data/EPA_EJSCREEN.html)). Latitude and longitude coordinates for the CSO outfalls were retrieved from [a state publication](https://www.mass.gov/doc/permittee-and-outfall-lists/download), also [archived on this site]({{ site.url }}{{ site.baseurl }}/data/ma_permittee-and-outfall-lists.xlsx). For this analysis, rainfall data was newly acquired from the [NOAA ACIS web service](https://www.rcc-acis.org/). Using the NOAA data, we count the number of days on which at least 1 inch of precipitation was recorded, averaged across Massachusetts [NOAA GHCN](https://www.ncei.noaa.gov/products/land-based-station/global-historical-climatology-network-daily) & [NWS COOP](https://www.weather.gov/coop/overview) stations.

*[The code needed to reproduce this analysis using {{ site.data.site_config.site_abbrev }} data can be viewed and downloaded here](https://github.com/nesanders/MAenvironmentaldata/blob/master/analysis/EEA_DP_CSO_map.py)*

## Background on CSOs and EJ

For background information about CSO discharges and environmental justice, see the [2018 post on AMEND]({{ site.url }}{{ site.baseurl }}/2018/04/25/necir-cso-ej.html).

## Year-over-year trends in CSO discharge


### Annual discharge counts

Discharge counts reflect how many verified discharge reports were filed, regardless of size. Operators file a report for each outfall, so one storm can produce many reports.

{% include /charts/MAEEADP_through_2025_annual_count.html %}

2023 shows the highest number of discharge reports (3,375), with a significant decline each year since then: 2025 saw little more than half as many (1,838). However, because CSO events range widely in scale, a spike in counts does not always imply a proportional spike in volume and, as we will see, changes in weather conditions may be the primary explanation for this trend.


### How has sewage discharge changed over the years?

The chart below shows total annual sewage discharge volume by type alongside the annual count of heavy rain days (days with ≥ 1 inch of precipitation, averaged across Massachusetts GHCN/COOP stations).  CSO systems overflow in response to intense rainfall events rather than total precipitation, so heavy-rain-day counts are a more direct driver of sewage discharges.  Note that reporting under the Sewage Notification Act began on June 30, 2022, so the 2022 discharge figure covers only the second half of the calendar year.

{% include /charts/MAEEADP_through_2025_annual_precip_discharge.html %}

2023 recorded 15 days with ≥ 1 inch of rain across MA stations, the most since 2021, and also saw the largest discharge volume, at 7.2 billion gallons. 2024 had fewer heavy rain days (9) and somewhat lower volume (6.7 billion gallons), nearly a third of it in January. 2025 had only 5 heavy rain days and, correspondingly, less than half the discharge of either 2023 or 2024 (3.1 billion gallons).

*Data note: one report, for an Attleboro discharge on January 10, 2024, gives a volume of 999,999,999 gallons. This is a placeholder rather than a measurement, so we treat its volume as missing. Including it would make 2024 appear to have the highest volume.*

That said, even in a drier year like 2025, discharge volumes remain substantial in absolute terms (billions of gallons).

### Does individual-day discharge track with rainfall?

The annual correlation above is suggestive, but CSO systems respond to individual storm events, not annual sums.  Most days — particularly dry ones — have zero reported discharges.  The chart below shows what fraction of days had any discharge at all, grouped by the prior 48-hour precipitation at MA weather stations. Each day is assigned to exactly one discharge type to render the stacked bars — whichever type (CSO-Untreated → CSO-Treated → Partially Treated → SSO → Other) occurs first in that priority order.

{% include /charts/MAEEADP_through_2025_rainfall_discharge_freq.html %}

On days following dry conditions (less than 0.05 inches in the prior 48 hours), there is roughly a {{ site.data.facts_MAEEADP_through_2025.rain_freq_dry_pct }}% chance of having any discharge statewide — though, as discussed below, some of these may reflect localized storms missed by the statewide station average. The rate of discharge grows steeply and monotonically with rainfall: across all days with at least 0.05 inches in the prior 48 hours, the chance of a discharge somewhere in the state is ~{{ site.data.facts_MAEEADP_through_2025.rain_freq_wet_pct }}%, rising to about {{ site.data.facts_MAEEADP_through_2025.rain_freq_heavy_pct }}% on heavy-rainfall days (0.75–1.5 inches) and essentially {{ site.data.facts_MAEEADP_through_2025.rain_freq_very_heavy_pct }}% on very heavy days (>1.5 inches).

The 48-hour accumulation window was chosen because CSO systems respond to conditions created by cumulative rainfall — soil saturation, groundwater recharge, and pipe storage filling. Bizer & Kirchhoff ([2022, *Water Science & Technology*](https://iwaponline.com/wst/article/86/11/2848/91816/Regression-modeling-of-combined-sewer-overflows-to)) found that CSOs in their Maryland case study were optimally paired with rainfall events identified over a 48-hour lookback window. Because most cooperative weather stations observe in the morning and attribute the preceding ~24 hours of rain to the observation day, each daily rainfall total — recorded on the morning-observation day — is re-assigned to the previous calendar day, the day most of that rain physically fell, before computing the lookback window. This aligns each discharge event with the physical days of rainfall that preceded it.

The cumulative distribution below makes the rainfall-discharge relationship more precise.  The dashed line shows the distribution of prior 48-hour rainfall across all days; a colored solid line to the *right* of the dashed line means that event type is disproportionately concentrated on wetter days relative to the average day. SSOs are the most mixed: they have the largest share of days following very heavy rain (19% after more than 1.5 inches, compared with 8–13% for the other types), but also the largest share following dry conditions (23%, compared with 1–8%).

{% include /charts/MAEEADP_through_2025_rainfall_cdf.html %}

The scatter chart below breaks down this trend in terms of the volume of discharge.  Each point is a (day, discharge type) pair on which at least one incident was reported, plotted against the prior 48-hour precipitation.  Colors distinguish discharge types: untreated CSOs, treated CSOs, partially treated discharges, and sanitary sewer overflows (SSOs).

{% include /charts/MAEEADP_through_2025_rainfall_discharge_scatter.html %}

The y-axis is on a logarithmic scale to spread the large dynamic range of discharge volumes. Discharge volumes tend to increase with rainfall severity (Spearman ρ ≈ {{ site.data.facts_MAEEADP_through_2025.rain_volume_spearman_rho }} across the (day, discharge type) pairs shown), though with a large dynamic range at every rainfall level. While SSO events tend to have limited total volume (93% of reports are under a million gallons), many follow very heavy rainfall, consistent with extreme [stormwater inflow](https://en.wikipedia.org/wiki/Infiltration_and_inflow) being an important cause. The SSOs in dry conditions point to other causes, such as blockages and equipment failures.

[Bizer & Kirchhoff](https://iwaponline.com/wst/article/86/11/2848/91816/Regression-modeling-of-combined-sewer-overflows-to) studied CSO systems in Maryland and found that, in that system, discharge frequency increases with total rainfall, such that CSOs had maximal probability to occur above 1.5 inches of rainfall — a pattern consistent with the Massachusetts data shown above.

**What about the dry-weather discharges?** A small number of events occur with near-zero prior-48-hour precipitation — {{ site.data.facts_MAEEADP_through_2025.dry_reports }} reports across {{ site.data.facts_MAEEADP_through_2025.dry_days }} days over the full three-and-a-half-year period, {{ site.data.facts_MAEEADP_through_2025.dry_untreated_reports }} of them untreated CSO discharges. Under [EPA's Nine Minimum Controls](https://www.epa.gov/sites/default/files/2015-10/documents/owm0030_2.pdf) and Massachusetts NPDES permits, [CSO discharges during dry weather are prohibited](https://www.mass.gov/guides/sanitary-sewer-systems-combined-sewer-overflows) and require immediate investigation. When they occur, typical causes include groundwater infiltration into aging pipes, illicit storm drain connections, and pump or equipment failures — all NPDES permit violations that utilities are required to investigate and correct. A definite limitation of this analysis is that it uses only a single statewide average rainfall: a localized storm could trigger a discharge in one municipality while the statewide rainfall average remains near zero. Most apparent dry-weather discharge days involve just one municipality reporting (median of {{ site.data.facts_MAEEADP_through_2025.dry_median_munis_per_day }}), so a localized missed-rainfall explanation cannot be excluded for many of these events; the residual set of genuinely dry-weather discharges is correspondingly small, but each one represents a potential permit violation warranting scrutiny. 

### Trends by sewer operator

The following chart shows year-over-year discharge volumes for the largest reporting operators, excluding 2022 (the partial first year).  Each line connects a single operator's reported volume across years, making it easier to see which operators drive the overall pattern.

{% include /charts/MAEEADP_through_2025_annual_volume_by_operator.html %}

MWRA and Lowell account for nearly half of the total volume, and show the largest declines in volume since 2023 (72% and 66%), which may be explained by lower rainfall. Volumes fell much less for Springfield, New Bedford, and Holyoke (1%, 16%, and 27%). Operators whose volumes remain elevated in drier years may face more persistent infrastructure challenges.

## Characteristics of the full dataset (June 2022 – December 2025)

### Discharge counts over time

The following chart shows the monthly count of discharge reports across all event types. There is no consistent seasonal pattern. Reports peaked in July in 2023, in March and January in 2024, and in May in 2025.

{% include /charts/MAEEADP_through_2025_counts_per_month.html %}

This is consistent with CSO systems that overflow in response to individual storms: the busiest months are those with the most intense rain, whichever season they fall in.

### Discharge volume over time

The following chart shows total discharge volume by month. The [exceptionally wet winter](https://www.climate.gov/news-features/understanding-climate/us-climate-summary-january-2024) of 2024 and its [associated](https://www.cambridgepublichealth.org/updated-avoid-contact-with-the-alewife-brook-and-the-charles-river-in-cambridge-due-to-potential-harmful-bacteria-and-other-pollutants-until-january-13-2024/) [CSO discharges](https://mysticriver.org/news/2025/1/30/csos-on-the-mystic-2024) is clearly visible: January 2024 has the largest volume of any month (2.1 billion gallons).

{% include /charts/MAEEADP_through_2025_volume_per_month.html %}

### Volume by sewer operator

The following chart shows total discharge volume over the full period by sewer operator and event type.  Three operators — MWRA, Lowell, and Fall River — account for 63% of reported volume.

{% include /charts/MAEEADP_through_2025_volume_per_operator.html %}

The concentration of volume among a few operators reflects both the size of their sewer systems and the degree to which those systems remain dependent on combined sewers and/or other persistent infrastructure deficiencies. It is notable that MWRA, Lowell, and Fall River report most of their volume (75%, 63%, and 62%) as ['blended' discharge](https://openamend.org/2023/02/04/eea-dp-cso-ej.html#:~:text=According%20to%20the%20Massachusetts%20Water%20Resources%20Authority%20(MWRA)%2C%20%E2%80%98blended%E2%80%99%20discharge), which is partially treated. Partially treated discharges make up 48% of all reported volume.

### What fraction of reports have likely-modeled discharge volumes?

The following chart shows, by discharge type and year, what share of reports have a volume figure that is likely estimated rather than directly metered. We use a heuristic to identify likely-modeled data: volumes that are an exact multiple of 1,000 gallons. This is only a rough guide, since metered volumes may also be rounded.

{% include /charts/MAEEADP_through_2025_non_zero_volume.html %}

By this measure, nearly all treated CSO volumes and more than 80% of partially treated volumes appear to be estimated or rounded, compared with roughly 40% for untreated CSOs and SSOs. The rate for untreated CSOs has fallen from about 49% in 2022 to 42% in 2025, with a low of 37% in 2024, which could be consistent with a small expansion in metering infrastructure. Reliance on estimates limits the precision of any volume-based analysis and underscores the continued need for expanded outfall metering.

### Volume by receiving waterbody

The following chart shows total reported discharge volume over the full period broken down by the receiving waterbody identified in the report.

{% include /charts/MAEEADP_through_2025_volume_per_waterbody.html %}

The ten most-named waterbodies receive about 70% of reported volume. Another 15% comes from reports that do not name a waterbody.

## Locations of CSO discharges

The map below shows the location of CSO outfalls in MA (points), with overlays showing the sum total of CSO discharge volume over the full period by watershed, municipality, and Census block group.  Use the layer controls to switch between geographic aggregations.  Darker shading indicates higher total discharge volume.

{% raw %}
<iframe frameborder="no" border="0" marginwidth="0" marginheight="0" width="700" height="400" src="../../../assets/maps/MAEEADP_through_2025_map_total.html"></iframe>
<p><em><a target="_blank" href="../../../assets/maps/MAEEADP_through_2025_map_total.html">Click here to view map in a separate page</a></em></p>
{% endraw %}

## Environmental Justice community characteristics

For demographic context on communities affected by CSOs — including racial minority share, income levels, and linguistic isolation — see the [original 2018 CSO analysis on AMEND]({% post_url 2018-04-25-necir-cso-ej %}), which provides a detailed geographic breakdown. This analysis uses 2023 demographics.

## Correlation between CSO discharge and EJ factors

We explore the relationship between total CSO discharge volumes (June 2022 – December 2025) within different geographic areas and their EJ population characteristics.  The methodology is identical to our earlier analyses: bootstrap resampling to visualize population-weighted mean discharge in equal-sized bins, with a population-weighted logarithmic regression model to estimate univariate dependence.  A detailed explanation is [here]({% post_url 2019-03-23-necir-cso-ej_modeling %}) and model diagnostics for this analysis are [here]({% post_url 2026-04-03-eea-dp-cso-ej_modeling %}). These relationships are correlations across watersheds and do not by themselves show why discharges are concentrated where they are.

### Relationship with linguistic isolation

{% include /charts/MAEEADP_through_2025_EJSCREEN_correlation_bywatershed_LINGISOPCT.html %}

Across the full period (2022–2025), we find a statistically significant relationship between CSO discharge and linguistic isolation.  On average, **watersheds that have twice the level of linguistic isolation tend to have {{ site.data.facts_MAEEADP_through_2025.depend_cso_LINGISOPCT_Watershed }} the level of CSO discharge.**

### Relationship with racial minority demographics

{% include /charts/MAEEADP_through_2025_EJSCREEN_correlation_bywatershed_MINORPCT.html %}

The relationship with racial minority demographics remains strong over the full period.  On average, **watersheds that have twice the level of minority populations tend to have {{ site.data.facts_MAEEADP_through_2025.depend_cso_MINORPCT_Watershed }} the level of CSO discharge.**

### Relationship with income

{% include /charts/MAEEADP_through_2025_EJSCREEN_correlation_bywatershed_LOWINCPCT.html %}

The income gradient is similarly persistent.  On average, **watersheds that have twice the level of low income populations tend to have {{ site.data.facts_MAEEADP_through_2025.depend_cso_LOWINCPCT_Watershed }} the level of CSO discharge.**

## Year-by-year EJ correlation

To test whether the EJ disparity is stable over time or driven by a single anomalous year, we fit the same watershed-level power-law regression independently for each calendar year (2023–2025; 2022 is excluded as a partial year beginning June 30).  We also include the 2011 estimate from the [original NECIR analysis]({% post_url 2018-04-25-necir-cso-ej %}) as a long-run reference point, extending the timeline back over a decade.  The chart shows the posterior median 2× burden ratio for each EJ variable in each year.

{% include /charts/MAEEADP_through_2025_annual_ej_beta_evolution.html %}

Note: The 2× burden ratio is the estimated multiplicative difference in CSO discharge volume between two watersheds, one of which has twice the EJ indicator level of the other.  Values above 1 indicate higher discharge burden in more-disadvantaged communities. The 2011 point uses 2011 EJSCREEN demographics and NECIR discharge data; 2023–2025 use 2023 EJSCREEN demographics and EEA Data Portal data.

The EJ disparities are persistent and consistent across years. The point estimate is highest for minority population share and lowest (but still above 1) for linguistic isolation, although the intervals for minority and low-income share overlap substantially, so we cannot say with confidence which is stronger. For minority population share, the 2× burden ratio was {{ site.data.facts_MAEEADP_through_2025.annual_ej_MINORPCT_2023 }} in 2023, {{ site.data.facts_MAEEADP_through_2025.annual_ej_MINORPCT_2024 }} in 2024, and {{ site.data.facts_MAEEADP_through_2025.annual_ej_MINORPCT_2025 }} in 2025.  For low-income share: {{ site.data.facts_MAEEADP_through_2025.annual_ej_LOWINCPCT_2023 }}, {{ site.data.facts_MAEEADP_through_2025.annual_ej_LOWINCPCT_2024 }}, and {{ site.data.facts_MAEEADP_through_2025.annual_ej_LOWINCPCT_2025 }}, respectively.  For linguistic isolation: {{ site.data.facts_MAEEADP_through_2025.annual_ej_LINGISOPCT_2023 }}, {{ site.data.facts_MAEEADP_through_2025.annual_ej_LINGISOPCT_2024 }}, and {{ site.data.facts_MAEEADP_through_2025.annual_ej_LINGISOPCT_2025 }}.  In every case the interval lies above 1.

## Conclusions

With nearly three and a half years of data from Massachusetts's new statewide sewage notification system, several patterns have become clear.

**Environmental justice disparities in sewage burden are large and persistent.** Our regression models estimate a burden ratio: the multiplicative increase in discharge burden when a watershed's EJ indicator (minority population share, low-income share, or linguistic isolation) doubles. Pooling all 2022–2025 data, the overall estimates are striking: **a watershed with twice the minority population share receives {{ site.data.facts_MAEEADP_through_2025.depend_cso_MINORPCT_Watershed }} the discharge**, one with twice the low-income share receives {{ site.data.facts_MAEEADP_through_2025.depend_cso_LOWINCPCT_Watershed }}, and one with twice the linguistic isolation receives {{ site.data.facts_MAEEADP_through_2025.depend_cso_LINGISOPCT_Watershed }}. These disparities are consistent from 2023 to 2025 and similar to our estimates for 2011, with no sign of a downward trend.

**Rainfall strongly predicts discharge occurrence, and the small residue of dry-weather discharges warrants investigation.** Once daily precipitation records are aligned to the physical day of rainfall, the chance of a discharge somewhere in the state rises monotonically from roughly {{ site.data.facts_MAEEADP_through_2025.rain_freq_dry_pct }}% on dry days to essentially {{ site.data.facts_MAEEADP_through_2025.rain_freq_very_heavy_pct }}% on very heavy rainfall days (>1.5 inches over the prior 48 hours), and discharge volumes correlate with rainfall severity. This is consistent with stormwater inflow as the dominant driver of Massachusetts's CSO burden, matching behavior reported in other CSO systems. A small residual of apparent dry-weather events remains ({{ site.data.facts_MAEEADP_through_2025.dry_reports }} reports across {{ site.data.facts_MAEEADP_through_2025.dry_days }} days over three and a half years) — though most of these days involve just a single reporting municipality, so some may reflect localized rainfall missed by the statewide station average rather than genuine dry-weather discharges. Those that are genuine violate EPA Nine Minimum Controls and Massachusetts NPDES permits and imply chronic infrastructure problems (groundwater infiltration, illicit connections, pump failures) independent of storms. Systematically investigating these events would be valuable for enforcement and infrastructure planning.

**Significant data gaps remain.** Roughly 40% of untreated CSO and SSO reports, and most reports of treated and partially treated discharges, appear to use estimated or rounded volumes, limiting the precision of this analysis. Investments in outfall metering would substantially improve the quality and utility of this public dataset.

---

*This post was prepared with assistance from [Claude](https://www.anthropic.com/claude), an AI assistant, which helped structure the analysis, write code, and draft text. All data, methodology, and conclusions were reviewed and approved by [the site author](https://github.com/nesanders).*
