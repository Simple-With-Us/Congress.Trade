"""Per-cell OCR for printed House PTR grids.

Full-page Tesseract (psm 6) on a ruled grid reads the rules as letters and
splits words across cells, which left H-2026-9116437 with 326 rows of
"(unreadable asset)" and no dates. Reading each grid cell on its own, with
the rules whitened, upscaled 3x and padded, reads the same typed text cleanly.
"""
from __future__ import annotations

import re
from collections import Counter
from typing import Callable, List, Optional, Sequence, Tuple

import numpy as np

# (image, psm, whitelist) -> text. Injected so tests can run without Tesseract.
OcrFn = Callable[[np.ndarray, int, Optional[str]], str]

INK = 160
RULE_FRACTION = 0.6
DATE_CHARS = "0123456789/"
EDGE_JUNK = " |_'\"\x60~-.,:;"


def tesseract_ocr(image: np.ndarray, psm: int, whitelist: Optional[str]) -> str:
    import pytesseract

    config = f"--psm {psm}"
    if whitelist:
        config += f" -c tessedit_char_whitelist={whitelist}"
    return pytesseract.image_to_string(image, config=config)


def strip_rules(crop: np.ndarray) -> np.ndarray:
    """Whiten long printed rules (solid or dashed), keeping glyph pixels."""
    import cv2

    out = crop.copy()
    if out.size == 0:
        return out
    ink = (out < INK).astype(np.uint8) * 255
    h, w = ink.shape
    # Glyphs at 200 dpi are under ~18 px wide and tall; rules run much longer.
    horiz = cv2.morphologyEx(ink, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (max(24, w // 6), 1)))
    vert = cv2.morphologyEx(ink, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (1, max(24, int(h * 0.6)))))
    out[(horiz > 0) | (vert > 0)] = 255
    return out


def snap_rules(gray: np.ndarray, xs: Sequence[int], y0: int, y1: int, search: int = 14) -> List[int]:
    """Move each fitted column x onto the printed rule nearest to it.

    The column template can sit several pixels off the printed rule (8 px on
    H-2026-9116437), and House rules are often dashed, so a single row band
    cannot tell a rule from a letter stroke. Over the whole table height the
    rule column stands out.
    """
    region = gray[max(0, y0):max(y0 + 1, y1)] < INK
    frac = region.mean(axis=0) if region.size else np.zeros(gray.shape[1])
    width = gray.shape[1]
    out: List[int] = []
    for x in xs:
        lo, hi = max(0, int(x) - search), min(width, int(x) + search + 1)
        if hi <= lo:
            out.append(int(x))
            continue
        window = frac[lo:hi]
        best = int(np.argmax(window))
        out.append(lo + best if window[best] >= 0.3 else int(x))
    return out


def cell_span(gray: np.ndarray, top: int, bot: int, left: int, right: int, search: int = 3) -> Tuple[int, int]:
    """Inner x-span of a cell between the rules at snapped x positions."""
    band = gray[max(0, top):max(top + 1, bot)] < INK
    width = gray.shape[1]

    def rule_edges(x: int) -> Tuple[int, int]:
        lo, hi = max(0, x - search), min(width, x + search + 1)
        frac = band[:, lo:hi].mean(axis=0)
        if frac.size == 0 or frac.max() <= 0:
            return x, x
        peak = frac.max()
        hits = np.where(frac >= peak * 0.5)[0] + lo
        return int(hits.min()), int(hits.max())

    x0 = rule_edges(left)[1] + 2
    x1 = rule_edges(right)[0] - 2
    if x1 - x0 < 6:
        return left + 3, right - 3
    return x0, x1


def ink_box(crop: np.ndarray, pad: int = 2) -> Optional[Tuple[int, int, int, int]]:
    ink = crop < INK
    if ink.sum() < 12:
        return None
    rows = np.where(ink.any(axis=1))[0]
    cols = np.where(ink.any(axis=0))[0]
    return (
        max(0, int(rows[0]) - pad),
        min(crop.shape[0], int(rows[-1]) + pad + 1),
        max(0, int(cols[0]) - pad),
        min(crop.shape[1], int(cols[-1]) + pad + 1),
    )


def prepare(crop: np.ndarray, scale: float = 3.0) -> Optional[np.ndarray]:
    import cv2

    clean = strip_rules(crop)
    box = ink_box(clean)
    if box is None:
        return None
    y0, y1, x0, x1 = box
    clean = clean[y0:y1, x0:x1]
    clean = cv2.resize(clean, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    return cv2.copyMakeBorder(clean, 24, 24, 24, 24, cv2.BORDER_CONSTANT, value=255)


def asset_lines(text: str) -> List[str]:
    out: List[str] = []
    for line in text.splitlines():
        line = re.sub(r"\s+", " ", line).strip(EDGE_JUNK)
        # Specks read as one or two stray letters; real asset lines carry a word.
        if len(re.findall(r"[A-Za-z0-9&]", line)) < 3 and not re.search(r"[A-Za-z]{2}", line):
            continue
        if line:
            out.append(line)
    return out


def read_asset(crop: np.ndarray, ocr: OcrFn = tesseract_ocr) -> str:
    image = prepare(crop)
    if image is None:
        return ""
    return " ".join(asset_lines(ocr(image, 6, None)))


# (scale, white dilation radius, gaussian sigma). Bold digits on 200 dpi
# bilevel scans merge, closing the counter of a 9 so Tesseract reads 3, 5,
# 6, or 8. Thinning the ink after a smooth upscale reopens the counters; on
# H-2026-9116437 page 5 this took "11/09/26" from 12/16 to 14/16 reads, and
# the vote across variants settles the rest.
DATE_VARIANTS: Tuple[Tuple[float, int, float], ...] = (
    (6.0, 3, 1.0),
    (4.0, 1, 0.0),
    (3.0, 1, 0.0),
    (4.0, 2, 1.0),
    (3.0, 0, 0.0),
)


def prepare_thinned(crop: np.ndarray, scale: float, thin: int, sigma: float) -> Optional[np.ndarray]:
    import cv2

    clean = strip_rules(crop)
    box = ink_box(clean)
    if box is None:
        return None
    y0, y1, x0, x1 = box
    image = cv2.resize(clean[y0:y1, x0:x1], None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    if sigma:
        image = cv2.GaussianBlur(image, (0, 0), sigma)
    _t, image = cv2.threshold(image, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    if thin:
        image = cv2.dilate(image, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (thin * 2 + 1, thin * 2 + 1)))
    return cv2.copyMakeBorder(image, 30, 30, 30, 30, cv2.BORDER_CONSTANT, value=255)


def read_date(
    crop: np.ndarray,
    parse: Callable[[str], Optional[str]],
    ocr: OcrFn = tesseract_ocr,
) -> Tuple[str, Optional[str]]:
    """Read a MM/DD/YY cell under several preprocessings; plurality of valid dates wins.

    Returns (first raw read, date). Stops early once two reads agree with no
    dissent, or one date has three votes.
    """
    votes: Counter = Counter()
    order: List[str] = []
    first_raw = ""
    for scale, thin, sigma in DATE_VARIANTS:
        image = prepare_thinned(crop, scale, thin, sigma)
        if image is None:
            return "", None
        raw = re.sub(r"\s+", "", ocr(image, 7, DATE_CHARS))
        first_raw = first_raw or raw
        iso = parse(raw)
        if not iso:
            continue
        votes[iso] += 1
        if iso not in order:
            order.append(iso)
        # Two agreeing reads with no dissent settle it; otherwise read on.
        if votes[iso] >= 3 or (votes[iso] >= 2 and len(votes) == 1):
            break
    if not votes:
        return first_raw, None
    top = max(votes.values())
    return first_raw, next(iso for iso in order if votes[iso] == top)


def read_owner(
    crop: np.ndarray,
    parse: Callable[[str], Optional[str]],
    ocr: OcrFn = tesseract_ocr,
) -> Optional[str]:
    votes: Counter = Counter()
    for scale, psm in ((3.0, 8), (4.0, 7), (2.0, 8)):
        image = prepare(crop, scale)
        if image is None:
            return None
        owner = parse(ocr(image, psm, None))
        if owner:
            votes[owner] += 1
            if votes[owner] >= 2:
                break
    return votes.most_common(1)[0][0] if votes else None


def glyph_signature(crop: np.ndarray, size: Tuple[int, int] = (40, 16)) -> Optional[np.ndarray]:
    """Ink-box normalised bitmap of a short code cell (owner SP/DC/JT)."""
    import cv2

    clean = strip_rules(crop)
    box = ink_box(clean, pad=0)
    if box is None:
        return None
    y0, y1, x0, x1 = box
    ink = (clean[y0:y1, x0:x1] < INK).astype(np.float32)
    sig = cv2.resize(ink, size, interpolation=cv2.INTER_AREA).ravel()
    sig -= sig.mean()
    norm = float(np.linalg.norm(sig))
    return sig / norm if norm > 0 else None


def fill_by_likeness(
    labels: List[Optional[str]],
    signatures: List[Optional[np.ndarray]],
    min_similarity: float = 0.85,
) -> List[Optional[str]]:
    """Give an unread code cell the label of the read cell it matches best.

    Tesseract misses two-letter owner codes about a third of the time on
    200 dpi scans, but every DC on a page is the same printed glyph pair, so
    a cell that matches a read DC cell at 0.85 correlation is DC. The best
    label must also beat the best other label by 0.05, or the cell stays unread.
    """
    out = list(labels)
    known = [(label, sig) for label, sig in zip(labels, signatures) if label and sig is not None]
    if not known:
        return out
    for index, (label, sig) in enumerate(zip(labels, signatures)):
        if label or sig is None:
            continue
        best: dict = {}
        for other, other_sig in known:
            score = float(np.dot(sig, other_sig))
            best[other] = max(best.get(other, -1.0), score)
        ranked = sorted(best.items(), key=lambda kv: -kv[1])
        top_label, top = ranked[0]
        runner = ranked[1][1] if len(ranked) > 1 else -1.0
        if top >= min_similarity and top - runner >= 0.05:
            out[index] = top_label
    return out
