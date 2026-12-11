// Card arrangement for the dashboard (PRD W7, 3.4). Pure functions, no DOM: unit-tested in
// arrange.test.js; dashboard.js does the dragging and drawing.
//
// Model: one free canvas per view ("All" and each group). Every card has a position and a
// size in grid cells, { x, y, w, h }, and stays exactly where it's put. Moving or resizing a
// card onto others pushes just those others down, so cards never overlap.
//
// Grid: 24 columns (divides evenly into 1, 2, 3, 4, 6, 8, 12 or 24 cards per row) and short
// 14 px rows, so one-line cards are 2 rows tall and everything snaps finely in both directions.
// Card size in pixels = w columns + the (w - 1) gaps between them, so 3 cards of width 8 with
// their 2 gaps fill a row exactly, the same way 2 cards of 12 or 4 cards of 6 do.

import { Kind } from './protocol.js';

export const COLUMNS = 24;
export const ROW_PX = 14;      // one row; one-line cards are 2 rows = 36 px
export const GAP_PX = 8;

// Default size and what can be resized, per widget kind (in grid cells).
//   both  = width and height (graphs, readouts, buttons)
//   width = width only; the widget is one line (tunables, indicators)
const SIZE_RULES = {
  [Kind.GRAPH]:       { w: 12, h: 10, resize: 'both',  minW: 6, maxW: 24, minH: 6, maxH: 40 },
  [Kind.READOUT]:     { w: 6,  h: 2,  resize: 'both',  minW: 4, maxW: 24, minH: 2, maxH: 10 },
  [Kind.BUTTON]:      { w: 4,  h: 2,  resize: 'both',  minW: 2, maxW: 24, minH: 2, maxH: 8 },
  [Kind.INDICATOR]:   { w: 6,  h: 2,  resize: 'width', minW: 4, maxW: 24, minH: 2, maxH: 2 },
  [Kind.TUNE_NUMBER]: { w: 8,  h: 2,  resize: 'width', minW: 6, maxW: 24, minH: 2, maxH: 2 },
  [Kind.CHOICE]:      { w: 8,  h: 2,  resize: 'width', minW: 6, maxW: 24, minH: 2, maxH: 2 },
  [Kind.TOGGLE]:      { w: 8,  h: 2,  resize: 'width', minW: 6, maxW: 24, minH: 2, maxH: 2 },
};

export function sizeRule(kind) {
  return SIZE_RULES[kind] ?? SIZE_RULES[Kind.READOUT];
}

// Graphs are keyed by their title (several entries can share one); everything else by name.
export function cardKey(kind, name) {
  return `${kind === Kind.GRAPH ? 'graph' : 'entry'}:${name}`;
}

export function clampSize(kind, w, h) {
  const r = sizeRule(kind);
  return {
    w: Math.min(r.maxW, Math.max(r.minW, Math.round(w))),
    h: Math.min(r.maxH, Math.max(r.minH, Math.round(h))),
  };
}

// A position snapped onto the grid and kept inside it (x >= 0, x + w <= 24, y >= 0).
export function clampPos(x, y, w) {
  return {
    x: Math.min(COLUMNS - w, Math.max(0, Math.round(x))),
    y: Math.max(0, Math.round(y)),
  };
}

export function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// First free spot, scanning top to bottom, left to right.
export function firstFit(placed, w, h) {
  for (let y = 0; ; y++) {
    for (let x = 0; x + w <= COLUMNS; x++) {
      const r = { x, y, w, h };
      if (!placed.some((p) => overlaps(p, r))) return { x, y };
    }
  }
}

// Puts `key` at `rect` and pushes anything it now covers straight down, then anything
// those cover, and so on. Nothing else moves. Returns a new layout { key: {x,y,w,h} }.
export function placeCard(layout, key, rect) {
  const out = { [key]: { ...rect } };
  const fixed = [out[key]];
  const others = Object.entries(layout)
    .filter(([k]) => k !== key)
    .map(([k, r]) => [k, { ...r }])
    .sort(([, a], [, b]) => a.y - b.y || a.x - b.x);
  for (const [k, r] of others) {
    for (;;) {
      const hit = fixed.filter((f) => overlaps(f, r));
      if (!hit.length) break;
      r.y = Math.max(...hit.map((f) => f.y + f.h));
    }
    out[k] = r;
    fixed.push(r);
  }
  return out;
}

// The layout for one view: saved rectangles (clamped to today's rules) for cards that still
// exist, then new cards in the first free spot, in registration order.
// cards: [{ key, kind }]
export function layoutView(cards, saved) {
  const out = {};
  const placed = [];
  const fresh = [];
  for (const c of cards) {
    const s = saved?.[c.key];
    if (s && [s.x, s.y, s.w, s.h].every(Number.isFinite)) {
      const size = clampSize(c.kind, s.w, s.h);
      const r = { ...clampPos(s.x, s.y, size.w), ...size };
      if (placed.some((p) => overlaps(p, r))) fresh.push(c);   // damaged save: re-place it
      else { out[c.key] = r; placed.push(r); }
    } else {
      fresh.push(c);
    }
  }
  for (const c of fresh) {
    const { w, h } = sizeRule(c.kind);
    const r = { ...firstFit(placed, w, h), w, h };
    out[c.key] = r;
    placed.push(r);
  }
  return out;
}

export function layoutHeight(layout) {
  return Math.max(0, ...Object.values(layout).map((r) => r.y + r.h));
}

// Grid cells <-> pixels. colPx = width of one column for the current canvas width.
export function columnPx(canvasWidth) {
  return (canvasWidth - GAP_PX * (COLUMNS - 1)) / COLUMNS;
}
export function rectPx(r, colPx) {
  return {
    left: r.x * (colPx + GAP_PX),
    top: r.y * (ROW_PX + GAP_PX),
    width: r.w * colPx + (r.w - 1) * GAP_PX,
    height: r.h * ROW_PX + (r.h - 1) * GAP_PX,
  };
}
// Pixel position/size -> (fractional) grid cells; round or clamp afterwards.
export function cellsFromPx({ left, top, width, height }, colPx) {
  return {
    x: left / (colPx + GAP_PX),
    y: top / (ROW_PX + GAP_PX),
    w: (width + GAP_PX) / (colPx + GAP_PX),
    h: (height + GAP_PX) / (ROW_PX + GAP_PX),
  };
}

// Saved layouts: { version: 2, views: { [view]: { [key]: {x,y,w,h} } } }. Anything else
// (including the old section/order format) is dropped and the defaults are used.
export function cleanSaved(raw) {
  const out = { version: 2, views: {} };
  if (!raw || typeof raw !== 'object' || raw.version !== 2 || !raw.views || typeof raw.views !== 'object') return out;
  for (const [view, cards] of Object.entries(raw.views)) {
    if (!cards || typeof cards !== 'object') continue;
    const v = {};
    for (const [key, r] of Object.entries(cards)) {
      if (r && [r.x, r.y, r.w, r.h].every(Number.isFinite)) v[key] = { x: r.x, y: r.y, w: r.w, h: r.h };
    }
    out.views[view] = v;
  }
  return out;
}

// ---- Page dividers (dashboard | inputs + terminal) ---------------------------------------

// Limits in CSS pixels, so no area can squeeze another out of view.
export const DIVIDER_LIMITS = Object.freeze({
  dashMin: 380,      // dashboard height
  bottomMin: 250,    // inputs + terminal height (every axis, button and Enable stay visible)
  inputsMin: 820,    // inputs width
  terminalMin: 300,  // terminal width
});

// Fractions → pixel sizes for the given space, respecting the limits. In a window too small
// for both minimums, the bottom row / inputs keep their minimum (driving stays usable) and
// the dashboard / terminal get what's left.
export function dividerPixels({ bottomFrac, inputsFrac }, height, width, limits = DIVIDER_LIMITS) {
  const fit = (frac, total, min, otherMin) => {
    const hi = total - otherMin;
    if (hi < min) return Math.max(0, Math.min(min, total));
    return Math.round(Math.min(hi, Math.max(min, frac * total)));
  };
  return {
    bottomPx: fit(bottomFrac, height, limits.bottomMin, limits.dashMin),
    inputsPx: fit(inputsFrac, width, limits.inputsMin, limits.terminalMin),
  };
}
