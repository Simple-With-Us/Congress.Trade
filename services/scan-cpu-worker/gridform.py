"""Hand-delivered House PTR grid reader.

Fits the printed column rules, template-matches x marks, and leaves a row
with no single type mark untyped. The thresholds match
app/src/extraction/houseGridForm.ts. Text OCR stays on the worker's existing
CPU backend. This module does not call a vision model.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np

COLUMN_TEMPLATES: Tuple[Tuple[int, ...], ...] = (
    (217, 328, 865, 959, 1016, 1113, 1212, 1336, 1503, 1677, 1788, 1898, 1992, 2083, 2175, 2285, 2391, 2509, 2739, 2854, 3122),
    (216, 327, 834, 930, 984, 1079, 1171, 1290, 1469, 1655, 1757, 1862, 1956, 2045, 2137, 2245, 2344, 2458, 2679, 2797, 3046),
    (219, 331, 861, 955, 1010, 1105, 1202, 1321, 1481, 1648, 1758, 1859, 1948, 2036, 2125, 2233, 2336, 2453, 2668, 2783, 3033),
    (278, 395, 939, 1037, 1093, 1195, 1300, 1426, 1604, 1777, 1892, 2009, 2104, 2200, 2296, 2405, 2517, 2645, 2771, 2893, 3023),
)

# Purchase, sale, exchange, capital gains, partial. Printed header order.
TYPE_P, TYPE_S, TYPE_E, TYPE_CG, TYPE_PARTIAL = 2, 3, 4, 5, 6
AMOUNT_COLUMNS: Tuple[Tuple[int, str, Optional[int], Optional[int]], ...] = (
    (9, "A", 1001, 15000),
    (10, "B", 15001, 50000),
    (11, "C", 50001, 100000),
    (12, "D", 100001, 250000),
    (13, "E", 250001, 500000),
    (14, "F", 500001, 1000000),
    (15, "G", 1000001, 5000000),
    (16, "H", 5000001, 25000000),
    (17, "I", 25000001, 50000000),
    (18, "J", 50000001, None),
    (19, "K", None, None),
)
# Printed PTR: owner, asset, P/S/E, two dates, amount brackets A–J. No
# capital-gains column, no partial column, and no bracket K.
OFFICIAL_PTR_TEMPLATE: Tuple[int, ...] = (
    164, 242, 675, 716, 756, 795, 900, 1005, 1061, 1117, 1172, 1228, 1284, 1340, 1396, 1452, 1508, 1564,
)
OFFICIAL_PTR_MIN_HITS = 16
OFFICIAL_PTR_MIN_SCALE = 0.96
OFFICIAL_PTR_MAX_SCALE = 1.05
OFFICIAL_MARK_SCALE = 1.1
MARK_SCORE_MIN = 0.45
MARK_AMBIGUITY_GAP = 0.08
GRID_MIN_INLIERS = 14
GRID_STRONG_MARK = 0.55
DATE_RE = re.compile(r"^\D{0,2}(\d{1,2})\s*[/l1I|]\s*(\d{1,2})\s*[/l1I|]\s*(\d{2,4})\D{0,3}$")


@dataclass
class ColumnFit:
    scale: float
    offset: float
    xs: List[int]
    inliers: int
    kind: str = "schedule"


@dataclass
class ClassifiedMarks:
    tx_type: Optional[str]
    partial: bool
    cap_gains: bool
    amount_min: Optional[int]
    amount_max: Optional[int]
    amount_letter: Optional[str]
    type_reason: str
    amount_reason: str
    type_score: float
    amount_score: float


@dataclass
class GridRow:
    asset_name: str
    owner: Optional[str]
    tx_type: str
    tx_date: Optional[str]
    notif_date: Optional[str]
    amount_min: Optional[int]
    amount_max: Optional[int]
    confidence: float
    raw_text: str
    note: str
    warnings: List[str] = field(default_factory=list)
    cap_gains: bool = False
    is_option: bool = False
    ticker: Optional[str] = None


@dataclass
class OcrBox:
    x0: int
    y0: int
    x1: int
    y1: int
    text: str
    conf: float


# Printed checkbox x at X_GLYPH_REFERENCE_SCALE of the column templates.
X_GLYPH = (
    "#....#.",
    "##..##.",
    "######.",
    ".####..",
    ".####..",
    ".####..",
    ".#####.",
    "##..###",
    "#...###",
    ".....#.",
)
X_GLYPH_REFERENCE_SCALE = 0.667


def canonical_x_template() -> np.ndarray:
    height, width = len(X_GLYPH), len(X_GLYPH[0])
    image = np.full((height, width), 255, np.uint8)
    for y, row in enumerate(X_GLYPH):
        for x, ch in enumerate(row):
            if ch == "#":
                image[y, x] = 0
    return image


def x_template_for_fit(fit_scale: float) -> np.ndarray:
    clamped = min(1.4, max(0.45, fit_scale))
    factor = clamped / X_GLYPH_REFERENCE_SCALE
    src = canonical_x_template()
    width = max(3, int(round(src.shape[1] * factor)))
    height = max(3, int(round(src.shape[0] * factor)))
    return cv2.resize(src, (width, height), interpolation=cv2.INTER_NEAREST)


def fit_column_lines(detected: Sequence[int], min_scale: float = 0.5) -> Optional[ColumnFit]:
    """Same pair search as houseGridForm.ts fitColumnLines.

    Every detected pair is still scored against every template pair. The
    inlier count is the same sum, evaluated in array chunks so a dense page
    does not spend seconds in the Python interpreter. Scale stays in
    [min_scale, 1.4], matching the TypeScript bounds.
    """
    if len(detected) < 4:
        return None
    det = np.asarray([float(v) for v in detected], dtype=np.float64)
    n_det = int(det.shape[0])
    best: Optional[Tuple[int, float, float, float, Tuple[int, ...]]] = None
    pair_i, pair_j = np.triu_indices(n_det, 1)
    for template in COLUMN_TEMPLATES:
        tmpl = np.asarray(template, dtype=np.float64)
        n_tpl = int(tmpl.shape[0])
        left, right = np.triu_indices(n_tpl, 1)
        denom = tmpl[right] - tmpl[left]
        keep = denom != 0
        left, denom = left[keep], denom[keep]
        if denom.size == 0:
            continue
        span = det[pair_j] - det[pair_i]
        scale = span[:, None] / denom[None, :]
        offset = det[pair_i][:, None] - scale * tmpl[left][None, :]
        valid = (scale >= min_scale) & (scale <= 1.4)
        flat_scale = np.ascontiguousarray(scale[valid])
        flat_offset = np.ascontiguousarray(offset[valid])
        hypothesis_count = int(flat_scale.shape[0])
        if hypothesis_count == 0:
            continue
        for start in range(0, hypothesis_count, 4096):
            end = min(hypothesis_count, start + 4096)
            sc = flat_scale[start:end]
            off = flat_offset[start:end]
            nearest = np.full((end - start, n_det), np.inf, dtype=np.float64)
            for value in tmpl:
                predicted = off + sc * value
                nearest = np.minimum(nearest, np.abs(det[None, :] - predicted[:, None]))
            mask = nearest < 12
            inliers = mask.sum(axis=1)
            err = (nearest * mask).sum(axis=1)
            for index in range(end - start):
                count = int(inliers[index])
                error = float(err[index])
                if best is None or count > best[0] or (count == best[0] and error < best[1]):
                    best = (count, error, float(sc[index]), float(off[index]), template)
    if best is None or best[0] < 8:
        return None
    _count, _error, scale, offset, template = best
    xs = [int(round(offset + scale * value)) for value in template]
    return ColumnFit(scale, offset, xs, best[0], "schedule")


def expand_official_ptr_rules(rules: Sequence[int]) -> List[int]:
    """Map 18 printed rules onto the 21 schedule slots. Missing columns share a boundary."""
    def rule(index: int) -> int:
        return int(rules[index] if index < len(rules) else rules[-1])

    return [
        rule(0), rule(1), rule(2), rule(3), rule(4),
        rule(5), rule(5), rule(5),
        rule(6),
        rule(7), rule(8), rule(9), rule(10), rule(11), rule(12), rule(13), rule(14), rule(15), rule(16),
        rule(17), rule(17),
    ]


def fit_official_ptr_lines(detected: Sequence[int]) -> Optional[ColumnFit]:
    """Fit the printed PTR. A hit is a template rule with a line within 12px.

    Both outer rules have to hit, and the attached schedule stays under the
    hit floor so this fit does not steal those pages.
    """
    if len(detected) < 8:
        return None
    det = np.asarray([float(value) for value in detected], dtype=np.float64)
    tmpl = np.asarray(OFFICIAL_PTR_TEMPLATE, dtype=np.float64)
    pair_i, pair_j = np.triu_indices(int(det.shape[0]), 1)
    left, right = np.triu_indices(int(tmpl.shape[0]), 1)
    denom = tmpl[right] - tmpl[left]
    keep = denom != 0
    left, denom = left[keep], denom[keep]
    if denom.size == 0:
        return None
    span = det[pair_j] - det[pair_i]
    scale = span[:, None] / denom[None, :]
    offset = det[pair_i][:, None] - scale * tmpl[left][None, :]
    valid = (scale >= OFFICIAL_PTR_MIN_SCALE) & (scale <= OFFICIAL_PTR_MAX_SCALE)
    flat_scale = np.ascontiguousarray(scale[valid])
    flat_offset = np.ascontiguousarray(offset[valid])
    if flat_scale.size == 0:
        return None
    best: Optional[Tuple[int, float, float, float]] = None
    for start in range(0, int(flat_scale.shape[0]), 2048):
        end = min(int(flat_scale.shape[0]), start + 2048)
        sc = flat_scale[start:end]
        off = flat_offset[start:end]
        predicted = off[:, None] + sc[:, None] * tmpl[None, :]
        nearest = np.abs(predicted[:, :, None] - det[None, None, :]).min(axis=2)
        hit = nearest < 12
        hits = hit.sum(axis=1)
        err = (nearest * hit).sum(axis=1)
        endpoints = hit[:, 0] & hit[:, -1]
        for index in range(end - start):
            if not bool(endpoints[index]):
                continue
            count = int(hits[index])
            error = float(err[index])
            if best is None or count > best[0] or (count == best[0] and error < best[1]):
                best = (count, error, float(sc[index]), float(off[index]))
    if best is None or best[0] < OFFICIAL_PTR_MIN_HITS:
        return None
    _count, _error, scale_value, offset_value = best
    rules = [int(round(offset_value + scale_value * value)) for value in OFFICIAL_PTR_TEMPLATE]
    return ColumnFit(scale_value, offset_value, expand_official_ptr_rules(rules), best[0], "official")


def _best(scores: Sequence[float], indexes: Sequence[int]) -> Optional[Tuple[int, float, float]]:
    index = -1
    score = 0.0
    second = 0.0
    for i in indexes:
        value = scores[i] if i < len(scores) else 0.0
        if value > score:
            second = score
            score = value
            index = i
        elif value > second:
            second = value
    if index < 0 or score < MARK_SCORE_MIN:
        return None
    return index, score, second


def classify_mark_scores(scores: Sequence[float]) -> ClassifiedMarks:
    type_hit = _best(scores, (TYPE_P - 2, TYPE_S - 2, TYPE_E - 2))
    partial_score = scores[TYPE_PARTIAL - 2] if len(scores) > TYPE_PARTIAL - 2 else 0.0
    cg_score = scores[TYPE_CG - 2] if len(scores) > TYPE_CG - 2 else 0.0
    tx_type: Optional[str] = None
    type_reason = "unmarked"
    type_score = 0.0
    if type_hit and type_hit[1] - type_hit[2] >= MARK_AMBIGUITY_GAP:
        column = type_hit[0] + 2
        tx_type = {TYPE_P: "B", TYPE_S: "S", TYPE_E: "E"}[column]
        type_reason = "ok"
        type_score = type_hit[1]
    elif type_hit:
        type_reason = "ambiguous"
        type_score = type_hit[1]
    partial = partial_score >= MARK_SCORE_MIN
    if partial and tx_type in ("B", "E"):
        type_reason = "ambiguous"
        tx_type = None
    elif partial and tx_type is None and type_reason == "unmarked":
        tx_type = "S"
        type_reason = "ok"
        type_score = partial_score
    elif partial and tx_type == "S":
        type_score = max(type_score, partial_score)

    amount_indexes = tuple(column[0] - 2 for column in AMOUNT_COLUMNS)
    amount_hit = _best(scores, amount_indexes)
    amount_min = amount_max = None
    amount_letter = None
    amount_reason = "unmarked"
    amount_score = 0.0
    if amount_hit and amount_hit[1] - amount_hit[2] >= MARK_AMBIGUITY_GAP:
        column = next(item for item in AMOUNT_COLUMNS if item[0] - 2 == amount_hit[0])
        amount_score = amount_hit[1]
        amount_letter = column[1]
        if column[1] == "K":
            amount_reason = "column_k"
        else:
            amount_min, amount_max = column[2], column[3]
            amount_reason = "ok"
    elif amount_hit:
        amount_reason = "ambiguous"
        amount_score = amount_hit[1]
    return ClassifiedMarks(
        tx_type, partial and tx_type == "S", cg_score >= MARK_SCORE_MIN,
        amount_min, amount_max, amount_letter, type_reason, amount_reason,
        type_score, amount_score,
    )


def detect_vertical_lines(gray: np.ndarray, y0: int, y1: int, min_fraction: float = 0.18) -> List[int]:
    """Thin vertical rules. Broken rules still count; wide text blobs do not."""
    top, bot = max(0, y0), min(gray.shape[0], max(y0 + 1, y1))
    band = gray[top:bot]
    if band.size == 0:
        return []
    dark = band < 180
    cov = dark.mean(axis=0)
    idx = np.where(cov > min_fraction)[0]
    groups: List[List[int]] = []
    for x in idx.tolist():
        if groups and x - groups[-1][-1] <= 6:
            groups[-1].append(x)
        else:
            groups.append([x])
    scored: List[Tuple[float, int]] = []
    for group in groups:
        if len(group) > 12:
            continue
        center = int(round(sum(group) / len(group)))
        scored.append((float(cov[group].mean()), center))
    scored.sort(reverse=True)
    return sorted(center for _, center in scored[:28])


def _cluster(values: Sequence[int], gap: int) -> List[int]:
    groups: List[List[int]] = []
    for value in values:
        if groups and value - groups[-1][-1] <= gap:
            groups[-1].append(value)
        else:
            groups.append([value])
    return [int(round(sum(group) / len(group))) for group in groups]


def _median(values: Sequence[float]) -> float:
    if not values:
        return 64.0
    ordered = sorted(values)
    return float(ordered[len(ordered) // 2])


def _split_bar_span(
    gray: np.ndarray,
    xs: Sequence[int],
    bar_bottom: int,
    first_rule: int,
    pitch: float,
    edges: Sequence[int],
) -> List[int]:
    """Rows between the trust bar and the first solid rule, found from type marks.

    A short page (H-2026-9116437 page 11) can have two rows under the bar
    split only by a broken rule, a span that is neither one nor two pitches,
    and both rows were dropped. Each transaction row carries one X in the
    Purchase/Sale/Exchange columns, so the marks' y-centres give the rows.
    """
    span = first_rule - bar_bottom
    if span <= pitch * 1.35 or span > pitch * 4.5:
        return []
    if any(bar_bottom + 8 < edge < first_rule - 8 for edge in edges):
        return []
    import cv2

    x0, x1 = int(xs[2]) + 3, int(xs[5]) - 3
    if x1 - x0 < 10:
        return []
    region = (gray[bar_bottom + 3:first_rule - 3, x0:x1] < 160).astype(np.uint8)
    # Drop the column rules so only the marks stay as components.
    region[:, region.mean(axis=0) > 0.5] = 0
    count, _labels, stats, centroids = cv2.connectedComponentsWithStats(region, 8)
    centres = sorted(
        float(centroids[k][1]) + bar_bottom + 3
        for k in range(1, count)
        if 6 <= stats[k][cv2.CC_STAT_HEIGHT] <= pitch * 0.6 and 6 <= stats[k][cv2.CC_STAT_WIDTH] <= pitch * 0.6
    )
    rows = _cluster([int(c) for c in centres], int(pitch * 0.35))
    if len(rows) < 2:
        return []
    cuts = [int(round((a + b) / 2)) for a, b in zip(rows, rows[1:])]
    return [bar_bottom + 1, *cuts]


def row_bands(gray: np.ndarray, xs: Sequence[int]) -> Tuple[List[Tuple[int, int]], int]:
    """Amount-column rules. A stable pitch fills faint multi-row gaps.

    Pages with no section bar keep the original one-gap fill so a synthetic
    grid is unchanged. The section-bar count lets the cover page, which has
    rules and no trust bar, be skipped by the caller.
    """
    if len(xs) < 12:
        return [], 0
    x0, x1 = int(xs[7]), int(xs[-1])
    x0, x1 = max(0, x0), min(gray.shape[1], max(x0 + 1, x1))
    if x1 <= x0:
        return [], 0
    strip = gray[:, x0:x1]
    dark = strip < 200
    cov = dark.mean(axis=1)
    idx = np.where(cov > 0.22)[0]
    groups: List[List[int]] = []
    for y in idx.tolist():
        if groups and y - groups[-1][-1] <= 3:
            groups[-1].append(y)
        else:
            groups.append([y])
    rules: List[int] = []
    bars: List[Tuple[int, int]] = []
    bar_bottoms: List[int] = []
    for group in groups:
        if len(group) <= 5:
            rules.append(int(round(sum(group) / len(group))))
        elif len(group) >= 12:
            bars.append((group[0], group[-1]))
            bar_bottoms.append(group[-1])
    if len(rules) < 3 and not bar_bottoms:
        return [], 0
    first_bar = min(bar_bottoms) if bar_bottoms else None
    data_rules = sorted(rule for rule in rules if first_bar is None or rule > first_bar + 4)
    raw_gaps = [b - a for a, b in zip(data_rules, data_rules[1:])]
    small_gaps = [gap for gap in raw_gaps if 32 <= gap <= 70]
    can_subdivide = len(small_gaps) >= 2 and first_bar is not None
    pitch = _median(small_gaps) if can_subdivide else _median([gap for gap in raw_gaps if 24 <= gap <= 140])
    edges = list(data_rules)
    if can_subdivide and first_bar is not None and data_rules:
        for a, b in zip(data_rules, data_rules[1:]):
            gap = b - a
            slots = round(gap / pitch) if pitch else 1
            if 2 <= slots <= 8 and abs(gap - slots * pitch) <= pitch * 0.42:
                for k in range(1, slots):
                    edges.append(int(round(a + (k * gap) / slots)))
        span = data_rules[0] - first_bar
        slots = round(span / pitch) if pitch else 1
        if 1 <= slots <= 6 and abs(span - slots * pitch) <= pitch * 0.45:
            edges.append(first_bar + 4)
            for k in range(1, slots):
                edges.append(int(round(first_bar + (k * span) / slots)))
    else:
        if len(data_rules) < 2 and first_bar is None:
            return [], len(bar_bottoms)
        for a, b in zip(data_rules, data_rules[1:]):
            gap = b - a
            if pitch * 1.6 < gap < pitch * 2.5:
                edges.append(int(round(a + gap / 2)))
        if first_bar is not None:
            for bottom in bar_bottoms:
                nxt = min((edge for edge in edges if edge > bottom + 8), default=None)
                if nxt is not None and abs(nxt - bottom - pitch) <= pitch * 0.45:
                    edges.append(bottom + 1)
    if first_bar is not None and data_rules and pitch > 0:
        edges.extend(_split_bar_span(gray, xs, first_bar, data_rules[0], pitch, edges))
    # A row rule that touches a trust bar is absorbed into the bar. Keep the
    # one-pitch rows above and below it when the asset column still has ink.
    if pitch > 0 and bars:
        asset_left = int(xs[1]) + 6
        asset_right = int(xs[2]) - 6

        def _inked_row(y0: int, y1: int) -> bool:
            if asset_right - asset_left < 8 or y1 - y0 < 8:
                return False
            asset = gray[y0 + 4:y1 - 2, asset_left:asset_right:2]
            block = gray[y0:y1:2, x0:x1:4]
            if asset.size == 0 or float((asset < 160).mean()) < 0.035:
                return False
            if block.size and float((block < 150).mean()) > 0.45:
                return False
            return True

        for top, bottom in bars:
            prev = [rule for rule in data_rules if rule < top]
            nxt = [rule for rule in data_rules if rule > bottom]
            if prev:
                gap = top - prev[-1]
                if pitch * 0.75 <= gap <= pitch * 1.35 and _inked_row(prev[-1], top):
                    edges.append(top)
            if nxt:
                gap = nxt[0] - bottom
                if pitch * 0.75 <= gap <= pitch * 1.35 and _inked_row(bottom, nxt[0]):
                    edges.append(bottom + 1)
    sorted_edges = sorted({edge for edge in edges if first_bar is None or edge >= first_bar})
    bands: List[Tuple[int, int]] = []
    for top, bot in zip(sorted_edges, sorted_edges[1:]):
        height = bot - top
        if height < pitch * 0.55 or height > pitch * 1.8:
            continue
        # Rule detection above uses <200. Band solidity matches the TS DARK=150
        # scorer so a gray halo is not counted as a filled row.
        sample = strip[top + 2:bot - 2:2, ::4] < 150
        if sample.size and float(sample.mean()) > 0.45:
            continue
        bands.append((top, bot))
    if can_subdivide and bands:
        asset_left = int(xs[1]) + 6
        asset_right = int(xs[2]) - 6
        cursor = bands[-1][1]
        for _extra in range(4):
            nxt = int(round(cursor + pitch))
            if nxt > gray.shape[0] * 0.92 or asset_right - asset_left < 8:
                break
            asset = gray[cursor + 4:nxt - 2, asset_left:asset_right:2]
            block = gray[cursor:nxt:2, x0:x1:4]
            if asset.size == 0 or float((asset < 160).mean()) < 0.035:
                break
            if block.size and float((block < 150).mean()) > 0.45:
                break
            bands.append((cursor, nxt))
            cursor = nxt
    return bands, len(bar_bottoms)


def _parse_date(text: str) -> Optional[str]:
    match = DATE_RE.match(re.sub(r"\s+", "", text))
    if not match:
        return None
    month, day, year = int(match.group(1)), int(match.group(2)), int(match.group(3))
    if year < 100:
        year += 2000
    # "10" is often read as 16, 20, 30, or 40. Those months cannot exist, so keep the day.
    if month in (16, 18, 19, 20, 30, 40):
        month = 10
    if not (1 <= month <= 12 and 1 <= day <= 31 and 1990 <= year <= 2100):
        return None
    try:
        from datetime import datetime
        datetime(year, month, day)
    except ValueError:
        return None
    return f"{year:04d}-{month:02d}-{day:02d}"


def _owner(text: str) -> Optional[str]:
    token = re.sub(r"[^A-Z]", " ", text.upper())
    if re.search(r"\b(JT|JOINT)\b", token):
        return "joint"
    if re.search(r"\b(SP|SPOUSE)\b", token):
        return "spouse"
    if re.search(r"\b(DC|DEPENDENT)\b", token):
        return "dependent"
    if re.search(r"\bSELF\b", token):
        return "self"
    letters = re.sub(r"[^A-Z]", "", token)
    if len(letters) < 2 or len(letters) > 3:
        return None
    if letters in {"OC", "PC", "DO", "OD", "QC", "CG", "CD", "BC", "CC", "HC"}:
        return "dependent"
    if letters in {"SD", "SF", "PS"}:
        return "spouse"
    if letters in {"JI", "IT", "JF", "TJ"}:
        return "joint"
    return None


def _match_cell(cell: np.ndarray, template: np.ndarray) -> float:
    if cell.size == 0 or cell.shape[0] < 3 or cell.shape[1] < 3:
        return 0.0
    tmpl = template
    if cell.shape[0] < template.shape[0] or cell.shape[1] < template.shape[1]:
        factor = min(cell.shape[1] / template.shape[1], cell.shape[0] / template.shape[0]) * 0.9
        if factor < 0.3:
            return 0.0
        tmpl = cv2.resize(template, (max(3, int(template.shape[1] * factor)), max(3, int(template.shape[0] * factor))))
    result = cv2.matchTemplate(cell, tmpl, cv2.TM_CCOEFF_NORMED)
    if result.size == 0:
        return 0.0
    score = float(result.max())
    return 0.0 if not np.isfinite(score) else score


# Longest form words peel first. Equal lengths keep the source order.
_FORM_WORDS = tuple(sorted((
    "CORPORATION", "INCORPORATED", "INTERNATIONAL", "HOLDINGS", "COMPANIES",
    "PERPETUAL", "WHOLESALE", "COMMON", "COMPANY", "LIMITED", "SYSTEMS",
    "INDEX", "LINKED", "CLASS", "STOCK", "TRUST", "SHARE",
    "CORP", "INC", "LLC", "PLC", "CMN", "LTD", "FUND", "LINE", "HLDG",
    "USD", "US", "CO",
), key=len, reverse=True))
_FORM_PREFIXES = frozenset({"LLC", "PLC", "LINKED"})
_FORM_LEXICON = (
    "SEMICONDUCTOR", "HOLDINGS", "INCORPORATED", "TECHNOLOGY", "PHARMACEUTICALS",
    "COMMUNICATIONS", "UNSPONSORED", "CORPORATION", "INTERNATIONAL", "DIAGNOSTICS",
    "WHOLESALE", "MATERIALS", "ENTERPRISES", "INSTRUMENTS", "LABORATORIES",
)
_FORM_TOKEN_MAP = {
    "CMIN": "CMN",
    "CIMIN": "CMN",
    "CMMN": "CMN",
    "ICMN": "CMN",
    "CMI": "CMN",
    "CMM": "CMN",
    "CMNN": "CMN",
    "CMA": "CMN",
    "CRN": "CMN",
    "CHN": "CMN",
    "CIN": "CMN",
    "CNN": "CMN",
    "MIN": "CMN",
    "CIMN": "CMN",
    "CHIN": "CMN",
    "CHAN": "CMN",
    "HLDGCO": "HLDG CO",
    "PLE": "PLC",
    "PLO": "PLC",
    "HOLOINGS": "HOLDINGS",
    "HOLDNGS": "HOLDINGS",
    "CLASSA": "CLASS A",
    "CLASSB": "CLASS B",
}
_CO_REMAINDER_DENY = frozenset({"COST", "COCA", "TACO", "LOCO", "ARCO", "PEPSI", "DISCO", "GEICO"})
_COMPANY_TAIL = re.compile(r"^(CORPORATION|COMPANY|INCORPORATED|HOLDINGS|LIMITED|INC|CORP|PLC|LLC|CO)$")


def _edit_distance_at_most_1(left: str, right: str) -> bool:
    if abs(len(left) - len(right)) > 1:
        return False
    i = 0
    j = 0
    edits = 0
    while i < len(left) and j < len(right):
        if left[i] == right[j]:
            i += 1
            j += 1
            continue
        edits += 1
        if edits > 1:
            return False
        if len(left) == len(right):
            i += 1
            j += 1
        elif len(left) > len(right):
            i += 1
        else:
            j += 1
    if i < len(left) or j < len(right):
        edits += 1
    return edits <= 1


def _correct_form_word(token: str) -> str:
    if len(token) < 8 or token in _FORM_LEXICON:
        return token
    hits = [word for word in _FORM_LEXICON if _edit_distance_at_most_1(token, word)]
    return hits[0] if len(hits) == 1 else token


def _repair_index_token(token: str) -> Optional[List[str]]:
    if re.fullmatch(r"S[QR8]?PS?[O0]{1,3}D?INDEX", token):
        return ["S&P", "500", "INDEX"]
    if re.fullmatch(r"(?:SOO|SOD|S00|5OO)INDE[XK]", token):
        return ["500", "INDEX"]
    if re.fullmatch(r"(?:SOO|S00|5OO)", token):
        return ["500"]
    if re.fullmatch(r"(?:SRP|SQP|S8P)", token):
        return ["S&P"]
    return None


def _split_form_token(token: str) -> List[str]:
    if re.search(r"[()]", token):
        return [token]
    trimmed = re.sub(r"^[^A-Za-z0-9&]+|[^A-Za-z0-9&]+$", "", token)
    if not trimmed or not re.fullmatch(r"[A-Za-z0-9&]+", trimmed):
        return [token]
    upper = trimmed.upper()
    mapped = _FORM_TOKEN_MAP.get(upper)
    if mapped:
        return mapped.split(" ")
    index = _repair_index_token(upper)
    if index:
        return index
    if re.fullmatch(r"CLASS[ABC]", upper):
        return ["CLASS", upper[5:]]
    prefixes: List[str] = []
    suffixes: List[str] = []
    rest = upper
    for _guard in range(8):
        if len(rest) < 3:
            break
        peeled = False
        for word in _FORM_WORDS:
            if rest == word:
                prefixes.append(_FORM_TOKEN_MAP.get(word, word))
                rest = ""
                peeled = True
                break
            min_remainder = 4 if word in {"LINE", "FUND", "US", "CO"} else 3
            prefix_ok = word in _FORM_PREFIXES and rest.startswith(word) and len(rest) >= len(word) + min_remainder
            suffix_ok = rest.endswith(word) and len(rest) >= len(word) + min_remainder
            if not prefix_ok and not suffix_ok:
                continue
            if suffix_ok and rest[:-len(word)] in _CO_REMAINDER_DENY:
                continue
            piece = _FORM_TOKEN_MAP.get(word, word)
            if prefix_ok:
                prefixes.append(piece)
                rest = rest[len(word):]
            else:
                suffixes.insert(0, piece)
                rest = rest[:-len(word)]
            peeled = True
            break
        if not peeled:
            break
    if rest:
        prefixes.append(_FORM_TOKEN_MAP.get(rest, _correct_form_word(rest)))
    pieces = prefixes + suffixes
    if len(pieces) == 1 and pieces[0] == upper:
        return [token]
    return pieces


_TICKER_DENY = {
    "INC", "CMN", "LLC", "PLC", "CORP", "CO", "ETF", "LTD", "USD", "USD0", "ADR",
    "COM", "FUND", "CLASS", "HLDG", "STOCK", "TRUST", "THE", "AND", "NEW", "CL",
    "COMMON", "SHARES", "INDEX", "LINKED", "COMPANY",
}


def split_bare_ticker(text: str, spaces: int = 2) -> Tuple[Optional[str], str]:
    """Same ticker split as houseGridForm.ts splitBareTicker.

    One space peels a symbol only when the previous word is a form word or
    contains a lowercase letter. "US TREASURY NOTE" keeps NOTE.
    """
    found = re.search(r"\(([A-Z]{1,5})\)", text)
    if found:
        return found.group(1), text
    wide = re.search(r"^(.*\S)[ \t]{2,}([A-Z]{2,5})[ \t]*$", text)
    if wide and wide.group(2) not in _TICKER_DENY:
        return wide.group(2), wide.group(1)
    if spaces != 1:
        return None, text
    narrow = re.search(r"^(.*\S)[ \t]+([A-Z]{2,5})[ \t]*$", text)
    if not narrow or narrow.group(2) in _TICKER_DENY:
        return None, text
    previous = narrow.group(1).strip().split()[-1]
    letters = re.sub(r"[^A-Za-z]", "", previous).upper()
    if letters not in _TICKER_DENY and not re.search(r"[a-z]", previous):
        return None, text
    return narrow.group(2), narrow.group(1)


def clean_grid_asset_name(text: str) -> str:
    """Same form-word splits as houseGridForm.ts cleanGridAssetName."""
    tokens = [token for token in re.sub(r"[|`\u00b4\u2018\u2019_]+", " ", text).split() if token]
    words: List[str] = []
    for token_index, token in enumerate(tokens):
        for piece in _split_form_token(token):
            if piece == "SA" and words and words[-1] == "CLASS":
                words.append("A")
                continue
            if piece == "SB" and words and words[-1] == "CLASS":
                words.append("B")
                continue
            previous = words[-1] if words else ""
            if piece == "NC" and re.fullmatch(r"[A-Z]{4,}", previous):
                words.append("INC")
                continue
            if piece in {"MN", "CM", "CAN"} and _COMPANY_TAIL.fullmatch(previous):
                words.append("CMN")
                continue
            nxt = tokens[token_index + 1].upper() if token_index + 1 < len(tokens) else ""
            if piece == "SP" and re.match(r"(?:500|SOO|SOD|S00)", nxt):
                words.append("S&P")
                continue
            if words and words[-1] == piece:
                continue
            if len(piece) == 1 and piece != "&" and not re.fullmatch(r"[A-Z]", piece):
                continue
            words.append(piece)
    return re.sub(r"\s+", " ", " ".join(words)).strip()


def reading_order(boxes: Sequence[OcrBox]) -> str:
    """Group words into lines the way houseGridForm.ts readingOrder does."""
    ordered = sorted(boxes, key=lambda box: (box.y0, box.x0))
    lines: List[List[OcrBox]] = []
    for box in ordered:
        cy = (box.y0 + box.y1) / 2
        if not lines:
            lines.append([box])
            continue
        line = lines[-1]
        line_y = sum((entry.y0 + entry.y1) / 2 for entry in line) / len(line)
        if abs(cy - line_y) > 8:
            lines.append([box])
        else:
            line.append(box)
    parts: List[str] = []
    for line in lines:
        text = " ".join(
            box.text.strip()
            for box in sorted(line, key=lambda box: box.x0)
            if box.text.strip()
        )
        if text:
            parts.append(text)
    return re.sub(r"\s+", " ", " ".join(parts)).strip()


def asset_text(boxes: Sequence[OcrBox], xs: Sequence[int]) -> Tuple[str, float]:
    left = xs[1] - 8
    right = xs[2] - 4
    hits = [box for box in boxes if left <= box.x0 < right and box.text.strip()]
    if not hits:
        return "", 0.0
    conf = sum(box.conf for box in hits) / len(hits)
    return reading_order(hits), conf


def row_confidence(marks: ClassifiedMarks, asset_conf: float, has_date: bool, asset: str) -> float:
    """Same weights as houseGridForm.ts confidenceFor, including the asset term."""
    if marks.type_reason != "ok":
        return 0.35
    strong = (
        marks.type_score >= GRID_STRONG_MARK
        and marks.amount_reason == "ok"
        and marks.amount_score >= GRID_STRONG_MARK
        and has_date
        and len(asset.strip()) >= 4
        and asset_conf >= 0.45
    )
    if strong:
        return 0.97
    asset_term = 0.08 * min(1.0, asset_conf) if len(asset.strip()) >= 4 else 0.0
    return min(
        0.9,
        0.42
        + min(0.2, marks.type_score * 0.2)
        + (0.12 if marks.amount_reason == "ok" else 0.0)
        + (0.08 if has_date else 0.0)
        + asset_term,
    )


def official_ptr_row_bands(gray: np.ndarray, xs: Sequence[int]) -> List[Tuple[int, int]]:
    """Amount-column rules at the data pitch. The longest run is the table.

    The sample row is shorter than that pitch. Dollar-range header ink is
    thicker than a rule and is not a trust bar.
    """
    if len(xs) < 10:
        return []
    x0 = max(0, int(xs[9]))
    x1 = min(gray.shape[1], int(xs[-1]))
    if x1 - x0 < 40:
        return []
    dark = (gray[:, x0:x1] < 200).mean(axis=1) > 0.22
    groups: List[List[int]] = []
    for y, on in enumerate(dark.tolist()):
        if not on:
            continue
        if groups and y - groups[-1][-1] <= 3:
            groups[-1].append(y)
        else:
            groups.append([y])
    rules = [int(round(sum(group) / len(group))) for group in groups if len(group) <= 8]
    if len(rules) < 3:
        return []
    gaps = [rules[index + 1] - rules[index] for index in range(len(rules) - 1)]
    pitch_gaps = [gap for gap in gaps if 45 <= gap <= 90]
    chosen = pitch_gaps if len(pitch_gaps) >= 3 else [gap for gap in gaps if 24 <= gap <= 140]
    if not chosen:
        return []
    pitch = float(np.median(np.asarray(chosen, dtype=np.float64)))
    if not pitch > 0:
        return []
    candidates: List[Tuple[int, int]] = []
    for index in range(len(rules) - 1):
        y0, y1 = rules[index], rules[index + 1]
        height = y1 - y0
        if height < pitch * 0.8 or height > pitch * 1.35:
            continue
        sample = gray[y0 + 2:y1 - 2:2, x0:x1:4]
        if sample.size and float((sample < 150).mean()) > 0.45:
            continue
        candidates.append((y0, y1))
    runs: List[List[Tuple[int, int]]] = []
    run: List[Tuple[int, int]] = []
    for band in candidates:
        if run and band[0] != run[-1][1]:
            runs.append(run)
            run = []
        run.append(band)
    if run:
        runs.append(run)
    runs.sort(key=lambda item: (len(item), item[0][0] if item else 0), reverse=True)
    return runs[0] if runs else []


_SAMPLE_SQUASHED = re.compile(r"^(?:ex[a-z]{0,10})?(?:manufactur[a-z]{0,8}|mfg|mega|meg)corp(?:commonstock)?$")
_SAMPLE_DATES = {"2012-08-14", "2020-02-05", "2020-05-02"}


def _official_grid_chrome(asset: str, tx_date: Optional[str]) -> bool:
    """Header, sample, and attachment lines. Marks do not keep them."""
    if re.search(
        r"provide full name|ticker symbol|full asset name|filer notes|footnote|amount of transaction|type of trans|publicly disclosed",
        asset,
        re.I,
    ):
        return True
    if re.search(r"\bsee\s+attach(?:ment|ments)\b", asset, re.I):
        return True
    letters = re.sub(r"[^a-z]", "", asset.lower())
    if letters and _SAMPLE_SQUASHED.fullmatch(letters):
        return True
    if tx_date in _SAMPLE_DATES:
        return True
    return False



# 20-rule House PTR with printed checkboxes: owner, asset, Purchase, Sale,
# Partial Sale, Exchange, trade date, notification date, brackets A-K.
# Measured at 200 DPI on H-2026-9116448 (portrait) and H-2026-9116449 (landscape).
CHECKBOX_PTR_TEMPLATES: Tuple[Tuple[int, ...], ...] = (
    (154, 199, 516, 567, 615, 664, 712, 810, 921, 981, 1041, 1101, 1161, 1221, 1281, 1341, 1401, 1461, 1521, 1581),
    (154, 207, 611, 683, 754, 826, 902, 1092, 1269, 1333, 1398, 1462, 1527, 1590, 1653, 1717, 1782, 1846, 1910, 1970),
)
CHECKBOX_PTR_MIN_HITS = 18
CHECKBOX_PTR_TOLERANCE = 10
CHECKBOX_MARK_MIN = 0.19
CHECKBOX_MARK_GAP = 0.08
# Column index (left rule) of each checkbox column.
CHECKBOX_TYPE_COLUMNS: Tuple[Tuple[int, str], ...] = ((2, "B"), (3, "S"), (4, "S"), (5, "E"))
CHECKBOX_PARTIAL_COLUMN = 2  # index within CHECKBOX_TYPE_COLUMNS (column 4)
CHECKBOX_AMOUNT_START = 8
CHECKBOX_AMOUNTS: Tuple[Tuple[str, Optional[int], Optional[int]], ...] = (
    ("A", 1001, 15000), ("B", 15001, 50000), ("C", 50001, 100000), ("D", 100001, 250000),
    ("E", 250001, 500000), ("F", 500001, 1000000), ("G", 1000001, 5000000), ("H", 5000001, 25000000),
    ("I", 25000001, 50000000), ("J", 50000001, None), ("K", None, None),
)


def long_vertical_rules(gray: np.ndarray, min_length: int = 100) -> List[int]:
    """Vertical rules at least min_length px tall. Checkbox sides are shorter and drop out."""
    binary = (gray < 160).astype(np.uint8)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (1, min_length))
    opened = cv2.morphologyEx(binary, cv2.MORPH_OPEN, kernel)
    coverage = opened.mean(axis=0)
    groups: List[List[int]] = []
    for x in np.where(coverage > 0.01)[0].tolist():
        if groups and x - groups[-1][-1] <= 5:
            groups[-1].append(x)
        else:
            groups.append([x])
    return [int(round(sum(group) / len(group))) for group in groups]


def fit_checkbox_ptr_lines(detected: Sequence[int]) -> Optional[ColumnFit]:
    """Fit a 20-rule checkbox PTR. Both outer rules must hit and 18 rules must land."""
    if len(detected) < CHECKBOX_PTR_MIN_HITS:
        return None
    det = np.asarray([float(v) for v in detected], dtype=np.float64)
    best: Optional[Tuple[int, float, float, float, Tuple[int, ...]]] = None
    for template in CHECKBOX_PTR_TEMPLATES:
        tmpl = np.asarray(template, dtype=np.float64)
        for i in range(len(det)):
            for j in range(len(det)):
                if i == j:
                    continue
                for a in range(len(tmpl)):
                    for b in range(len(tmpl)):
                        if a == b or tmpl[b] == tmpl[a]:
                            continue
                        scale = (det[j] - det[i]) / (tmpl[b] - tmpl[a])
                        if not (0.5 <= scale <= 1.6):
                            continue
                        offset = det[i] - scale * tmpl[a]
                        near = np.abs(offset + scale * tmpl[:, None] - det[None, :]).min(axis=1)
                        if near[0] >= CHECKBOX_PTR_TOLERANCE or near[-1] >= CHECKBOX_PTR_TOLERANCE:
                            continue
                        hit = near < CHECKBOX_PTR_TOLERANCE
                        count = int(hit.sum())
                        error = float(near[hit].sum())
                        if best is None or count > best[0] or (count == best[0] and error < best[1]):
                            best = (count, error, float(scale), float(offset), template)
    if best is None or best[0] < CHECKBOX_PTR_MIN_HITS:
        return None
    count, _error, scale, offset, template = best
    xs = [int(round(offset + scale * value)) for value in template]
    return ColumnFit(scale, offset, xs, count, "checkbox")


def _long_horizontal_rules(gray: np.ndarray, spans: Sequence[Tuple[int, int]]) -> List[int]:
    found: List[int] = []
    for x0, x1 in spans:
        x0, x1 = max(0, x0), min(gray.shape[1], x1)
        if x1 - x0 < 20:
            continue
        dark = gray[:, x0:x1] < 200
        ys: List[int] = []
        for y, row in enumerate(dark):
            best = cur = 0
            for v in row.tolist():
                cur = cur + 1 if v else 0
                best = max(best, cur)
            if best > 0.8 * (x1 - x0):
                ys.append(y)
        found.extend(_cluster(ys, 3))
    return sorted(_cluster(sorted(found), 4))


def checkbox_ptr_row_bands(gray: np.ndarray, xs: Sequence[int]) -> List[Tuple[int, int]]:
    """Row bands from rules across the asset and date columns (no checkbox edges there)."""
    if len(xs) < 20:
        return []
    rules = _long_horizontal_rules(gray, ((xs[1] + 3, xs[2] - 3), (xs[6] + 3, xs[8] - 3)))
    bands = [(a, b) for a, b in zip(rules, rules[1:]) if b - a >= 12]
    if len(bands) < 2:
        return []
    heights = [b - a for a, b in bands]
    # Data rows share a pitch; the column-header bands above are taller.
    small = sorted(h for h in heights if h <= float(np.median(heights)))
    pitch = float(np.median(small)) if small else 0.0
    if pitch <= 0:
        return []
    keep = [(a, b) for a, b in bands if 0.5 * pitch <= b - a <= 1.45 * pitch]
    # Keep the longest consecutive run of table bands.
    runs: List[List[Tuple[int, int]]] = []
    run: List[Tuple[int, int]] = []
    for band in keep:
        if run and band[0] - run[-1][1] > 4:
            runs.append(run)
            run = []
        run.append(band)
    if run:
        runs.append(run)
    runs.sort(key=len, reverse=True)
    return runs[0] if runs else []


def checkbox_mark_score(cell: np.ndarray) -> float:
    """Largest stroke inside the printed checkbox, ignoring its border.

    Works for X marks and checkmarks. Page-1 scans print a shadow outline
    beside empty boxes; when that outline joins the box, the component spans
    the cell, so the inner printed checkbox is located by projection, and
    straight shadow lines inside the box are stripped before scoring.
    """
    if cell.size == 0 or cell.shape[0] < 8 or cell.shape[1] < 8:
        return 0.0
    binary = (cell < 150).astype(np.uint8)
    count, _labels, stats, _cent = cv2.connectedComponentsWithStats(binary, 8)
    best = -1
    best_area = 0
    for i in range(1, count):
        w, h, area = int(stats[i, 2]), int(stats[i, 3]), int(stats[i, 4])
        if w < 14 or h < 14:
            continue
        # The cell border (row rules joined to column rules) touches the crop edge.
        touches = (int(stats[i, 0]) == 0 or int(stats[i, 1]) == 0
                   or int(stats[i, 0]) + w >= cell.shape[1] or int(stats[i, 1]) + h >= cell.shape[0])
        if touches and (w > 0.85 * cell.shape[1] or h > 0.85 * cell.shape[0]):
            continue
        if area > best_area:
            best, best_area = i, area
    if best < 0:
        return 0.0
    x, y, w, h = (int(stats[best, k]) for k in range(4))
    touches_edge = x == 0 or y == 0 or x + w >= cell.shape[1] or y + h >= cell.shape[0]
    if touches_edge and (w > 0.85 * cell.shape[1] or h > 0.85 * cell.shape[0]):
        cols = binary.sum(axis=0)
        rows = binary.sum(axis=1)
        inner_c = [i for i, v in enumerate(cols.tolist()) if v >= 0.5 * h and 3 < i < cell.shape[1] - 4]
        inner_r = [i for i, v in enumerate(rows.tolist()) if v >= 0.5 * w and 3 < i < cell.shape[0] - 4]
        if len(inner_c) >= 2 and len(inner_r) >= 2:
            x, y = inner_c[0], inner_r[0]
            w, h = inner_c[-1] - x + 1, inner_r[-1] - y + 1
    margin = max(3, int(round(min(w, h) * 0.22)))
    inner = binary[y + margin:y + h - margin, x + margin:x + w - margin].copy()
    if inner.size == 0:
        return 0.0
    ih, iw = inner.shape
    for i, v in enumerate(inner.sum(axis=0).tolist()):
        if v >= 0.8 * ih:
            inner[:, max(0, i - 1):i + 2] = 0
    for i, v in enumerate(inner.sum(axis=1).tolist()):
        if v >= 0.8 * iw:
            inner[max(0, i - 1):i + 2, :] = 0
    n_inner, _lab, st, _c = cv2.connectedComponentsWithStats(inner, 8)
    biggest = max([int(st[i, 4]) for i in range(1, n_inner)] or [0])
    return biggest / float(inner.size)


def classify_checkbox_marks(types: Sequence[float], amounts: Sequence[float]) -> ClassifiedMarks:
    order = sorted(range(len(types)), key=lambda i: types[i], reverse=True)
    tx_type: Optional[str] = None
    reason = "unmarked"
    partial = False
    top_score = 0.0
    if order and types[order[0]] >= CHECKBOX_MARK_MIN:
        top, second = order[0], (order[1] if len(order) > 1 else None)
        top_score = types[top]
        second_score = types[second] if second is not None else 0.0
        if second_score >= CHECKBOX_MARK_MIN and top_score - second_score < CHECKBOX_MARK_GAP:
            # Sale plus Partial Sale both marked is still a sale.
            pair = {top, second}
            if pair == {1, CHECKBOX_PARTIAL_COLUMN}:
                tx_type, reason, partial = "S", "ok", True
            else:
                reason = "ambiguous"
        else:
            tx_type = CHECKBOX_TYPE_COLUMNS[top][1]
            reason = "ok"
            partial = top == CHECKBOX_PARTIAL_COLUMN
    a_order = sorted(range(len(amounts)), key=lambda i: amounts[i], reverse=True)
    amount_min = amount_max = None
    letter = None
    a_reason = "unmarked"
    a_score = 0.0
    if a_order and amounts[a_order[0]] >= CHECKBOX_MARK_MIN:
        top = a_order[0]
        a_score = amounts[top]
        second_score = amounts[a_order[1]] if len(a_order) > 1 else 0.0
        if second_score >= CHECKBOX_MARK_MIN and a_score - second_score < CHECKBOX_MARK_GAP:
            a_reason = "ambiguous"
        else:
            letter, amount_min, amount_max = CHECKBOX_AMOUNTS[top]
            a_reason = "column_k" if letter == "K" else "ok"
    return ClassifiedMarks(tx_type, partial, False, amount_min, amount_max, letter, reason, a_reason, top_score, a_score)


def looks_like_ptr_title(asset: str) -> bool:
    """OCR'd 'Periodic Transaction Report' page title, even badly garbled."""
    letters = re.sub(r"[^a-z]", "", asset.lower())
    if not letters or len(letters) > 60:
        return False
    words = re.findall(r"[a-z]+", asset.lower())
    has_report = bool(re.search(r"r[e]?p[o0]?rt|rpt", letters)) or any(
        _edit_distance_at_most_1(w, "report") for w in words
    )
    has_periodic = any(
        w.startswith(("peri", "porl", "perl", "prlod", "perlod")) or _edit_distance_at_most_1(w, "periodic")
        for w in words
    ) or bool(re.search(r"p[eo]?r[il]?od", letters))
    has_transaction = bool(re.search(r"tr[a-z]{0,3}s[a-z]?ti|trans", letters))
    return has_report and (has_periodic or has_transaction) and len(letters) <= 45


def looks_like_checkbox_label(asset: str) -> bool:
    return re.sub(r"[^a-z]", "", asset.lower()) in {"yes", "no"}


def repair_checkbox_years(
    trade_date: Optional[str], notif_date: Optional[str]
) -> Tuple[Optional[str], Optional[str]]:
    """A year digit misread ('26' as '28' or '01') shows up against the other date.

    When one date's year is more than a year from the other's, move it to the
    other date's year only if that leaves trade <= notification within 45 days.
    Otherwise drop the implausible date rather than emit a wrong year.
    """
    if not trade_date or not notif_date:
        return trade_date, notif_date
    from datetime import date

    def parsed(iso: str) -> Optional[date]:
        try:
            return date(int(iso[:4]), int(iso[5:7]), int(iso[8:10]))
        except ValueError:
            return None

    t, n = parsed(trade_date), parsed(notif_date)
    if t is None or n is None:
        return trade_date, notif_date
    if 0 <= (n - t).days <= 45:
        return trade_date, notif_date
    if abs(t.year - n.year) <= 1:
        return trade_date, notif_date
    try:
        moved_trade = t.replace(year=n.year)
    except ValueError:
        moved_trade = None
    if moved_trade is not None and 0 <= (n - moved_trade).days <= 45:
        return moved_trade.isoformat(), notif_date
    try:
        moved_notif = n.replace(year=t.year)
    except ValueError:
        moved_notif = None
    if moved_notif is not None and 0 <= (moved_notif - t).days <= 45:
        return trade_date, moved_notif.isoformat()
    # Neither year can be reconciled: keep the date nearer the filing season is
    # not knowable here, so drop both rather than publish a wrong year.
    return None, None


def read_checkbox_ptr_page(
    gray: np.ndarray,
    boxes: Sequence[OcrBox],
    fit: ColumnFit,
    page: int,
    cell_ocr_fn=None,
) -> List[GridRow]:
    xs = fit.xs
    bands = checkbox_ptr_row_bands(gray, xs)
    rows: List[GridRow] = []
    for top, bot in bands:
        types = [checkbox_mark_score(gray[top + 1:bot, xs[c] + 1:xs[c + 1]]) for c, _ in CHECKBOX_TYPE_COLUMNS]
        amounts = [
            checkbox_mark_score(gray[top + 1:bot, xs[CHECKBOX_AMOUNT_START + k] + 1:xs[CHECKBOX_AMOUNT_START + k + 1]])
            for k in range(len(CHECKBOX_AMOUNTS))
        ]
        marks = classify_checkbox_marks(types, amounts)
        in_band = [box for box in boxes if top <= (box.y0 + box.y1) / 2 <= bot]
        owner_text: Optional[str] = None
        asset = ""
        trade_date: Optional[str] = None
        notif_date: Optional[str] = None
        asset_conf = 0.5
        if cell_ocr_fn is not None:
            import cell_ocr

            def crop(x0: int, x1: int, inset: int) -> np.ndarray:
                left, right = cell_ocr.cell_span(gray, top, bot, x0, x1)
                return gray[max(0, top + inset):max(0, bot - inset), max(0, left):min(gray.shape[1], right + 1)]

            owner_text = cell_ocr.read_owner(crop(xs[0], xs[1], 2), _owner, cell_ocr_fn)
            asset = cell_ocr.read_asset(crop(xs[1], xs[2], 1), cell_ocr_fn) or ""
            _raw, trade_date = cell_ocr.read_date(crop(xs[6], xs[7], 2), _parse_date, cell_ocr_fn)
            _raw, notif_date = cell_ocr.read_date(crop(xs[7], xs[8], 2), _parse_date, cell_ocr_fn)
        if not asset:
            asset, asset_conf = asset_text(in_band, [xs[0], xs[1], xs[2]] + list(xs[2:]))
        if trade_date is None or notif_date is None:
            for box in in_band:
                iso = _parse_date(box.text)
                if not iso:
                    continue
                cx = (box.x0 + box.x1) / 2
                if trade_date is None and xs[6] - 8 <= cx < xs[7]:
                    trade_date = iso
                elif notif_date is None and xs[7] <= cx <= xs[8] + 8:
                    notif_date = iso
        owners = [owner_text] if owner_text else [
            o for o in (_owner(box.text) for box in in_band if box.x1 <= xs[1] + 12) if o
        ]
        marked = marks.type_reason != "unmarked" or marks.amount_reason != "unmarked"
        if not marked:
            continue
        if looks_like_ptr_title(asset) or looks_like_checkbox_label(asset):
            continue
        if _official_grid_chrome(asset, trade_date) or _checkbox_sample(asset, trade_date, notif_date):
            continue
        trade_date, notif_date = repair_checkbox_years(trade_date, notif_date)
        notes = [f"grid page {page}"]
        if marks.partial:
            notes.append("partial transaction box marked")
        if marks.type_reason == "unmarked":
            notes.append("transaction type was not marked")
        if marks.type_reason == "ambiguous":
            notes.append("transaction type marks were ambiguous")
        if marks.amount_reason == "unmarked":
            notes.append("no amount box marked")
        if marks.amount_reason == "ambiguous":
            notes.append("amount marks were ambiguous")
        if marks.amount_reason == "column_k":
            notes.append("amount column K marked")
        warnings = ["grid_type_unmarked"] if marks.type_reason != "ok" or marks.tx_type is None else []
        ticker, asset_name = split_bare_ticker(asset, 1)
        cleaned = clean_grid_asset_name(asset_name)
        rows.append(GridRow(
            asset_name=cleaned or asset_name or f"(unreadable asset p{page})",
            owner=OWNER_CODE.get(owners[0], owners[0]) if owners and owners[0] else None,
            tx_type=marks.tx_type or "",
            tx_date=trade_date,
            notif_date=notif_date,
            amount_min=marks.amount_min,
            amount_max=marks.amount_max,
            confidence=row_confidence(marks, asset_conf, trade_date is not None, asset),
            raw_text=f"{asset or '(unreadable)'} | type {marks.tx_type or 'unmarked'} | amt {marks.amount_letter or 'blank'}",
            note="; ".join(notes),
            warnings=warnings,
            cap_gains=False,
            is_option=asset.upper().startswith(("PUT/", "CALL/")),
            ticker=ticker,
        ))
    return rows


def _checkbox_sample(asset: str, trade_date: Optional[str], notif_date: Optional[str]) -> bool:
    letters = re.sub(r"[^a-z]", "", asset.lower())
    letters = re.sub(r"^(?:sp|jt|dc|wt)", "", letters)
    if re.search(r"(?:mega|meg|mfg)co[a-z]?p", letters) and ("exam" in letters or "common" in letters or len(letters) <= 16):
        return True
    return trade_date in _CHECKBOX_SAMPLE_DATES or notif_date in _CHECKBOX_SAMPLE_DATES


_CHECKBOX_SAMPLE_DATES = {"2012-08-14", "2020-02-05", "2020-05-02", "2024-02-05", "2024-03-07"}

def _plan_columns(gray: np.ndarray) -> Optional[ColumnFit]:
    height = gray.shape[0]
    detected = detect_vertical_lines(gray, int(height * 0.28), int(height * 0.92))
    official = fit_official_ptr_lines(detected)
    if official is not None:
        return official
    checkbox = fit_checkbox_ptr_lines(long_vertical_rules(gray))
    if checkbox is not None:
        return checkbox
    fit = fit_column_lines(detected)
    if fit is not None and fit.inliers >= GRID_MIN_INLIERS:
        return fit
    fallback = detect_vertical_lines(gray, int(height * 0.05), int(height * 0.72), 0.15)
    official = fit_official_ptr_lines(fallback)
    if official is not None:
        return official
    fit = fit_column_lines(fallback, 0.42)
    if fit is not None and fit.inliers >= GRID_MIN_INLIERS:
        return fit
    return None


OWNER_CODE = {"joint": "JT", "spouse": "SP", "dependent": "DC", "self": "SELF"}


def _cell_boxes(gray: np.ndarray, xs: Sequence[int], top: int, bot: int, ocr) -> List[OcrBox]:
    """OCR the owner, asset, and two date cells of one grid row on their own."""
    import cell_ocr

    height, width = gray.shape[:2]

    def crop(x0: int, x1: int, inset: int) -> np.ndarray:
        left, right = cell_ocr.cell_span(gray, top, bot, x0, x1)
        return gray[max(0, top + inset):min(height, bot - inset), max(0, left):min(width, right + 1)]

    out: List[OcrBox] = []
    owner = cell_ocr.read_owner(crop(int(xs[0]), int(xs[1]), 2), _owner, ocr)
    if owner:
        out.append(OcrBox(int(xs[0]) + 2, top + 2, int(xs[1]) - 2, bot - 2, OWNER_CODE[owner], 0.9))
    asset = cell_ocr.read_asset(crop(int(xs[1]), int(xs[2]), 1), ocr)
    if asset:
        out.append(OcrBox(int(xs[1]) + 2, top + 2, int(xs[2]) - 6, bot - 2, asset, 0.9))
    for left, right in ((int(xs[7]), int(xs[8])), (int(xs[8]), int(xs[9]))):
        _raw, iso = cell_ocr.read_date(crop(left, right, 2), _parse_date, ocr)
        if iso:
            out.append(OcrBox(left + 2, top + 2, right - 2, bot - 2, f"{iso[5:7]}/{iso[8:10]}/{iso[2:4]}", 0.9))
    return out


def has_any_mark(marks: ClassifiedMarks) -> bool:
    return marks.type_reason != "unmarked" or marks.amount_reason != "unmarked" or bool(marks.cap_gains)


def read_grid_page(
    gray: np.ndarray,
    boxes: Sequence[OcrBox],
    page: int = 1,
    cell_ocr_fn=None,
) -> Optional[List[GridRow]]:
    """Read one grid page.

    With cell_ocr_fn, each marked row's owner, asset, and date cells are read
    on their own and replace the full-page words in that row.
    """
    if gray.ndim == 3:
        gray = cv2.cvtColor(gray, cv2.COLOR_BGR2GRAY)
    height = gray.shape[0]
    fit = _plan_columns(gray)
    if fit is not None and fit.kind == "checkbox":
        return read_checkbox_ptr_page(gray, boxes, fit, page, cell_ocr_fn)
    if fit is None or len(fit.xs) < 21:
        return None
    template = x_template_for_fit(fit.scale * OFFICIAL_MARK_SCALE if fit.kind == "official" else fit.scale)
    xs = fit.xs
    if fit.kind == "official":
        bands = official_ptr_row_bands(gray, xs)
        section_bars = 0
    else:
        bands, section_bars = row_bands(gray, xs)
    # The cover prints a sample grid under the filer block and has no trust bar.
    # The printed PTR has that header rule and is not a cover.
    if fit.kind != "official" and section_bars == 0:
        x0, x1 = int(xs[7]), int(xs[-1])
        limit = int(height * 0.15)
        if x1 - x0 >= 20 and limit > 0:
            early = gray[:limit, max(0, x0):min(gray.shape[1], x1)]
            if early.size and float((early < 200).mean(axis=1).max()) > 0.22:
                return []
    rows: List[GridRow] = []
    owner_sigs: List[Optional[np.ndarray]] = []
    cell_xs: Sequence[int] = xs
    if cell_ocr_fn is not None and bands:
        import cell_ocr

        cell_xs = cell_ocr.snap_rules(gray, xs, bands[0][0], bands[-1][1])
    for top, bot in bands:
        scores: List[float] = []
        for column in range(2, 20):
            if column in (7, 8):
                scores.append(0.0)
                continue
            # Capital gains, partial, and bracket K are not printed on the PTR grid.
            if xs[column + 1] - xs[column] < 16:
                scores.append(0.0)
                continue
            cell = gray[top + 2:bot - 2, xs[column] + 4:xs[column + 1] - 4]
            scores.append(_match_cell(cell, template))
        marks = classify_mark_scores(scores)
        in_band = [box for box in boxes if top <= (box.y0 + box.y1) / 2 <= bot]
        if cell_ocr_fn is not None and has_any_mark(marks):
            cells = _cell_boxes(gray, cell_xs, top, bot, cell_ocr_fn)
            if cells:
                in_band = cells
        asset, asset_conf = asset_text(in_band, xs)
        owners = [owner for owner in (_owner(box.text) for box in in_band if box.x1 <= xs[1] + 12) if owner]
        trade_left, trade_right, notif_right = xs[7], xs[8], xs[9]
        trade_date: Optional[str] = None
        notif_date: Optional[str] = None
        for box in in_band:
            iso = _parse_date(box.text)
            if not iso:
                continue
            cx = (box.x0 + box.x1) / 2
            # The left date column is the trade. A missed word stays empty.
            if trade_left - 8 <= cx < trade_right:
                if trade_date is None:
                    trade_date = iso
            elif trade_right <= cx <= notif_right + 8:
                if notif_date is None:
                    notif_date = iso
        if trade_date and notif_date and trade_date[:4] == f"{int(notif_date[:4]) - 1:04d}":
            snapped = f"{notif_date[:4]}-{trade_date[5:]}"
            if snapped <= notif_date:
                trade_date = snapped
        has_mark = marks.type_reason != "unmarked" or marks.amount_reason != "unmarked" or marks.cap_gains
        if not asset and not has_mark:
            continue
        if fit.kind == "official":
            if _official_grid_chrome(asset, trade_date):
                continue
            if marks.type_reason != "ok" or not asset.strip():
                continue
        notes = [f"grid page {page}"]
        if marks.partial:
            notes.append("partial transaction box marked")
        if marks.type_reason == "unmarked":
            notes.append("transaction type was not marked")
        if marks.type_reason == "ambiguous":
            notes.append("transaction type marks were ambiguous")
        if marks.amount_reason == "unmarked":
            notes.append("no amount box marked")
        if marks.amount_reason == "ambiguous":
            notes.append("amount marks were ambiguous")
        if marks.amount_reason == "column_k":
            notes.append("amount column K marked")
        warnings = ["grid_type_unmarked"] if marks.type_reason != "ok" or marks.tx_type is None else []
        confidence = row_confidence(marks, asset_conf, trade_date is not None, asset)
        ticker, asset = split_bare_ticker(asset, 1 if fit.kind == "official" else 2)
        cleaned = clean_grid_asset_name(asset)
        if cell_ocr_fn is not None:
            import cell_ocr

            ox0, ox1 = cell_ocr.cell_span(gray, top, bot, int(cell_xs[0]), int(cell_xs[1]))
            owner_sigs.append(cell_ocr.glyph_signature(gray[top + 2:bot - 2, ox0:ox1 + 1]))
        rows.append(GridRow(
            asset_name=cleaned or asset or f"(unreadable asset p{page})",
            owner=owners[0] if owners else None,
            tx_type=marks.tx_type or "",
            tx_date=trade_date,
            notif_date=notif_date,
            amount_min=marks.amount_min,
            amount_max=marks.amount_max,
            confidence=confidence,
            raw_text=f"{asset or '(unreadable)'} | type {marks.tx_type or 'unmarked'} | amt {marks.amount_letter or 'blank'}",
            note="; ".join(notes),
            warnings=warnings,
            cap_gains=marks.cap_gains,
            is_option=asset.upper().startswith(("PUT/", "CALL/")),
            ticker=ticker,
        ))
    if cell_ocr_fn is not None and len(owner_sigs) == len(rows):
        import cell_ocr

        filled = cell_ocr.fill_by_likeness([row.owner for row in rows], owner_sigs)
        for row, owner in zip(rows, filled):
            if owner and not row.owner:
                row.owner = owner
                row.note = f"{row.note}; owner matched to a read owner cell"
    return rows
