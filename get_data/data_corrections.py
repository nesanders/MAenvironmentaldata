"""Documented corrections for impossible values in state-reported data.

The CSVs under docs/data/ keep exactly what the state published. These functions
run in assemble_db.py, the one step everything downstream reads from (dashboard
charts, Data Explorer, Ask AI, Parquet files), so a correction made here reaches
all of them, and none of them has to filter bad values itself.

Only values that cannot be true are changed. Values that are merely doubtful are
left alone and reported by data_checks.py for a person to look at.
"""
import re

import pandas as pd

# A volume made only of nines (999999999) is a "don't know" placeholder.
PLACEHOLDER_VOLUME_RE = re.compile(r'9{8,}')
# Inches in one event. The Massachusetts 24-hour record is about 18 inches (1955).
MAX_RAINFALL_IN = 20
# Box around Massachusetts and its waters (lat min/max, lon min/max).
MA_LAT = (41.2, 42.9)
MA_LON = (-73.6, -69.8)


def is_placeholder_volume(volume: pd.Series) -> pd.Series:
    """True where a reported volume is a run of nines."""
    def check(v):
        return pd.notna(v) and float(v).is_integer() and \
            PLACEHOLDER_VOLUME_RE.fullmatch(str(int(v))) is not None
    return pd.to_numeric(volume, errors='coerce').map(check).astype(bool)


def clean_cso(df: pd.DataFrame) -> pd.DataFrame:
    """Blank impossible volumes, rainfall and coordinates in the CSO reports.

    Each removed value is written to the new `dataCorrections` column, so the
    original stays visible next to the row it came from.
    """
    df = df.copy()
    notes = pd.Series('', index=df.index)

    def blank(mask, cols, why):
        for col in cols:
            removed = mask & df[col].notna()
            notes[removed] += df.loc[removed, col].map(
                lambda v, c=col: f'{c} {v:.10g} removed ({why}); ')
            df.loc[removed, col] = float('nan')

    for col in ('volumnOfEvent', 'rainfallData', 'latitude', 'longitude'):
        df[col] = pd.to_numeric(df[col], errors='coerce').astype(float)
    blank(is_placeholder_volume(df['volumnOfEvent']), ['volumnOfEvent'], 'placeholder')
    blank((df['rainfallData'] > MAX_RAINFALL_IN) | (df['rainfallData'] < 0),
          ['rainfallData'], 'impossible')
    has_coords = df['latitude'].notna() | df['longitude'].notna()
    in_ma = df['latitude'].between(*MA_LAT) & df['longitude'].between(*MA_LON)
    blank(has_coords & ~in_ma, ['latitude', 'longitude'], 'outside Massachusetts')

    df['dataCorrections'] = notes.str.rstrip('; ').where(notes != '', None)
    return df


_SHORT_DATE_RE = re.compile(r'(\d{1,2})[/-](\d{1,2})[/-](\d{2})')


def four_digit_year(date):
    """'2/15/05' or '2-15-05' -> '02/15/2005', the format most filings use.
    The lobbying records start in 2005, so every two-digit year is 20xx."""
    m = _SHORT_DATE_RE.fullmatch(date.strip()) if isinstance(date, str) else None
    if not m:
        return date
    month, day, year = m.groups()
    return f'{int(month):02d}/{int(day):02d}/20{year}'
