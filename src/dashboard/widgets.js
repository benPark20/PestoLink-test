// Dashboard widgets: each one is { el, update(client, live) }.
// Readout, Indicator and Graph are Phase 1. Tunables and buttons are shown read-only
// until Phase 2 adds confirm buttons and ACK handling.

import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { Kind, ValueType } from './protocol.js';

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

// ---- Readout: a big number ----------------------------------------------------

export function createReadout(id, entry) {
  const { root } = card(entry.name, 'dash-readout');
  const value = el('div', 'dash-readout-value', '—');
  const units = el('span', 'dash-units', entry.units ? ` ${entry.units}` : '');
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

// ---- Indicator: green / red light ---------------------------------------------

export function createIndicator(id, entry) {
  const { root } = card(entry.name, 'dash-indicator');
  const light = el('div', 'dash-light');
  root.append(light);
  return {
    el: root,
    update(client, live) {
      const v = client.values.get(id)?.value;
      light.classList.toggle('on', live && v === true);
      light.classList.toggle('off', live && v === false);
    },
  };
}

// ---- Read-only placeholder for tunables and buttons (Phase 2 replaces these) ----

export function createReadonlyTunable(id, entry) {
  const { root } = card(entry.name, 'dash-tunable');
  const value = el('div', 'dash-readout-value', '—');
  const range = entry.kind === Kind.TUNE_NUMBER ? `${formatValue(entry, entry.min)} – ${formatValue(entry, entry.max)}` : '';
  const note = el('div', 'dash-muted', [range, 'changing arrives in the next update'].filter(Boolean).join(' · '));
  root.append(value, note);
  return {
    el: root,
    update(client) {
      value.textContent = formatValue(entry, client.values.get(id)?.value);
    },
  };
}

export function createReadonlyButton(id, entry) {
  const { root } = card(entry.name, 'dash-button-card');
  const b = el('button', 'dash-button', entry.name);
  b.disabled = true;
  b.title = 'Buttons arrive in the next update';
  root.append(b);
  return { el: root, update() {} };
}

// ---- Graph: scrolling plot of one or more entries ---------------------------------

export function createGraph(title, members, prefs) {
  // members: [{ id, entry }]
  const { root, head } = card(title, 'dash-graph');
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
  const units = [...new Set(members.map((m) => m.entry.units).filter(Boolean))].join(', ');
  const opts = {
    width: 400,
    height: 180,
    legend: { show: true, live: false },
    cursor: { drag: { x: false, y: false } },
    scales: { x: { time: false }, y: { auto: true } },
    axes: [
      { stroke: axisStroke, grid, ticks: grid, values: (u, v) => v.map((x) => `${(+x).toFixed(0)}s`) },
      { stroke: axisStroke, grid, ticks: grid, label: units || undefined, size: 55 },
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

  // Keep the plot the width of its card.
  const ro = new ResizeObserver(() => {
    const w = Math.max(200, plotHost.clientWidth);
    if (w !== plot.width) plot.setSize({ width: w, height: 180 });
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
