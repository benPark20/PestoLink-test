// Card arrangement for the dashboard (PRD W7, 3.4). Pure functions, no DOM: unit-tested in
// arrange.test.js; dashboard.js does the dragging.
//
// Model: cards live in their group's section on a 12-column grid with fixed-height rows.
// Within a section they flow in a saved ORDER (dense packing fills holes), each with a
// SIZE in grid cells. Saved per robot, matched by card key (kind + name), so a schema
// change keeps everything it can; new cards go to the end of their section.

import { Kind } from './protocol.js';

export const COLUMNS = 12;
export const ROW_PX = 36;      // one grid row; tunables and indicators are one row tall
export const GAP_PX = 8;

// Default size and what can be resized, per widget kind.
//   both  = width and height (graphs, readouts, buttons)
//   width = width only; the widget is one line (tunables, indicators)
const SIZE_RULES = {
  [Kind.GRAPH]:       { w: 6, h: 5, resize: 'both',  minW: 3, maxW: 12, minH: 3, maxH: 14 },
  [Kind.READOUT]:     { w: 3, h: 1, resize: 'both',  minW: 2, maxW: 12, minH: 1, maxH: 4 },
  [Kind.BUTTON]:      { w: 2, h: 1, resize: 'both',  minW: 1, maxW: 12, minH: 1, maxH: 3 },
  [Kind.INDICATOR]:   { w: 3, h: 1, resize: 'width', minW: 2, maxW: 12, minH: 1, maxH: 1 },
  [Kind.TUNE_NUMBER]: { w: 4, h: 1, resize: 'width', minW: 3, maxW: 12, minH: 1, maxH: 1 },
  [Kind.CHOICE]:      { w: 4, h: 1, resize: 'width', minW: 3, maxW: 12, minH: 1, maxH: 1 },
  [Kind.TOGGLE]:      { w: 4, h: 1, resize: 'width', minW: 3, maxW: 12, minH: 1, maxH: 1 },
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
  const cw = Math.min(r.maxW, Math.max(r.minW, Math.round(w)));
  const ch = Math.min(r.maxH, Math.max(r.minH, Math.round(h)));
  return { w: cw, h: ch };
}

// Saved size if there is one (clamped to today's rules), else the default.
export function sizeOf(kind, key, saved) {
  const s = saved?.size?.[key];
  const r = sizeRule(kind);
  if (!s || !Number.isFinite(s.w) || !Number.isFinite(s.h)) return { w: r.w, h: r.h };
  return clampSize(kind, s.w, s.h);
}

// Order of the cards in one section: saved order for the ones that still exist, then any
// new ones in registration order.
export function orderSection(section, keysInDefaultOrder, saved) {
  const savedOrder = Array.isArray(saved?.order?.[section]) ? saved.order[section] : [];
  const present = new Set(keysInDefaultOrder);
  const out = [];
  for (const k of savedOrder) if (present.has(k) && !out.includes(k)) out.push(k);
  for (const k of keysInDefaultOrder) if (!out.includes(k)) out.push(k);
  return out;
}

// Moves `key` to just before `beforeKey` (or to the end if beforeKey is null).
export function moveKey(order, key, beforeKey) {
  if (key === beforeKey || !order.includes(key)) return order.slice();
  const out = order.filter((k) => k !== key);
  const i = beforeKey === null ? -1 : out.indexOf(beforeKey);
  if (i < 0) out.push(key);
  else out.splice(i, 0, key);
  return out;
}

// Grid cells for a dragged size in pixels.
export function cellsFor(px, cellPx, gapPx) {
  return (px + gapPx) / (cellPx + gapPx);
}

// Drops everything that isn't a sane layout (hand-edited or from an old version).
export function cleanSaved(raw) {
  const out = { order: {}, size: {} };
  if (!raw || typeof raw !== 'object') return out;
  if (raw.order && typeof raw.order === 'object') {
    for (const [section, keys] of Object.entries(raw.order)) {
      if (Array.isArray(keys)) out.order[section] = keys.filter((k) => typeof k === 'string');
    }
  }
  if (raw.size && typeof raw.size === 'object') {
    for (const [key, s] of Object.entries(raw.size)) {
      if (s && Number.isFinite(s.w) && Number.isFinite(s.h)) out.size[key] = { w: s.w, h: s.h };
    }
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
