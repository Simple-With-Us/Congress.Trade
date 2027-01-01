"""PTR form-chrome (letterhead / column-header) detection.

Keep the regex in sync with looksLikeHeaderContaminatedAsset in
app/src/extraction/normalizer.ts.
"""
from __future__ import annotations

import re
from typing import Optional

_FORM_CHROME_RE = re.compile(
    r"(?:\bClerk of the House of Representatives\b|"
    r"\bLegislative Resource Center\b|"
    r"\bB-?81 Cannon Building\b|"
    r"\bCannon Building\b|"
    r"\bID Owner Asset Transaction Type\b|"
    r"\bTransaction Type Date Notification Date Amount\b|"
    r"\bPeriodic Transaction Report\b|"
    r"Name:\s*Hon\.|"
    r"Status:\s*Member|"
    r"State/District:)",
    re.IGNORECASE,
)


_SAMPLE_RE = re.compile(r"(?:mega|meg|mfg)co[a-z]?p")


def _looks_like_garbled_title(asset_name: str) -> bool:
    from gridform import looks_like_ptr_title

    return looks_like_ptr_title(asset_name)


def _looks_like_sample_row(asset_name: str) -> bool:
    letters = re.sub(r"[^a-z]", "", asset_name.lower())
    letters = re.sub(r"^(?:sp|jt|dc|wt)", "", letters)
    return bool(_SAMPLE_RE.search(letters)) and (
        "exam" in letters or "common" in letters or len(letters) <= 16
    )


def is_form_chrome_asset(asset_name: Optional[str]) -> bool:
    """True when assetName is letterhead/header chrome, not a security."""
    if not asset_name:
        return False
    if _FORM_CHROME_RE.search(asset_name):
        return True
    if re.sub(r"[^a-z]", "", asset_name.lower()) in {"yes", "no"}:
        return True
    return _looks_like_garbled_title(asset_name) or _looks_like_sample_row(asset_name)


# "Filing ID #20035402" printed in the top-right header of every page of an
# e-filed House PTR.  A paper scan (822xxxx / 911xxxx) that carries it is a
# hand-delivered printout of that e-filed report (H-2026-9116458).
_PRINTED_FILING_ID_RE = re.compile(
    r"Fil[il1]ng\s*[I1l]\s*[D0O]\s*[#:]?\s*(2\s*0(?:\s*\d){6})\b",
    re.IGNORECASE,
)


def parse_printed_filing_id(text: Optional[str]) -> Optional[str]:
    """Return the 8-digit e-file Filing ID printed on a PTR page, or None."""
    if not text:
        return None
    m = _PRINTED_FILING_ID_RE.search(text)
    if not m:
        return None
    digits = re.sub(r"\s", "", m.group(1))
    return digits if len(digits) == 8 else None
