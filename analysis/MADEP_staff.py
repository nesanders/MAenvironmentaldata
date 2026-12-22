"""Generate plots of MA DEP staffing trends over time
"""

import pandas as pd
import numpy as np
from sqlalchemy import create_engine
import chartjs
import matplotlib as mpl
color_cycle = [c['color'] for c in list(mpl.rcParams['axes.prop_cycle'])]


def generate_charts(engine, prefix=''):
	"""Generate DEP staffing charts with optional filename prefix.

	Parameters
	----------
	engine : sqlalchemy.engine.Engine
		Database connection engine
	prefix : str, default ''
		Prefix to add to all output chart filenames (e.g., 'dash_')
	"""

	## Get VisibleGovernment data
	s_data = pd.read_sql_query('SELECT * FROM MADEP_staff', engine)

	## Get comptroller's data
	s_data_soda = pd.read_sql_query('SELECT * FROM MADEP_staff_Comptroller', engine)
	s_data_j = pd.merge(s_data, s_data_soda, how='outer',
		 left_on=['CalendarYear', 'name_first', 'name_last'],
		 right_on=['year', 'name_first', 'name_last']
		 )
	s_data_j['BoughtOut'] = s_data_j.pay_buyout_actual > 0

	# Merge the two year columns
	s_data_j['year'] = s_data_j['year'].fillna(s_data_j['CalendarYear'])
	years = np.array(sorted(s_data_j['year'].unique()))
	# Merge the two earnings columns
	s_data_j['Earnings'] = s_data_j['Earnings'].fillna(s_data_j['pay_total_actual'])

	## Get wage adjustments (2024 dollars)
	ssa_wage_df = pd.read_sql_query('SELECT * FROM SSAWages', engine)
	ssa_wage_df.index = ssa_wage_df.Year.astype(int)
	wage_adjust = ssa_wage_df.loc[years].AWI.values / ssa_wage_df.loc[2024].AWI

	## Get funding data
	f_data = pd.read_sql_query('SELECT * FROM MassBudget_summary', engine)
	f_data.index = f_data.Year


	#############################
	## Show overall employment
	#############################

	s_data_g = s_data_j.groupby(['year']).count().Earnings
	s_data_jg = s_data_j.groupby(['position_type', 'year']).count().Earnings

	## Establish chart
	mychart = chartjs.chart("Overall DEP Staffing", "Bar", 640, 480)
	mychart.set_labels(list(years))
	fte_stack = s_data_jg.loc['Full Time Employee'].reindex(years).fillna(0).values
	mychart.add_dataset(fte_stack.tolist(),
		"Full time DEP employees",
		backgroundColor="'rgba(50,50,200,0.8)'",
		stack="'annual'", yAxisID="'y'",)
	mychart.add_dataset((s_data_g.loc[years].values).tolist(), "Total DEP employment",
		backgroundColor="'rgba(50,50,50,0.5)'",
		stack="'annual'", yAxisID="'y'")
	mychart.set_params(js_inline= 0, ylabel = 'Total employment', xlabel='Year',
		scale_begin_at_zero=1)

	mychart.jekyll_write(f'../docs/_includes/charts/{prefix}MADEP_staffing_overall.html')


	#############################
	## Show overall employment vs funding
	#############################

	## Establish chart
	mychart = chartjs.chart("Overall DEP Staffing vs Funding", "Bar", 640, 480)
	mychart.set_labels(list(years))
	fte_stack = s_data_jg.loc['Full Time Employee'].reindex(years).fillna(0).values
	mychart.add_dataset((s_data_g.loc[years].values).tolist(), "Total DEP employment",
		backgroundColor="'rgba(50,50,50,0.5)'",
		type="'line'", fill = "false",
		borderWidth = 2,
		stack="'annual'", yAxisID="'y'")
	mychart.add_dataset((f_data['DEPAdministration_inf'].loc[years]/1e6).values.tolist(), "DEP administrative budget",
		borderColor = "'"+color_cycle[1]+"'", fill = "false",
		borderWidth = 2,
		stack="'annual'", type="'line'", yAxisID="'y1'")
	mychart.set_params(js_inline= 0, ylabel = 'Total employment', xlabel='Year',
		y2nd = 1, y2nd_title = 'Funding level ($M, 2024 dollars)',
		scale_begin_at_zero=0)

	mychart.jekyll_write(f'../docs/_includes/charts/{prefix}MADEP_staffing_overall_funding.html')



	from scipy.stats import pearsonr
	# The most recent years have no inflation-adjusted budget yet (no SSA wage index)
	budget = (f_data['DEPAdministration_inf'].reindex(years)/1e6).dropna()
	pr = pearsonr(s_data_g.loc[budget.index].values, budget.values)
	with open('../docs/data/facts_DEPstaff.yml', 'w') as f:
		f.write('cor_staff_funding: %0.0f'%(pr[0]*100)+'\n')
		f.write('cor_staff_funding_p: %0.2g'%pr[1]+'\n')
		f.write('cor_staff_funding_last_year: %d'%budget.index.max()+'\n')



	#############################
	## Buyout levels
	#############################

	## Establish chart
	mychart = chartjs.chart("DEP buyouts", "Bar", 640, 480)
	mychart.set_labels(list(years))
	mychart.add_dataset(
		(s_data_j.groupby(['year']).pay_buyout_actual.sum().loc[years] * wage_adjust / 1e6).values,
		"Buyout expenditures",
		backgroundColor="'rgba(50,50,50,0.5)'",
		type="'line'", fill = "false",
		borderWidth = 2,
		stack="'annual'", yAxisID="'y'")
	mychart.add_dataset(
		(s_data_j.groupby(['year']).BoughtOut.sum().loc[years]).values,
		"Staff Bought Out",
		borderColor = "'"+color_cycle[1]+"'", fill = "false",
		borderWidth = 2, stepped = 'true',
		stack="'annual'", type="'line'", yAxisID="'y1'")
	mychart.set_params(js_inline= 0, ylabel = 'Cost($M)', xlabel='Year',
		y2nd = 1, y2nd_title = 'Number of personnel',
		scale_begin_at_zero=1)

	mychart.jekyll_write(f'../docs/_includes/charts/{prefix}MADEP_staffing_buyout.html')


	#############################
	## Show average seniority per job type
	#############################

	s_data_gj = s_data.groupby(['JobType','CalendarYear'])
	sel_titles = [['Environmental Analyst'], ['Environmental Engineer'], ['Program Coordinator'], ['Regional Planner', 'Planners'], ['Counsel']]

	ys = []; cs = []
	for i,jt in enumerate(sel_titles):
		ys += [np.zeros(len(years))]
		cs += [np.zeros(len(years))]
		try:
			ys[-1] += s_data_gj.Earnings.sum().loc[(jt[0])].reindex(years).replace(np.nan, 0).values
			cs[-1] += s_data_gj.Earnings.count().loc[(jt[0])].reindex(years).replace(np.nan, 0).values
		except pd.core.indexing.IndexingError:
			pass

	## Establish chart
	mychart = chartjs.chart("DEP wages over time", "Line", 640, 480)
	mychart.set_labels(years.tolist())
	mychart.set_params(js_inline= 0, ylabel = 'Average earnings per year ($k)', xlabel='Year')


	## Run non-inflation loop separately so they are adjacent in legend
	for i,jt in enumerate(sel_titles):
		mychart.add_dataset(
			(ys[i] / 1000. / cs[i].astype(float)).tolist(),
			jt[0]+(' (absolute dollars)' if i==0 else ''),
			borderColor = "'"+color_cycle[i]+"'", fill = "false",
			hidden = "true",
			borderDash = '[10,15]', borderWidth = 0.5
			)


	for i,jt in enumerate(sel_titles):
		mychart.add_dataset(
			(ys[i] / wage_adjust / 1000. / cs[i].astype(float)).tolist(),
			jt[0]+(' (inflation adjusted)' if i==0 else ''),
			borderColor = "'"+color_cycle[i]+"'", fill = "false",
			borderWidth = 2
			)



	## Write out
	mychart.jekyll_write(f'../docs/_includes/charts/{prefix}MADEP_staffing_wagehistory.html', full=False)




	#############################
	## Show average seniority per job type
	#############################

	s_data_gj = s_data.groupby(['JobType','CalendarYear'])
	sel_titles = [['Environmental Analyst'], ['Environmental Engineer'], ['Program Coordinator'], ['Regional Planner', 'Planners'], ['Counsel']]

	ys = []; cs = []
	for i,jt in enumerate(sel_titles):
		ys += [np.zeros(len(years))]
		cs += [np.zeros(len(years))]
		try:
			ys[-1] += s_data_gj.Seniority.sum().loc[(jt[0])].reindex(years).replace(np.nan, 0).values
			cs[-1] += s_data_gj.Earnings.count().loc[(jt[0])].reindex(years).replace(np.nan, 0).values
		except pd.core.indexing.IndexingError:
			pass

	## Establish chart
	mychart = chartjs.chart("DEP seniority over time", "Line", 640, 480)
	mychart.set_labels(years.tolist())
	mychart.set_params(js_inline= 0, ylabel = 'Average seniority gain (yrs with DEP since 2004)', xlabel='Year')

	for i,jt in enumerate(sel_titles):
		# Convert to list and subtract year offset, explicitly converting to Python floats
		seniority_values = [float(y - (y_year - years[0])) for y, y_year in zip(ys[i] / cs[i].astype(float), years)]
		mychart.add_dataset(
			seniority_values,
			jt[0],
			borderColor = "'"+color_cycle[i]+"'", fill = "false",
			borderWidth = 2
			)

	## Write out
	mychart.jekyll_write(f'../docs/_includes/charts/{prefix}MADEP_staffing_seniority.html', full=False)



	#############################
	## Show indexed position changes over time
	#############################

	sel_titles = [['Environmental Analyst'], ['Environmental Engineer'], ['Program Coordinator'], ['Regional Planner', 'Planners'], ['Accountant'], ['Counsel']]

	## Total number of employees in major types
	ys = []
	for i,t in enumerate(sel_titles):
		ys += [s_data[s_data.JobType == t[0]].groupby('CalendarYear').Earnings.count().reindex(years).values]

	mychart = chartjs.chart("DEP role volume over time", "Line", 640, 480)
	mychart.set_labels(years.tolist())
	mychart.set_params(js_inline= 0,
		ylabel = 'Total staff change since 2004 (%)', xlabel='Year')


	## Run non-inflation loop separately so they are adjacent in legend
	for i,t in enumerate(sel_titles):
		mychart.add_dataset(
			(100 * ys[i] / ys[i][0]).tolist(),
			t[0],
			borderColor = "'"+color_cycle[i]+"'", fill = "false",
			borderWidth = 2
			)


	## Write out
	mychart.jekyll_write(f'../docs/_includes/charts/{prefix}MADEP_staffing_rolevolume.html', full=False)


if __name__ == '__main__':
	disk_engine = create_engine('sqlite:///../get_data/AMEND.db')
	generate_charts(disk_engine)

