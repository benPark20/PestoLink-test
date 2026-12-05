// Dashboard widgets: each one is { el, update(client, live) }.
// Readout, Indicator, Graph (watch) and TuneNumber, Choice, Toggle, Button (control).

import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { Kind, ValueType } from './protocol.js';
import { TuneState, ButtonState, parseNumber, sameValue } from './tunables.js';

// First line uses PestoLink green; the rest are picked to stay distinct on the grey cards.
const SERIES_COLORS = ['#4dae50', '#ffb74d', '#64b5f6', '#f48fb1', '#ba68c8', '#4dd0e1', '#fff176', '#bcaaa4'];

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// Numbers: whole numbers stay whole; floats get about 3 significant decimals.
export function formatValue(entry, value) {
  if (value === undefined || value === null) return '—';
  if (entry.valueType === ValueType.BOOL) return value ? 'true' : 'false';
  if (entry.kind === Kind.CHOICE) return entry.options[value] ?? String(value);
  if (entry.valueType === ValueType.I32) return String(value);
  const a = Math.abs(value);
  if (a >= 1000) return value.toFixed(0);
  if (a >= 100) return value.toFixed(1);
  if (a >= 1) return value.toFixed(2);
  return Number(value.toFixed(3)).toString();
}

function card(title, extraClass = '') {
  const root = el('div', `dash-card ${extraClass}`.trim());
  const head = el('div', 'dash-card-title', title);
  root.append(head);
  return { root, head };
}

// ---- Readout: name on the left, the number on the right (bigger when the card is taller) --

export function createReadout(id, entry) {
  const { root } = card(entry.name, 'dash-readout');
  const value = el('span', 'dash-readout-value', '—');
  const units = el('span', 'dash-units', entry.units || '');
  const line = el('div', 'dash-readout-line');
  line.append(value, units);
  root.append(line);
  return {
    el: root,
    update(client) {
      value.textContent = formatValue(entry, client.values.get(id)?.value);
    },
  };
}

// ---- Indicator: green / red light, then the name -------------------------------

export function createIndicator(id, entry) {
  const { root, head } = card(entry.name, 'dash-indicator');
  const light = el('span', 'dash-light');
  root.insertBefore(light, head);
  return {
    el: root,
    update(client, live) {
      const v = client.values.get(id)?.value;
      light.classList.toggle('on', live && v === true);
      light.classList.toggle('off', live && v === false);
    },
  };
}

// ---- Tunables: number / dropdown / toggle, each with its own confirm button (PRD §6.2) ----
//
// The widget only draws what its TunableModel (tunables.js) says. Typing calls
// model.edit(); the confirm button or Enter calls model.confirm(); Esc calls model.revert().

const CONFIRM_ICON = {
  [TuneState.SYNCED]: '✓',
  [TuneState.EDITED]: '↵',
  [TuneState.SENDING]: '',      // spinner (CSS)
  [TuneState.CLAMPED]: '⚠',
  [TuneState.REJECTED]: '✕',
  [TuneState.NO_REPLY]: '✕',
};

// Value -> text for an input box (no rounding beyond what a float32 really holds).
function inputText(entry, v) {
  if (v === undefined || v === null) return '';
  if (entry.valueType === ValueType.F32) return String(Number(Math.fround(v).toPrecision(7)));
  return String(v);
}

// Shared parts of every tunable card: title with the "changed from code" dot + ↺,
// the confirm button, and the note line under the control.
// One line: [name ● ↺ / note under it] [control] [confirm]. `row` is the root, so the
// widget adds its control with shell.row.append(control, shell.confirm).
function tunableShell(entry, model) {
  const { root, head } = card(entry.name, 'dash-tunable');
  const codeMark = el('span', 'dash-code-mark');
  const dot = el('span', 'dash-code-dot', '●');
  const reset = el('button', 'dash-reset', '↺');
  reset.tabIndex = -1;
  codeMark.append(dot, reset);
  const name = el('span', 'dash-tune-name', entry.name);
  head.textContent = '';
  head.append(name, codeMark);
  const label = el('div', 'dash-tune-label');
  const note = el('div', 'dash-tune-note', '');
  root.insertBefore(label, head);
  label.append(head, note);
  const row = root;
  const confirm = el('button', 'dash-confirm', '✓');
  confirm.tabIndex = -1;

  confirm.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();    // keep the cursor in the input
    model.confirm();
  });
  reset.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    model.resetToCode();
  });

  function draw(live) {
    const s = model.locked ? 'locked' : model.state;
    root.dataset.state = s;
    confirm.textContent = model.locked ? '🔒' : CONFIRM_ICON[model.state];
    confirm.disabled = !live || !model.canConfirm || model.locked;
    confirm.title = model.locked ? 'Disable the robot to change this'
      : model.state === TuneState.NO_REPLY ? 'No reply. Click to try again.'
      : model.state === TuneState.EDITED ? 'Send to robot (Enter). Esc puts the robot value back.'
      : model.state === TuneState.SYNCED ? 'The robot has this value' : model.message;
    const fromCode = model.changedFromCode;
    codeMark.style.visibility = fromCode ? 'visible' : 'hidden';
    reset.title = `Back to the code value (${formatValue(entry, entry.default)}). You still confirm it.`;
    dot.title = `Changed from the code value (${formatValue(entry, entry.default)})`;
    let text = '';
    if (model.robotNote !== null) text = `robot: ${formatValue(entry, model.robotNote)}`;
    else if (model.locked) text = 'disable robot to change';
    else if (!model.draftValid) text = entry.valueType === ValueType.I32 ? 'not a whole number' : 'not a number';
    else if ([TuneState.CLAMPED, TuneState.REJECTED, TuneState.NO_REPLY].includes(model.state)) text = model.message;
    note.textContent = text;
    note.title = text;
    root.classList.toggle('has-note', text !== '');
  }

  return { root, row, confirm, draw };
}

export function createTuneNumber(id, entry, model) {
  const shell = tunableShell(entry, model);
  const wrap = el('div', 'dash-input-wrap');
  const input = el('input', 'dash-input');
  input.type = 'text';
  input.inputMode = entry.valueType === ValueType.I32 ? 'numeric' : 'decimal';
  input.spellcheck = false;
  // Grey "min – max" inside the box; stays visible while typing (PRD W5).
  const range = el('span', 'dash-range', `${formatValue(entry, entry.min)} – ${formatValue(entry, entry.max)}`);
  wrap.append(input, range);
  shell.row.append(wrap, shell.confirm);

  input.addEventListener('input', () => model.edit(parseNumber(entry, input.value)));
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); model.confirm(); }
    if (ev.key === 'Escape') { ev.preventDefault(); model.revert(); input.value = inputText(entry, model.draft); }
  });

  return {
    el: shell.root,
    update(client, live) {
      // Only rewrite the box when the model's value differs from what's typed (so typing
      // "0." isn't turned into "0" under your cursor).
      if (model.draftValid && !sameValue(entry, parseNumber(entry, input.value), model.draft)) {
        input.value = inputText(entry, model.draft);
      }
      input.disabled = !live || model.locked || model.state === TuneState.SENDING;
      shell.draw(live);
    },
  };
}

export function createChoice(id, entry, model) {
  const shell = tunableShell(entry, model);
  const select = el('select', 'dash-select');
  entry.options.forEach((name, i) => {
    const o = el('option', '', name);
    o.value = String(i);
    select.append(o);
  });
  shell.row.append(select, shell.confirm);
  select.addEventListener('change', () => model.edit(Number(select.value)));
  select.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); model.confirm(); }
    if (ev.key === 'Escape') { ev.preventDefault(); model.revert(); }
  });
  return {
    el: shell.root,
    update(client, live) {
      if (model.draft !== undefined && select.value !== String(model.draft)) select.value = String(model.draft);
      select.disabled = !live || model.locked || model.state === TuneState.SENDING;
      shell.draw(live);
    },
  };
}

export function createToggle(id, entry, model) {
  const shell = tunableShell(entry, model);
  const sw = el('button', 'dash-switch');
  sw.tabIndex = -1;
  const knob = el('span', 'dash-switch-knob');
  sw.append(knob);
  shell.row.append(sw, shell.confirm);
  sw.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    if (model.known) model.edit(!model.draft);
  });
  return {
    el: shell.root,
    update(client, live) {
      sw.classList.toggle('on', model.draft === true);
      sw.disabled = !live || model.locked || model.state === TuneState.SENDING;
      shell.draw(live);
    },
  };
}

// ---- Button: one press, no confirm step; shows the robot's ACK ---------------------

const BUTTON_ICON = {
  [ButtonState.IDLE]: '',
  [ButtonState.PRESSING]: '',   // spinner
  [ButtonState.DONE]: '✓',
  [ButtonState.REJECTED]: '✕',
  [ButtonState.NO_REPLY]: '✕',
};

export function createButton(id, entry, model) {
  // The card is the button (no title line): name in the middle, ✓/✕/🔒 at the right.
  const { root, head } = card(entry.name, 'dash-button-card');
  head.remove();
  const b = el('button', 'dash-button', entry.name);
  b.tabIndex = -1;
  const status = el('span', 'dash-button-status', '');
  b.append(status);
  root.append(b);
  b.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    model.press();
  });
  return {
    el: root,
    update(client, live) {
      root.dataset.state = model.locked ? 'locked' : model.state;
      status.textContent = model.locked ? '🔒' : BUTTON_ICON[model.state];
      b.disabled = !live || model.locked || model.state === ButtonState.PRESSING;
      b.title = model.locked ? 'Disable the robot to press this' : model.message;
    },
  };
}

// ---- Graph: scrolling plot of one or more entries ---------------------------------

export function createGraph(title, members, prefs) {
  // members: [{ id, entry }]
  const { root, head } = card(title, 'dash-graph');
  head.textContent = '';
  const legend = el('span', 'dash-legend');
  members.forEach((m, i) => {
    const item = el('span', 'dash-legend-item');
    const sw = el('i', 'dash-legend-swatch');
    sw.style.background = SERIES_COLORS[i % SERIES_COLORS.length];
    item.append(sw, el('span', '', m.entry.name + (m.entry.units ? ` (${m.entry.units})` : '')));
    legend.append(item);
  });
  head.append(legend);
  const controls = el('div', 'dash-graph-controls');
  const pause = el('button', 'dash-small-button', 'Pause');
  const windowSel = el('select', 'dash-small-select');
  for (const s of [10, 30, 60]) {
    const o = el('option', '', `${s} s`);
    o.value = String(s);
    windowSel.append(o);
  }
  windowSel.value = String(prefs.get('window') ?? 10);
  controls.append(pause, windowSel);
  head.append(controls);
  const plotHost = el('div', 'dash-plot');
  root.append(plotHost);

  let paused = false;
  let frozen = null;
  pause.addEventListener('pointerdown', () => {
    paused = !paused;
    pause.textContent = paused ? 'Resume' : 'Pause';
    frozen = null;
  });
  windowSel.addEventListener('change', () => prefs.set('window', Number(windowSel.value)));

  // White text like the rest of the page; faint white grid lines on the grey card.
  const axisStroke = '#fff';
  const grid = { stroke: 'rgba(255,255,255,0.18)', width: 1 };
  const opts = {
    width: 400,
    height: 120,
    legend: { show: false },
    cursor: { drag: { x: false, y: false } },
    scales: { x: { time: false }, y: { auto: true } },
    axes: [
      { stroke: axisStroke, grid, ticks: grid, size: 28, font: '12px sans-serif', values: (u, v) => v.map((x) => `${(+x).toFixed(0)}s`) },
      { stroke: axisStroke, grid, ticks: grid, size: 48, font: '12px sans-serif' },
    ],
    series: [
      {},
      ...members.map((m, i) => ({
        label: m.entry.name,
        stroke: SERIES_COLORS[i % SERIES_COLORS.length],
        width: 2.5,
        spanGaps: true,
        points: { show: false },
        value: (u, v) => (v == null ? '—' : formatValue(m.entry, v)),
      })),
    ],
  };
  const plot = new uPlot(opts, [[], ...members.map(() => [])], plotHost);

  // The plot fills whatever space the card has (cards are resizable).
  const ro = new ResizeObserver(() => {
    const w = Math.max(120, Math.floor(plotHost.clientWidth));
    const h = Math.max(60, Math.floor(plotHost.clientHeight));
    if (w !== plot.width || h !== plot.height) plot.setSize({ width: w, height: h });
  });
  ro.observe(plotHost);

  let lastVersion = -1;
  return {
    el: root,
    update(client) {
      if (paused && frozen) return;
      if (client.dataVersion === lastVersion && !paused) return;
      lastVersion = client.dataVersion;
      const span = Number(windowSel.value);
      const end = client.robotTime;
      const start = end - span;
      const tables = members.map((m) => {
        const h = client.values.get(m.id)?.history;
        if (!h || !h.t.length) return [[], []];
        let i = 0;
        while (i < h.t.length && h.t[i] < start) i++;
        return [h.t.slice(i), h.v.slice(i)];
      });
      const data = tables.length === 1 ? tables[0] : uPlot.join(tables);
      plot.batch(() => {
        plot.setData(data, false);
        plot.setScale('x', { min: Math.max(0, start), max: Math.max(span, end) });
      });
      if (paused) frozen = true;
    },
    destroy() {
      ro.disconnect();
      plot.destroy();
    },
  };
}
