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
