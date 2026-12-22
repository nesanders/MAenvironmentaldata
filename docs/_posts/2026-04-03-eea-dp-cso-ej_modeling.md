---
layout: post
title: "(DRAFT) Modeling diagnostics for 'Three and a half years of MA sewage pollution data'"
ancillary: 1
---

This page provides modeling diagnostics for the analysis presented in ["Three and a half years of MA sewage pollution data: trends, rainfall, and persistent environmental justice disparities"]({% post_url 2026-04-03-eea-dp-cso-ej %}). For an explanation of the statistical methodologies underlying the analysis, see ["Data analysis methodology for 'Environmental justice implications of CSO outfall distribution'"]({% post_url 2019-03-23-necir-cso-ej_modeling %}).

The plots below illustrate the functional form of the fitted model for each EJ indicator for the models fit to data from 2022 through 2025.  A sample of random draws from the Markov Chain posterior are shown in red.  The actual watershed data points are shown in blue, colored according to the watershed population used to weight the model fit.

![figure](/assets/figures/MAEEADP_through_2025_Watershed_stanfit_LINGISOPCT.png)
![figure](/assets/figures/MAEEADP_through_2025_Watershed_stanfit_LOWINCPCT.png)
![figure](/assets/figures/MAEEADP_through_2025_Watershed_stanfit_MINORPCT.png)

## Year-by-year and overall model comparison

To assess whether EJ disparities are stable across the entire 2022–2025 period or driven by year-to-year variation, we fit separate watershed-level regression models for each full calendar year (2023–2025) as well as an overall model that pools all data from the entire June 2022 – December 2025 period. The posterior distributions of the estimated 2× growth ratios (the multiplicative effect on discharge burden for a doubling of each EJ indicator) are shown in the interactive plot below.

{% include /charts/MAEEADP_through_2025_ej_posterior_distributions.html %}

**Interpretation:** Each box-and-whisker plot shows the posterior distribution of 2^β for one EJ indicator and one analysis period (annual or overall). The horizontal line inside the box is the posterior median; the box shows the middle 50% of samples; and the whiskers extend up to 1.5 times the height of the box, with more extreme samples shown as points. Larger boxes indicate higher posterior uncertainty. The "overall" estimate pools all discharge data from 2022–2025 and provides a single best estimate of the EJ correlation magnitude across the full period. The annual estimates are consistent year-to-year: for all three indicators, the 90% interval lies above 1 in every year. The linguistic isolation estimates have the longest upper tails, so their upper bounds are the least certain.

The main analysis page quotes 90% posterior intervals (the 5th to 95th percentile of samples). Its overall figures come from the models illustrated at the top of this page. The "overall" boxes in the plot above are a separate fit to the same period and differ slightly, for example 4.8 rather than 4.1 for minority population share, well within the uncertainty of either. All models include watersheds with no reported discharge, as zeros.


---

*This post was prepared with assistance from [Claude](https://www.anthropic.com/claude), an AI assistant, which helped structure the analysis, write code, and draft text. All data, methodology, and conclusions were reviewed and approved by [the site author](https://github.com/nesanders).*
