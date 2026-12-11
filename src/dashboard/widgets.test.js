// Tests for the pure parts of widgets.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Kind, ValueType } from './protocol.js';
import { formatValue } from './format.js';

test('formatValue: labelled readouts and dropdowns show text, others numbers', () => {
  const state = { kind: Kind.READOUT, valueType: ValueType.I32, options: ['Teleop', 'Auto'] };
  assert.equal(formatValue(state, 1), 'Auto');
  assert.equal(formatValue(state, 5), '5', 'no label for this value: the number');
  assert.equal(formatValue({ ...state, options: [] }, 1), '1');
  assert.equal(formatValue({ kind: Kind.CHOICE, valueType: ValueType.I32, options: ['A', 'B'] }, 0), 'A');
  assert.equal(formatValue({ kind: Kind.GRAPH, valueType: ValueType.I32, options: ['A', 'B'] }, 1), '1');
  assert.equal(formatValue(state, undefined), '—');
});
