import type { Rect } from './types';

export interface GridSpec {
  cols: number;
  rows: number;
  gap: number;
  inset: number;
}

export const DEFAULT_GRID: GridSpec = { cols: 3, rows: 3, gap: 8, inset: 2 };

/**
 * Split an area into cols*rows tiles. Every tile is inset so the shell can
 * paint a 2px state border underneath the WebContentsView.
 */
export function gridRects(area: Rect, spec: GridSpec = DEFAULT_GRID): Rect[] {
  const { cols, rows, gap, inset } = spec;
  if (cols < 1 || rows < 1) return [];
  const cw = (area.width - gap * (cols - 1)) / cols;
  const ch = (area.height - gap * (rows - 1)) / rows;
  const out: Rect[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = Math.round(area.x + c * (cw + gap));
      const x1 = Math.round(area.x + c * (cw + gap) + cw);
      const y0 = Math.round(area.y + r * (ch + gap));
      const y1 = Math.round(area.y + r * (ch + gap) + ch);
      out.push({
        x: x0 + inset,
        y: y0 + inset,
        width: Math.max(1, x1 - x0 - inset * 2),
        height: Math.max(1, y1 - y0 - inset * 2),
      });
    }
  }
  return out;
}

/**
 * Default grid by open-pane count: 1 → focus, 2-4 → 2×2, 5-6 → 3×2,
 * 7-9 → 3×3, 10+ → 4×3.
 */
export function autoGridFor(count: number): { cols: number; rows: number } {
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  if (count <= 9) return { cols: 3, rows: 3 };
  return { cols: 4, rows: 3 };
}

/**
 * Page-zoom factor that fits content (`contentW`×`contentH`) entirely inside a
 * viewport (`width`×`height`) without cropping and without changing its aspect
 * ratio: the dimension that hits the edge first wins (contain).
 */
export function fitScale(contentW: number, contentH: number, width: number, height: number): number {
  if (!(contentW > 0 && contentH > 0 && width > 0 && height > 0)) return 1;
  return Math.min(width / contentW, height / contentH);
}

/** Keep a rect inside the window content area. */
export function clampRect(rect: Rect, area: Rect): Rect {
  const x = Math.max(area.x, Math.min(rect.x, area.x + area.width));
  const y = Math.max(area.y, Math.min(rect.y, area.y + area.height));
  return {
    x,
    y,
    width: Math.max(1, Math.min(rect.width, area.x + area.width - x)),
    height: Math.max(1, Math.min(rect.height, area.y + area.height - y)),
  };
}
