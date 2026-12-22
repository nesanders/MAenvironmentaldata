"""Clean-up rules for the MS4 annual reports, applied by assemble_db.py.

The AI extraction reads the municipality name and report year off each PDF, so
both vary with how the town filled in the form. MS4_extracted.csv keeps what was
extracted; the database gets the cleaned values.
"""
import re

import pandas as pd

_YEAR_RE = re.compile(r'[-_]ar(\d{2})[^/]*\.pdf$', re.IGNORECASE)
_PERIOD_END_RE = re.compile(r'^(\d{4})-06-30')
FIRST_YEAR = 2019  # first annual reports under the permit that took effect July 2018

# Permit holders that are a town's sewer agency rather than the town itself
_AGENCY_TO_TOWN = {
    'CHELSEA WSD': 'CHELSEA',
    'LYNN WATER & SEWER COMMISSION': 'LYNN',
    'LYNN WATER AND SEWER COMMISSION': 'LYNN',
}
_INSTITUTION_RE = re.compile(r'\b(COLLEGE|UNIVERSITY|DEPARTMENT|FELLOWS)\b')


def report_year(url, existing, period_end=None):
    """Fiscal year a report covers (FY2024 = July 2023 to June 2024).

    The extracted year is sometimes the year the period began, so a period ending
    June 30 decides it. Otherwise use the year in the file name ("_ar24.pdf"), and
    the extracted year only when neither is available.
    """
    m = _PERIOD_END_RE.match(str(period_end))
    if m and int(m.group(1)) >= FIRST_YEAR:
        return float(m.group(1))
    m = _YEAR_RE.search(str(url))
    if m:
        return 2000.0 + int(m.group(1))
    return existing


def normalize_municipality(name):
    """Upper-case town name without "Town of", "City of" or a trailing state name."""
    if not isinstance(name, str):
        return None
    name = name.strip().upper()
    name = re.sub(r'^(THE\s+)?((TOWN|CITY|PRESIDENT AND FELLOWS)\s+(OF\s+)?)', '', name)
    name = re.sub(r'[\s,]+(MA|MASSACHUSETTS)\.?$', '', name).strip()
    return _AGENCY_TO_TOWN.get(name, name)


def is_institution(municipality_normalized):
    """True for colleges and state agencies, whichever permit number they gave."""
    return isinstance(municipality_normalized, str) and bool(
        _INSTITUTION_RE.search(municipality_normalized))
