"""Per-cell OCR helpers for scanned House PTR grids. Stub OCR, no tesseract binary."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import List, Optional

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cell_ocr import (  # noqa: E402
    cell_span,
    fill_by_likeness,
    glyph_signature,
    read_date,
    read_owner,
    snap_rules,
    strip_rules,
)
from gridform import _split_bar_span  # noqa: E402


def _parse_date(raw: str) -> Optional[str]:
    m = re.fullmatch(r"(\d{2})/(\d{2})/(\d{2})", raw)
    return f"20{m.group(3)}-{m.group(1)}-{m.group(2)}" if m else None


def _parse_owner(raw: str) -> Optional[str]:
    raw = raw.strip().upper()
    return raw if raw in {"SP", "DC", "JT"} else None


class _Stub:
    def __init__(self, reads: List[str]):
        self.reads = list(reads)
        self.calls = 0

    def __call__(self, image, psm, whitelist):
        self.calls += 1
        return self.reads.pop(0) if self.reads else ""


def _text_cell(text: str, w: int = 120, h: int = 34) -> np.ndarray:
    img = np.full((h, w), 255, np.uint8)
    cv2.putText(img, text, (6, h - 9), cv2.FONT_HERSHEY_SIMPLEX, 0.7, 0, 2)
    return img


def test_snap_rules_moves_fit_onto_dashed_rule():
    img = np.full((400, 300), 255, np.uint8)
    for y in range(0, 400, 10):
        img[y:y + 6, 108:110] = 0
    assert snap_rules(img, [100, 200], 0, 400) == [108, 200]


def test_cell_span_stays_inside_the_rules():
    img = np.full((40, 200), 255, np.uint8)
    img[:, 20:23] = 0
    img[:, 150:153] = 0
    x0, x1 = cell_span(img, 0, 40, 21, 151)
    assert 22 < x0 < 30 and 140 < x1 < 150


def test_strip_rules_removes_grid_lines_and_keeps_text():
    img = _text_cell("DC", 200, 40)
    img[2, :] = 0
    img[:, 2] = 0
    clean = strip_rules(img)
    assert clean[2, 100] == 255 and clean[20, 2] == 255
    assert (clean < 160).sum() > 50


def test_read_date_takes_plurality_over_thinning_variants():
    ocr = _Stub(["11/O9/26", "11/08/26", "11/09/26", "11/09/26", "11/09/26"])
    raw, iso = read_date(_text_cell("11/09/26"), _parse_date, ocr)
    assert raw == "11/O9/26"
    assert iso == "2026-11-09"
    assert ocr.calls == 5


def test_read_date_stops_after_two_agreeing_reads():
    ocr = _Stub(["11/09/26", "11/09/26", "11/08/26"])
    _raw, iso = read_date(_text_cell("11/09/26"), _parse_date, ocr)
    assert iso == "2026-11-09" and ocr.calls == 2


def test_read_date_blank_cell_reads_nothing():
    ocr = _Stub(["11/09/26"])
    assert read_date(np.full((34, 120), 255, np.uint8), _parse_date, ocr) == ("", None)
    assert ocr.calls == 0


def test_read_owner_votes():
    ocr = _Stub(["0C", "DC", "DC"])
    assert read_owner(_text_cell("DC", 60), _parse_owner, ocr) == "DC"


def test_glyph_signature_matches_same_code_better_than_other_code():
    dc1, dc2, sp = (glyph_signature(_text_cell(t, 60)) for t in ("DC", "DC", "SP"))
    assert float(np.dot(dc1, dc2)) > 0.99
    assert float(np.dot(dc1, sp)) < 0.85


def test_fill_by_likeness_needs_similarity_and_margin():
    a = np.array([1.0, 0.0, 0.0])
    b = np.array([0.0, 1.0, 0.0])
    near_a = np.array([0.95, 0.05, 0.0]) / np.linalg.norm([0.95, 0.05, 0.0])
    tie = np.array([1.0, 1.0, 0.0]) / np.sqrt(2)
    far = np.array([0.0, 0.0, 1.0])
    labels = ["DC", "SP", None, None, None, None]
    sigs = [a, b, near_a, tie, far, None]
    assert fill_by_likeness(labels, sigs) == ["DC", "SP", "DC", None, None, None]


def test_split_bar_span_finds_two_rows_under_the_bar():
    xs = [0, 100, 200, 240, 280, 320, 400]
    img = np.full((200, 500), 255, np.uint8)
    for x in xs:
        img[:, x] = 0
    for cy in (40, 76):
        cv2.line(img, (225, cy - 7), (235, cy + 7), 0, 2)
        cv2.line(img, (225, cy + 7), (235, cy - 7), 0, 2)
    cuts = _split_bar_span(img, xs, 20, 96, 36.0, [])
    assert cuts[0] == 21 and len(cuts) == 2
    assert 50 < cuts[1] < 66


def test_split_bar_span_leaves_single_row_alone():
    xs = [0, 100, 200, 240, 280, 320, 400]
    img = np.full((200, 500), 255, np.uint8)
    cv2.line(img, (225, 33), (235, 47), 0, 2)
    cv2.line(img, (225, 47), (235, 33), 0, 2)
    assert _split_bar_span(img, xs, 20, 96, 36.0, []) == []
    assert _split_bar_span(img, xs, 20, 60, 36.0, []) == []
