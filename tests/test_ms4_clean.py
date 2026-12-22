"""Rules that clean the extracted MS4 report year and municipality name."""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "get_data"))
from ms4_clean import is_institution, normalize_municipality, report_year  # noqa: E402

URL = "https://www.epa.gov/system/files/documents/2026-04/"


@pytest.mark.parametrize("url,existing,end,expected", [
    (URL + "avon_ma_ar24.pdf", 2023, "2024-06-30", 2024),          # year the period began
    (URL + "canton_ma_ar25.pdf", 2023, "2023-06-30", 2023),        # period beats file name
    (URL + "hatfield_ma_ar25.pdf", 2026, "2026-01-06", 2025),      # not a fiscal year end
    (URL + "palmer-ma-ar20.pdf", None, None, 2020),
    ("https://example.gov/report.pdf", 2021, None, 2021),
])
def test_report_year(url, existing, end, expected):
    assert report_year(url, existing, end) == expected


@pytest.mark.parametrize("raw,expected", [
    ("Town of Pembroke, MA", "PEMBROKE"),
    ("The Town of Sharon", "SHARON"),
    ("Town Whitman", "WHITMAN"),
    ("Springfield, Massachusetts", "SPRINGFIELD"),
    ("Stow MA", "STOW"),
    ("Lynn Water & Sewer Commission", "LYNN"),
    ("Manchester-by-the-Sea", "MANCHESTER-BY-THE-SEA"),
    (None, None),
])
def test_normalize_municipality(raw, expected):
    assert normalize_municipality(raw) == expected


def test_institutions():
    assert is_institution("MASSBAY COMMUNITY COLLEGE")
    assert is_institution("DEPARTMENT OF CONSERVATION AND RECREATION")
    assert not is_institution("COLRAIN")
