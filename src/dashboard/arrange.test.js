// Tests for arrange.js (free card layout + page divider limits).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Kind } from './protocol.js';
import {
  COLUMNS, ROW_PX, GAP_PX, sizeRule, cardKey, clampSize, clampPos, overlaps, firstFit, placeCard, layoutView,
  layoutHeight, columnPx, rectPx, cellsFromPx, cleanSaved, dividerPixels, DIVIDER_LIMITS,
} from './arrange.js';

const noOverlaps = (layout) => {
  const rs = Object.values(layout);
  for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) if (overlaps(rs[i], rs[j])) return false;
  return true;
};

test('default sizes and what each kind can resize', () => {
  assert.equal(COLUMNS, 24);
  assert.deepEqual([sizeRule(Kind.GRAPH).w, sizeRule(Kind.GRAPH).h, sizeRule(Kind.GRAPH).resize], [12, 10, 'both']);
  assert.equal(sizeRule(Kind.READOUT).resize, 'both');
  assert.equal(sizeRule(Kind.BUTTON).resize, 'both');
  for (const k of [Kind.TUNE_NUMBER, Kind.CHOICE, Kind.TOGGLE, Kind.INDICATOR]) {
    assert.equal(sizeRule(k).resize, 'width');
    assert.equal(sizeRule(k).h, 2);
    assert.equal(sizeRule(k).maxH, 2, 'one-line widgets never get taller');
  }
  // One-line cards are exactly 36 px: 2 rows + 1 gap.
  assert.equal(2 * ROW_PX + GAP_PX, 36);
});

test('every common "N cards per row" split is exact: widths + gaps fill the row', () => {
  const width = 1500;
  const col = columnPx(width);
  for (const n of [1, 2, 3, 4, 6, 8, 12, 24]) {
    const w = COLUMNS / n;
    assert.ok(Number.isInteger(w), `${n} per row`);
    const cards = Array.from({ length: n }, (_, i) => rectPx({ x: i * w, y: 0, w, h: 2 }, col));
    const last = cards[n - 1];
    assert.ok(Math.abs(last.left + last.width - width) < 1e-6, `${n} cards end at the right edge`);
    for (let i = 1; i < n; i++) {
      assert.ok(Math.abs(cards[i].left - (cards[i - 1].left + cards[i - 1].width) - GAP_PX) < 1e-6, 'one gap between neighbours');
      assert.ok(Math.abs(cards[i].width - cards[0].width) < 1e-6, 'all the same width');
    }
  }
  // A card spanning two half-width cards (with the gap) lines up exactly with both.
  const big = rectPx({ x: 0, y: 0, w: 12, h: 2 }, col);
  const a = rectPx({ x: 0, y: 2, w: 6, h: 2 }, col);
  const b = rectPx({ x: 6, y: 2, w: 6, h: 2 }, col);
  assert.ok(Math.abs(big.left + big.width - (b.left + b.width)) < 1e-6);
  assert.equal(a.left, big.left);
});

test('pixels <-> cells round-trip', () => {
  const col = columnPx(1200);
  for (const r of [{ x: 0, y: 0, w: 8, h: 2 }, { x: 5, y: 7, w: 13, h: 9 }, { x: 23, y: 40, w: 1, h: 1 }]) {
    const c = cellsFromPx(rectPx(r, col), col);
    for (const k of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(c[k] - r[k]) < 1e-9, `${k} of ${JSON.stringify(r)}`);
  }
});

test('clampSize / clampPos keep cards on the grid', () => {
  assert.deepEqual(clampSize(Kind.GRAPH, 40, 1), { w: 24, h: 6 });
  assert.deepEqual(clampSize(Kind.GRAPH, 7.4, 8.6), { w: 7, h: 9 });
  assert.deepEqual(clampSize(Kind.GRAPH, 7.6, 8.4), { w: 8, h: 8 }, 'nearest cell, not always down');
  assert.deepEqual(clampSize(Kind.TUNE_NUMBER, 1, 9), { w: 6, h: 2 });
  assert.deepEqual(clampSize(Kind.BUTTON, 0, 99), { w: 2, h: 8 });
  assert.deepEqual(clampPos(-3, -2, 8), { x: 0, y: 0 });
  assert.deepEqual(clampPos(20, 3.6, 8), { x: 16, y: 4 }, 'never past the right edge');
  assert.deepEqual(clampPos(7.5, 0, 4), { x: 8, y: 0 });
});

test('cards go anywhere; placing one pushes only what it covers, straight down', () => {
  const L = {
    a: { x: 0, y: 0, w: 8, h: 2 },
    b: { x: 8, y: 0, w: 8, h: 2 },
    c: { x: 8, y: 2, w: 8, h: 2 },
    d: { x: 16, y: 10, w: 8, h: 2 },   // far away: must not move
  };
  // Free placement in an empty spot: nothing else moves, gaps are allowed.
  const free = placeCard(L, 'a', { x: 2, y: 20, w: 8, h: 2 });
  assert.deepEqual(free.a, { x: 2, y: 20, w: 8, h: 2 });
  for (const k of ['b', 'c', 'd']) assert.deepEqual(free[k], L[k]);
  // Dropping onto b pushes b down, which pushes c down; d stays.
  const pushed = placeCard(L, 'a', { x: 8, y: 0, w: 8, h: 2 });
  assert.deepEqual(pushed.a, { x: 8, y: 0, w: 8, h: 2 });
  assert.deepEqual(pushed.b, { x: 8, y: 2, w: 8, h: 2 });
  assert.deepEqual(pushed.c, { x: 8, y: 4, w: 8, h: 2 });
  assert.deepEqual(pushed.d, L.d);
  assert.ok(noOverlaps(pushed));
  assert.deepEqual(L.a, { x: 0, y: 0, w: 8, h: 2 }, 'input not changed');
  // Growing a card pushes its neighbours below it.
  const grown = placeCard(L, 'b', { x: 8, y: 0, w: 16, h: 12 });
  assert.ok(noOverlaps(grown));
  assert.equal(grown.c.y, 12);
  assert.equal(grown.d.y, 12);
  assert.deepEqual(grown.a, L.a);
  // A card hit by two others at once goes below the LOWER one.
  const two = placeCard({
    tall: { x: 0, y: 0, w: 4, h: 10 },
    short: { x: 4, y: 0, w: 4, h: 2 },
    wide: { x: 2, y: 20, w: 4, h: 2 },
  }, 'wide', { x: 2, y: 20, w: 4, h: 2 });
  assert.deepEqual(two.wide, { x: 2, y: 20, w: 4, h: 2 });
  const both = placeCard({ a: { x: 0, y: 0, w: 4, h: 2 }, b: { x: 4, y: 0, w: 4, h: 10 }, c: { x: 0, y: 1, w: 8, h: 2 } }, 'a', { x: 0, y: 0, w: 4, h: 2 });
  assert.equal(both.c.y, 10, 'below b (bottom 10), not just below a (bottom 2)');
  assert.ok(noOverlaps(both));
});

test('random drops never leave overlaps or leave the grid', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let L = {};
  for (let i = 0; i < 20; i++) L[`k${i}`] = { ...firstFit(Object.values(L), 6, 2), w: 6, h: 2 };
  for (let n = 0; n < 300; n++) {
    const key = `k${Math.floor(rnd() * 20)}`;
    const w = 2 + Math.floor(rnd() * 22);
    const h = 2 + Math.floor(rnd() * 8);
    L = placeCard(L, key, { ...clampPos(rnd() * 24, rnd() * 30, w), w, h });
    assert.ok(noOverlaps(L), `drop ${n}`);
    assert.ok(Object.values(L).every((r) => r.x >= 0 && r.x + r.w <= COLUMNS && r.y >= 0));
  }
});

test('layoutView: saved spots kept, new cards fill the first free spot, damage repaired', () => {
  const cards = [
    { key: cardKey(Kind.GRAPH, 'RPM'), kind: Kind.GRAPH },
    { key: cardKey(Kind.TUNE_NUMBER, 'kP'), kind: Kind.TUNE_NUMBER },
    { key: cardKey(Kind.INDICATOR, 'Ready'), kind: Kind.INDICATOR },
  ];
  assert.equal(cards[0].key, 'graph:RPM');
  assert.equal(cardKey(Kind.READOUT, 'RPM'), 'entry:RPM', 'a graph and a readout can share a name');
  const fresh = layoutView(cards, undefined);
  assert.deepEqual(fresh['graph:RPM'], { x: 0, y: 0, w: 12, h: 10 });
  assert.deepEqual(fresh['entry:kP'], { x: 12, y: 0, w: 8, h: 2 });
  assert.deepEqual(fresh['entry:Ready'], { x: 12, y: 2, w: 6, h: 2 });
  const saved = { 'entry:kP': { x: 4, y: 30, w: 10, h: 5 }, 'entry:gone': { x: 0, y: 0, w: 4, h: 2 } };
  const L = layoutView(cards, saved);
  assert.deepEqual(L['entry:kP'], { x: 4, y: 30, w: 10, h: 2 }, 'kept, height clamped to one line');
  assert.equal(L['entry:gone'], undefined);
  assert.ok(noOverlaps(L));
  const clash = layoutView(cards, { 'graph:RPM': { x: 0, y: 0, w: 12, h: 10 }, 'entry:kP': { x: 2, y: 2, w: 8, h: 2 } });
  assert.ok(noOverlaps(clash), 'overlapping save is re-placed');
  assert.equal(layoutHeight(fresh), 10);
  assert.equal(layoutHeight({}), 0);
});

test('cleanSaved drops junk and the old format', () => {
  assert.deepEqual(cleanSaved(null), { version: 2, views: {} });
  assert.deepEqual(cleanSaved({ order: { A: ['x'] }, size: {} }), { version: 2, views: {} }, 'old section format');
  assert.deepEqual(cleanSaved({ views: { All: { a: { x: 1, y: 2, w: 3, h: 4 } } } }), { version: 2, views: {} }, 'unversioned');
  assert.deepEqual(cleanSaved({ version: 2, views: { All: { a: { x: 1, y: 2, w: 3, h: 4 }, b: { x: 'no' } }, Bad: 5 } }),
    { version: 2, views: { All: { a: { x: 1, y: 2, w: 3, h: 4 } } } });
});

test('dividers never let one area cover another', () => {
  const L = DIVIDER_LIMITS;
  assert.deepEqual(dividerPixels({ bottomFrac: 0.3, inputsFrac: 0.58 }, 1000, 1900), { bottomPx: 300, inputsPx: 1102 });
  assert.deepEqual(dividerPixels({ bottomFrac: 0, inputsFrac: 0 }, 1000, 1900), { bottomPx: L.bottomMin, inputsPx: L.inputsMin });
  assert.deepEqual(dividerPixels({ bottomFrac: 1, inputsFrac: 1 }, 1000, 1900), { bottomPx: 1000 - L.dashMin, inputsPx: 1900 - L.terminalMin });
  assert.deepEqual(dividerPixels({ bottomFrac: 0.5, inputsFrac: 0.5 }, 500, 1000), { bottomPx: L.bottomMin, inputsPx: L.inputsMin });
  assert.deepEqual(dividerPixels({ bottomFrac: 0.5, inputsFrac: 0.5 }, 200, 700), { bottomPx: 200, inputsPx: 700 });
});
