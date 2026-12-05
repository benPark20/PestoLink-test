// Value formatting shared by the widgets (pure: tested in widgets.test.js without a DOM).
import { Kind, ValueType } from './protocol.js';

// Numbers: whole numbers stay whole; floats get about 3 significant decimals.
export function formatValue(entry, value) {
  if (value === undefined || value === null) return '—';
  if (entry.valueType === ValueType.BOOL) return value ? 'true' : 'false';
  // Dropdowns, and whole-number readouts with .labels(): show the text for the value.
  if (entry.kind === Kind.CHOICE || (entry.kind === Kind.READOUT && entry.options?.length)) {
    return entry.options[value] ?? String(value);
  }
  if (entry.valueType === ValueType.I32) return String(value);
  const a = Math.abs(value);
  if (a >= 1000) return value.toFixed(0);
  if (a >= 100) return value.toFixed(1);
  if (a >= 1) return value.toFixed(2);
  return Number(value.toFixed(3)).toString();
}
