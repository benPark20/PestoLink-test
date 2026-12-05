// Tests for arrange.js (card layout model + page divider limits).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Kind } from './protocol.js';
import {
  sizeRule, cardKey, clampSize, sizeOf, orderSection, moveKey, cellsFor, cleanSaved, dividerPixels, DIVIDER_LIMITS,
} from './arrange.js';

test('default sizes and what each kind can resize', () => {
  assert.deepEqual([sizeRule(Kind.GRAPH).w, sizeRule(Kind.GRAPH).h, sizeRule(Kind.GRAPH).resize], [6, 5, 'both']);
  assert.equal(sizeRule(Kind.READOUT).resize, 'both');
  assert.equal(sizeRule(Kind.BUTTON).resize, 'both');
  for (const k of [Kind.TUNE_NUMBER, Kind.CHOICE, Kind.TOGGLE, Kind.INDICATOR]) {
    assert.equal(sizeRule(k).resize, 'width');
    assert.equal(sizeRule(k).h, 1);
    assert.equal(sizeRule(k).maxH, 1, 'one-line widgets never get taller');
  }
});

test('clampSize keeps sizes inside the rules and whole', () => {
  assert.deepEqual(clampSize(Kind.GRAPH, 20, 1), { w: 12, h: 3 });
  assert.deepEqual(clampSize(Kind.GRAPH, 4.4, 6.6), { w: 4, h: 7 });
  assert.deepEqual(clampSize(Kind.GRAPH, 4.6, 6.4), { w: 5, h: 6 }, 'nearest cell, not always down');
  assert.deepEqual(clampSize(Kind.TUNE_NUMBER, 1, 5), { w: 3, h: 1 });
  assert.deepEqual(clampSize(Kind.BUTTON, 0, 9), { w: 1, h: 3 });
});

test('sizeOf: saved size (clamped) or the default', () => {
  const key = cardKey(Kind.GRAPH, 'Heading');
  assert.equal(key, 'graph:Heading');
  assert.equal(cardKey(Kind.READOUT, 'Heading'), 'entry:Heading', 'a graph and a readout can share a name');
  assert.deepEqual(sizeOf(Kind.GRAPH, key, null), { w: 6, h: 5 });
  assert.deepEqual(sizeOf(Kind.GRAPH, key, { size: { [key]: { w: 8, h: 4 } } }), { w: 8, h: 4 });
  assert.deepEqual(sizeOf(Kind.GRAPH, key, { size: { [key]: { w: 99, h: 0 } } }), { w: 12, h: 3 });
  assert.deepEqual(sizeOf(Kind.GRAPH, key, { size: { [key]: { w: 'x' } } }), { w: 6, h: 5 });
});

test('orderSection: saved order first, removed cards dropped, new cards at the end', () => {
  const saved = { order: { Shooter: ['entry:b', 'entry:gone', 'entry:a', 'entry:b'] } };
  assert.deepEqual(orderSection('Shooter', ['entry:a', 'entry:b', 'entry:new'], saved), ['entry:b', 'entry:a', 'entry:new']);
  assert.deepEqual(orderSection('Drive', ['entry:x', 'entry:y'], saved), ['entry:x', 'entry:y']);
  assert.deepEqual(orderSection('Shooter', ['entry:a'], { order: { Shooter: 'junk' } }), ['entry:a']);
});

test('moveKey', () => {
  const o = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveKey(o, 'd', 'a'), ['d', 'a', 'b', 'c']);
  assert.deepEqual(moveKey(o, 'a', 'd'), ['b', 'c', 'a', 'd']);
  assert.deepEqual(moveKey(o, 'b', null), ['a', 'c', 'd', 'b']);
  assert.deepEqual(moveKey(o, 'b', 'b'), o);
  assert.deepEqual(moveKey(o, 'zz', 'a'), o);
  assert.deepEqual(o, ['a', 'b', 'c', 'd'], 'input not changed');
});

test('cellsFor: pixels to grid cells (gaps counted)', () => {
  assert.equal(cellsFor(36, 36, 8), 1);
  assert.equal(cellsFor(36 * 3 + 8 * 2, 36, 8), 3);
  assert.equal(Math.round(cellsFor(100, 36, 8)), 2);
});

test('cleanSaved drops junk', () => {
  assert.deepEqual(cleanSaved(null), { order: {}, size: {} });
  assert.deepEqual(cleanSaved({ order: { A: ['x', 3, 'y'], B: 'no' }, size: { x: { w: 2, h: 1 }, y: { w: 'a', h: 1 }, z: null } }),
    { order: { A: ['x', 'y'] }, size: { x: { w: 2, h: 1 } } });
});

test('dividers never let one area cover another', () => {
  const L = DIVIDER_LIMITS;
  // Normal window: fractions honoured inside the limits.
  assert.deepEqual(dividerPixels({ bottomFrac: 0.3, inputsFrac: 0.58 }, 1000, 1900), { bottomPx: 300, inputsPx: 1102 });
  // Dragged to the extremes: stops at the limits.
  assert.deepEqual(dividerPixels({ bottomFrac: 0, inputsFrac: 0 }, 1000, 1900), { bottomPx: L.bottomMin, inputsPx: L.inputsMin });
  assert.deepEqual(dividerPixels({ bottomFrac: 1, inputsFrac: 1 }, 1000, 1900), { bottomPx: 1000 - L.dashMin, inputsPx: 1900 - L.terminalMin });
  // Window too small for both minimums: driving controls keep theirs.
  assert.deepEqual(dividerPixels({ bottomFrac: 0.5, inputsFrac: 0.5 }, 500, 1000), { bottomPx: L.bottomMin, inputsPx: L.inputsMin });
  assert.deepEqual(dividerPixels({ bottomFrac: 0.5, inputsFrac: 0.5 }, 200, 700), { bottomPx: 200, inputsPx: 700 });
});
