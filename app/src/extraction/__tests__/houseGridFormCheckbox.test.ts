import { describe, expect, it } from 'vitest';
import {
  CHECKBOX_PTR_TEMPLATES,
  COLUMN_TEMPLATES,
  OFFICIAL_PTR_TEMPLATE,
  fitCheckboxPtrLines,
  looksLikeCheckboxLabel,
  looksLikeCheckboxPtrTitle,
  looksLikeCheckboxSampleRow,
  planHouseGridColumns,
  readHouseGridForm,
  repairCheckboxYears,
  type GrayImage,
  type HouseGridOcrBox,
} from '../houseGridForm.ts';
import {
  looksLikeGarbledPtrTitle,
  looksLikeHeaderContaminatedAsset,
  looksLikePtrFormSampleAsset,
  looksLikePtrFormSampleDate,
} from '../extractRouting.ts';

type Mark = { col: number };

function line(image: GrayImage, x0: number, y0: number, x1: number, y1: number, thickness = 2): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let s = 0; s <= steps; s += 1) {
    const x = Math.round(x0 + ((x1 - x0) * s) / steps);
    const y = Math.round(y0 + ((y1 - y0) * s) / steps);
    for (let dy = 0; dy < thickness; dy += 1) {
      for (let dx = 0; dx < thickness; dx += 1) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < image.width && yy < image.height) image.pixels[yy * image.width + xx] = 0;
      }
    }
  }
}

function rect(image: GrayImage, x0: number, y0: number, x1: number, y1: number): void {
  line(image, x0, y0, x1, y0);
  line(image, x0, y1, x1, y1);
  line(image, x0, y0, x0, y1);
  line(image, x1, y0, x1, y1);
}

function drawCheckboxPage(template: readonly number[], marks: number[][], landscape: boolean, scale = 1) {
  const width = landscape ? 2200 : 1700;
  const height = landscape ? 1700 : 2200;
  const image: GrayImage = { width, height, pixels: new Uint8Array(width * height).fill(255) };
  const xs = template.map((v) => Math.round(v * scale));
  const rulesY = Array.from({ length: 8 }, (_, k) => 300 + k * 70);
  for (const x of xs) line(image, x, rulesY[0], x, rulesY[rulesY.length - 1]);
  for (const y of rulesY) line(image, xs[0], y, xs[xs.length - 1], y);
  marks.forEach((rowMarks, k) => {
    const mid = (rulesY[k] + rulesY[k + 1]) / 2;
    for (const col of [2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]) {
      const cx = Math.round((xs[col] + xs[col + 1]) / 2);
      rect(image, cx - 16, mid - 16, cx + 16, mid + 16);
    }
    for (const col of rowMarks) {
      const cx = Math.round((xs[col] + xs[col + 1]) / 2);
      line(image, cx - 10, mid, cx - 3, mid + 9, 3);
      line(image, cx - 3, mid + 9, cx + 11, mid - 10, 3);
    }
  });
  const bands = rulesY.slice(0, -1).map((y, k) => ({ y0: y, y1: rulesY[k + 1] }));
  return { image, xs, bands };
}

function box(x0: number, y0: number, x1: number, y1: number, text: string): HouseGridOcrBox {
  return { x0, y0, x1, y1, text, conf: 0.9 };
}

describe('20-rule checkbox House PTR', () => {
  it('fits the portrait and landscape templates at 150 and 200 DPI scale', () => {
    for (const template of CHECKBOX_PTR_TEMPLATES) {
      for (const scale of [0.75, 1]) {
        const fit = fitCheckboxPtrLines(template.map((v) => Math.round(v * scale)));
        expect(fit?.kind).toBe('checkbox');
        expect(fit?.inliers).toBe(20);
        expect(fit?.xs).toHaveLength(20);
      }
    }
  });

  it('does not take the 21-rule schedule or 18-rule printed PTR', () => {
    for (const template of [...COLUMN_TEMPLATES, OFFICIAL_PTR_TEMPLATE]) {
      expect(fitCheckboxPtrLines([...template])).toBeNull();
    }
  });

  it('reads checkmarks, Partial Sale, and both date columns', () => {
    for (const [index, landscape] of [[0, false], [1, true]] as const) {
      const { image, xs, bands } = drawCheckboxPage(CHECKBOX_PTR_TEMPLATES[index], [[2, 9], [3, 10], [4, 11], [5, 12]], landscape);
      expect(planHouseGridColumns(image)?.kind).toBe('checkbox');
      const names = ['Alpha Muni Bond', 'Beta Muni Bond', 'Gamma Muni Bond', 'Delta Muni Bond'];
      const boxes: HouseGridOcrBox[] = [];
      names.forEach((name, k) => {
        const mid = (bands[k].y0 + bands[k].y1) / 2;
        boxes.push(box(xs[1] + 10, mid - 10, xs[2] - 20, mid + 10, name));
        boxes.push(box(xs[6] + 8, mid - 10, xs[7] - 8, mid + 10, '11/10/26'));
        boxes.push(box(xs[7] + 8, mid - 10, xs[8] - 8, mid + 10, '12/01/26'));
      });
      const read = readHouseGridForm([{ image, boxes, page: 1 }]);
      expect(read.detected).toBe(true);
      expect(read.transactions.map((t) => t.txType)).toEqual(['B', 'S', 'S', 'E']);
      expect(read.transactions.map((t) => t.amountMin)).toEqual([15001, 50001, 100001, 250001]);
      expect(read.transactions.map((t) => t.txDate)).toEqual(['2026-11-10', '2026-11-10', '2026-11-10', '2026-11-10']);
      expect(read.transactions.map((t) => t.description)).toEqual(Array(4).fill('date notified 2026-12-01'));
      expect(read.transactions[2].supplementalText).toContain('partial');
    }
  });

  it('drops the garbled page title, the Yes label, and the garbled example row', () => {
    const { image, xs, bands } = drawCheckboxPage(CHECKBOX_PTR_TEMPLATES[1], [[2, 9], [2, 9], [3, 10], [5, 11]], true);
    const texts = ['Porlodi Tr sati Rp rt', 'Yes', 'wt Example Mega Cop Common', 'Icahn Enterprises LP'];
    const dates = ['', '', '02/05/24', '12/09/26'];
    const boxes: HouseGridOcrBox[] = [];
    texts.forEach((text, k) => {
      const mid = (bands[k].y0 + bands[k].y1) / 2;
      boxes.push(box(xs[1] + 10, mid - 10, xs[2] - 20, mid + 10, text));
      if (dates[k]) boxes.push(box(xs[6] + 8, mid - 10, xs[7] - 8, mid + 10, dates[k]));
    });
    const read = readHouseGridForm([{ image, boxes, page: 1 }]);
    expect(read.transactions.map((t) => t.txType)).toEqual(['E']);
    expect(read.transactions[0].assetName).toContain('Icahn');
  });

  it('repairs a misread year against the notification date', () => {
    expect(repairCheckboxYears('2028-11-13', '2026-12-01')).toEqual({ tradeDate: '2026-11-13', notifDate: '2026-12-01' });
    expect(repairCheckboxYears('2001-03-02', '2026-12-01')).toEqual({ tradeDate: null, notifDate: null });
    expect(repairCheckboxYears('2025-12-30', '2026-01-05')).toEqual({ tradeDate: '2025-12-30', notifDate: '2026-01-05' });
  });
});

describe('scan-reader chrome filters', () => {
  it('recognizes the garbled Periodic Transaction Report title', () => {
    expect(looksLikeGarbledPtrTitle('Porlodi Tr sati Rp rt')).toBe(true);
    expect(looksLikeCheckboxPtrTitle('Porlodi Tr sati Rp rt')).toBe(true);
    expect(looksLikeHeaderContaminatedAsset('Porlodi Tr sati Rp rt')).toBe(true);
    expect(looksLikeGarbledPtrTitle('US TSY NOTE 03 500 DUE 10 15 28')).toBe(false);
  });

  it('drops the IPO checkbox label Yes but not a Yes-named security', () => {
    expect(looksLikeHeaderContaminatedAsset('Yes')).toBe(true);
    expect(looksLikeCheckboxLabel('No.')).toBe(true);
    expect(looksLikeHeaderContaminatedAsset('Yes Bank Ltd')).toBe(false);
  });

  it('catches the garbled example row and its 2024 example dates', () => {
    expect(looksLikePtrFormSampleAsset('wt Example Mega Cop Common')).toBe(true);
    expect(looksLikePtrFormSampleAsset('Example Mega Cop Common Stock')).toBe(true);
    expect(looksLikeCheckboxSampleRow('wt Example Mega Cop Common', null, null)).toBe(true);
    expect(looksLikePtrFormSampleDate('02/05/24')).toBe(true);
    expect(looksLikePtrFormSampleDate('03/07/24')).toBe(true);
    expect(looksLikePtrFormSampleAsset('Mega Corp Holdings Inc.')).toBe(false);
    expect(looksLikePtrFormSampleAsset('Exxon Mobil Corp')).toBe(false);
  });
});
