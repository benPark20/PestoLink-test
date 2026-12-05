// The dashboard: the panel above the driving controls (PRD §6.1, 3.4 layout).
//
//   ┌ dashboard panel ─────────────────────────────────────────────────────────┐
//   │ (message, when there is one)                                             │
//   │ sections: one per group, cards on a 12-column grid (arrangeable)         │
//   │ Values: [badge] [Save] [Clear] [Config.h]  1 unsent …  [All|groups] [✎]  │
//   └──────────────────────────────────────────────────────────────────────────┘
//   connection panel (pageLayout.js mounts these in PestoLink's connect panel):
//     [Live] link health      and the one ENABLE / DISABLED button
//
// index.js calls:
//   dashboard.attachGatt(service, robotName, writeQueue)  after connecting (Web Bluetooth)
//   dashboard.detach()                                     on disconnect
//   dashboard.setVisible(bool)                             from the Settings toggle
// With ?fakerobot=1 in the URL, a "Connect fake robot" button appears (PRD W12).
//
// Enable/Disable (PRD §7): one button whose text and colour show the ROBOT's reported
// state; spacebar always disables (never enables); losing window focus or hiding the tab
// disables.
//
// Save to robot / Clear saved (PRD §8): the badge shows what the robot reports (code values,
// or saved values with the date). Save warns first if there are unsent changes; Clear always
// asks for a second click.

import { UUID, Kind, ValuesSource } from './protocol.js';
import { ActionModel, ButtonState, SAVE_FAIL_TEXT } from './tunables.js';
import { buildConfigH } from './configExport.js';
import { DashClient, DashState, EnableState } from './dashClient.js';
import { BleWriteQueue } from './bleWriteQueue.js';
import {
  createReadout, createIndicator, createGraph, createTuneNumber, createChoice, createToggle, createButton,
} from './widgets.js';
import {
  COLUMNS, ROW_PX, GAP_PX, sizeRule, cardKey, clampSize, sizeOf, orderSection, cellsFor, cleanSaved,
} from './arrange.js';

const OTHER_TAB = 'Other';
const ALL_TAB = 'All';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// Small per-robot preferences in localStorage (selected tab, graph windows, card layout).
function prefsFor(robotName, scope) {
  const key = `dash:${robotName}:${scope}`;
  let data = {};
  try { data = JSON.parse(localStorage.getItem(key) ?? '{}'); } catch { data = {}; }
  return {
    get: (k) => data[k],
    set: (k, v) => { data[k] = v; localStorage.setItem(key, JSON.stringify(data)); },
    all: () => data,
    replace: (d) => { data = d; localStorage.setItem(key, JSON.stringify(data)); },
  };
}

export function createDashboard(host) {
  const fakeMode = new URLSearchParams(location.search).has('fakerobot');

  // ---- static skeleton ----
  const panel = el('section', 'dash-panel');
  panel.id = 'dashboard-panel';
  const message = el('div', 'dash-message', '');
  const body = el('div', 'dash-body');          // scrolls; holds the sections
  const foot = el('div', 'dash-foot');

  // Footer, left: Values: [Code values]  [Save to robot] [Clear saved] [Config.h ⬇]  N unsent  note
  const valuesRow = el('div', 'dash-values-row');
  const sourceBadge = el('span', 'dash-source', '');
  const saveButton = el('button', 'dash-small-button dash-save', 'Save to robot');
  const clearButton = el('button', 'dash-small-button dash-clear', 'Clear saved');
  const configButton = el('button', 'dash-small-button dash-config', 'Config.h ⬇');
  const unsent = el('span', 'dash-unsent', '');   // "N unsent changes" (PRD §6.2)
  const valuesNote = el('span', 'dash-values-note', '');
  valuesRow.append(el('span', 'dash-values-label', 'Values:'), sourceBadge, saveButton, clearButton, configButton, unsent, valuesNote);
  // Footer, while arranging: what the handles do, and Reset.
  const arrangeHelp = el('div', 'dash-arrange-help');
  const resetLayout = el('button', 'dash-small-button', 'Reset layout');
  arrangeHelp.append(
    el('span', '', 'Drag a card to move it · '),
    el('b', '', 'corner'), el('span', '', ' = width + height · '),
    el('b', '', 'side bar'), el('span', '', ' = width only'),
    resetLayout,
  );
  // Footer, right: [All | groups]  [✎ Arrange]
  const tabs = el('div', 'dash-tabs');
  const arrangeButton = el('button', 'dash-small-button dash-arrange', '✎ Arrange');
  let fakeButton = null;
  if (fakeMode) fakeButton = el('button', 'dash-small-button dash-fake', 'Connect fake robot');
  foot.append(valuesRow, arrangeHelp, ...(fakeButton ? [fakeButton] : []), tabs, arrangeButton);
  for (const b of [saveButton, clearButton, configButton, resetLayout, arrangeButton, fakeButton]) if (b) b.tabIndex = -1;
  panel.append(message, body, foot);
  host.append(panel);

  // Connection panel parts (mounted into PestoLink's connect panel by pageLayout.js).
  const connEl = el('div', 'dash-conn');
  const healthLine = el('div', 'dash-conn-health');
  const stateBadge = el('span', 'dash-state', 'Not connected');
  const health = el('span', 'dash-health', '');
  healthLine.append(stateBadge, health);
  const enableButton = el('button', 'dash-enable');
  enableButton.tabIndex = -1;   // never keyboard-focused, so space/enter can't "press" it
  const enableText = el('span', 'dash-enable-text', 'DISABLED');
  const enableSub = el('small', 'dash-enable-sub', '');
  enableButton.append(enableText, enableSub);
  connEl.append(healthLine, enableButton);

  let client = null;
  let robotName = '';
  let visible = false;
  let pendingGatt = null;     // { service, name, queue } when connected while hidden
  let widgets = [];           // { tab, key, kind, widget }
  let sections = new Map();   // group -> { el, grid }
  let builtFor = null;        // schema hash the widgets were built from
  let currentTab = ALL_TAB;
  let fake = null;
  let detachNotify = null;
  let saveAction = null;      // ActionModel for SAVE
  let clearAction = null;     // ActionModel for CLEAR_SAVED
  let armed = null;           // 'save' / 'clear' / 'config' waiting for a second click
  let armedAt = 0;
  let arranging = false;

  // ---- connection ----

  async function attachGatt(service, name, queue) {
    pendingGatt = { service, name, queue };
    if (visible) await startGatt();
  }

  async function startGatt() {
    try {
      await startGattInner();
    } catch (e) {
      console.error('Dashboard:', e);
      showMessage(`Dashboard couldn't start: ${e.message}`);
      setBadge('Problem', 'bad');
    }
  }

  async function startGattInner() {
    const { service, name, queue } = pendingGatt;
    let out, inp;
    try {
      out = await service.getCharacteristic(UUID.DASH_OUT);
      inp = await service.getCharacteristic(UUID.DASH_IN);
    } catch {
      showMessage(`${name} doesn't have a dashboard (its PestoLink library is older). Driving works as usual.`);
      setBadge('No dashboard', 'muted');
      return;
    }
    const c = newClient(name, (bytes, { withResponse, lane }) => {
      const run = () => (withResponse ? inp.writeValueWithResponse(bytes) : inp.writeValueWithoutResponse(bytes));
      return lane === 'control' ? queue.control(run) : queue.command(run);
    });
    const onValue = (ev) => {
      const v = ev.target.value;
      c.handle(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice());
    };
    out.addEventListener('characteristicvaluechanged', onValue);
    detachNotify = () => out.removeEventListener('characteristicvaluechanged', onValue);
    await out.startNotifications();
    c.start();
  }

  // Loaded only in ?fakerobot=1 mode, so it isn't in every visitor's download.
  async function startFake() {
    const { FakeRobot } = await import('./fakeRobot.js');
    fake = new FakeRobot({ name: 'FakeRobot' });
    const queue = new BleWriteQueue();
    const c = newClient('FakeRobot', (bytes, { withResponse, lane }) => {
      const run = () => fake.write(bytes, { withResponse });
      return lane === 'control' ? queue.control(run) : queue.command(run);
    });
    fake.onNotify = (b) => c.handle(b);
    fake.connect();
    fake.start();
    c.start();
    fakeButton.textContent = 'Disconnect fake robot';
  }

  function newClient(name, write) {
    client?.stop();
    robotName = name;
    client = new DashClient({ write });
    client.onChange(onClientChange);
    const c = client;
    saveAction = new ActionModel(c, (cb) => c.saveToRobot(cb), SAVE_FAIL_TEXT);
    clearAction = new ActionModel(c, (cb) => c.clearSaved(cb), SAVE_FAIL_TEXT);
    armed = null;
    builtFor = null;
    return client;
  }

  function detach() {
    pendingGatt = null;
    detachNotify?.();
    detachNotify = null;
    if (fake) {
      fake.stop();
      fake.disconnect();
      fake = null;
      if (fakeButton) fakeButton.textContent = 'Connect fake robot';
    }
    client?.stop();
  }

  fakeButton?.addEventListener('pointerdown', () => (fake ? detach() : startFake()));

  function setVisible(on) {
    visible = on;
    if (!on) client?.setEnabled(false, 'Dashboard turned off.');
    if (on && pendingGatt && !client) startGatt();
    if (on && pendingGatt && client && client.state === DashState.STALE) startGatt();
  }

  fakeButton?.addEventListener('pointerdown', () => (fake ? detach() : startFake()));

  // ---- enable / disable: ONE button; its text and colour are the state ----

  enableButton.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();          // keep focus where it was
    if (!client) return;
    if (client.enableWanted) client.setEnabled(false, '');
    else client.setEnabled(true);
    updateEnable();
  });

  // Spacebar always disables, wherever focus is (capture phase, before anything else).
  // It never enables. The key is still sent to the robot as usual for driving code.
  document.addEventListener('keydown', (ev) => {
    if (ev.code !== 'Space' || !client) return;
    client.setEnabled(false, 'Spacebar.');
    const t = ev.target;
    const typing = t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (!typing) ev.preventDefault();   // no page scroll, no "click" on a focused button
    updateEnable();
  }, true);

  // Leaving the window disables (another app took focus, or the tab was hidden).
  window.addEventListener('blur', () => {
    client?.setEnabled(false, 'The window lost focus.');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) client?.setEnabled(false, 'The tab was hidden.');
  });

  const ENABLE_TEXT = {
    [EnableState.DISABLED]: 'DISABLED',
    [EnableState.ENABLING]: 'ENABLING…',
    [EnableState.ENABLED]: 'ENABLED',
    [EnableState.DISABLING]: 'DISABLING…',
  };

  function updateEnable() {
    if (!client) {
      enableButton.dataset.state = 'unavailable';
      enableText.textContent = 'DISABLED';
      enableSub.textContent = 'connect a robot with a dashboard';
      enableButton.disabled = true;
      return;
    }
    const s = client.enableState;
    const unavailable = s === EnableState.DISABLED && !client.canEnable;
    enableButton.dataset.state = unavailable ? 'unavailable' : s;
    enableText.textContent = ENABLE_TEXT[s];
    enableButton.disabled = unavailable;
    if (s === EnableState.ENABLED) enableSub.textContent = 'click or space to disable';
    else if (s === EnableState.ENABLING) enableSub.textContent = 'waiting for the robot';
    else if (s === EnableState.DISABLING) enableSub.textContent = 'waiting for the robot';
    else if (unavailable) enableSub.textContent = 'needs a live dashboard';
    else if (client.disableReason) enableSub.textContent = `${client.disableReason.replace(/\.$/, '')} · click to enable`;
    else enableSub.textContent = 'click to enable · space disables';
    const n = client.unsentCount;
    unsent.textContent = n ? `${n} unsent change${n === 1 ? '' : 's'}` : '';
  }

  // ---- save / clear saved values (PRD §8) ----

  const ARM_MS = 4000;   // a second click must come within this

  saveButton.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    if (!client?.canSave || saveAction.busy) return;
    // Only confirmed values are saved: warn first if some changes were never sent.
    if (client.unsentCount > 0 && armed !== 'save') {
      armed = 'save';
      armedAt = performance.now();
      return;
    }
    armed = null;
    saveAction.run();
  });

  clearButton.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    if (!client?.canSave || clearAction.busy) return;
    if (armed !== 'clear') {
      armed = 'clear';
      armedAt = performance.now();
      return;
    }
    armed = null;
    clearAction.run();
  });

  // Config.h download (PRD §9): built from the values the robot confirmed.
  let configNote = '';
  let configNoteAt = 0;
  configButton.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    if (!client || client.state !== DashState.READY) return;
    if (client.unsentCount > 0 && armed !== 'config') {
      armed = 'config';
      armedAt = performance.now();
      return;
    }
    armed = null;
    const { text, exported, skipped } = buildConfigH({
      robotName,
      entries: client.entries,
      valueOf: (id) => client.controls.get(id)?.confirmed,
    });
    const url = URL.createObjectURL(new Blob([text], { type: 'text/x-c' }));
    const a = el('a');
    a.href = url;
    a.download = 'Config.h';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    configNote = `Downloaded Config.h with ${exported} value${exported === 1 ? '' : 's'}` +
      (skipped.length ? `; ${skipped.length} not exported (listed at the end of the file).` : '.');
    configNoteAt = performance.now();
  });

  function formatSavedTime(unixSeconds) {
    return new Date(unixSeconds * 1000).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  }

  function updateValues(live) {
    if (!client || !saveAction) return;
    saveAction.tick();
    clearAction.tick();
    if (armed && performance.now() - armedAt > ARM_MS) armed = null;
    const ready = client.state === DashState.READY;
    valuesRow.style.display = ready || client.state === DashState.STALE ? '' : 'none';

    const saved = client.valuesSource === ValuesSource.SAVED;
    let badge;
    if (saved) {
      badge = `Saved values · ${formatSavedTime(client.savedTime)}`;
    } else {
      // After "Clear saved" (or before any save) the robot says "code values", but values
      // changed since boot are still running until it restarts. Say so.
      const n = client.changedFromCodeCount;
      badge = n ? `Code values · ${n} changed, not saved` : 'Code values';
    }
    sourceBadge.textContent = badge;
    sourceBadge.dataset.kind = saved ? 'saved' : 'code';

    const can = live && client.canSave;
    saveButton.disabled = !can || saveAction.busy || clearAction.busy;
    clearButton.disabled = !can || saveAction.busy || clearAction.busy || !saved;
    saveButton.textContent = saveAction.busy ? 'Saving…' : saveAction.state === ButtonState.DONE ? 'Saved ✓'
      : armed === 'save' ? 'Save anyway?' : 'Save to robot';
    clearButton.textContent = clearAction.busy ? 'Clearing…' : clearAction.state === ButtonState.DONE ? 'Cleared ✓'
      : armed === 'clear' ? 'Really clear?' : 'Clear saved';
    configButton.disabled = !ready;
    configButton.textContent = armed === 'config' ? 'Download anyway?' : 'Config.h ⬇';
    configButton.dataset.armed = armed === 'config' ? '1' : '';
    configButton.title = 'Download a Config.h with the values the robot confirmed (✓), to replace the one in your code.';
    saveButton.dataset.armed = armed === 'save' ? '1' : '';
    clearButton.dataset.armed = armed === 'clear' ? '1' : '';
    clearButton.title = 'Erase the saved values. What runs now stays until the robot restarts; then it uses the code values.';
    saveButton.title = 'Store the values the robot has now (✓) so they come back after a restart. A new upload goes back to the code values.';

    let note = '';
    let bad = false;
    if (ready && !client.saveSupported) note = "This robot's PestoLink library can't save values.";
    else if (armed === 'save') note = `${client.unsentCount} unsent change${client.unsentCount === 1 ? '' : 's'} won't be saved. Click again to save the robot's values anyway.`;
    else if (armed === 'config') note = `${client.unsentCount} unsent change${client.unsentCount === 1 ? '' : 's'} won't be in the file. Click again to download the robot's values anyway.`;
    else if (armed === 'clear') note = 'Click again to erase the saved values. The robot keeps running its current values until it restarts.';
    else if (saveAction.message) { note = `Save failed: ${saveAction.message}`; bad = true; }
    else if (clearAction.message) { note = `Clear failed: ${clearAction.message}`; bad = true; }
    else if (clearAction.state === ButtonState.DONE) note = 'Saved values erased. The robot uses its code values after it restarts.';
    else if (configNote && performance.now() - configNoteAt < 6000) note = configNote;
    valuesNote.textContent = note;
    valuesNote.dataset.bad = bad ? '1' : '';
  }

  // ---- state → UI ----

  function setBadge(text, kind) {
    stateBadge.textContent = text;
    stateBadge.dataset.kind = kind;
  }

  function showMessage(text) {
    message.textContent = text;
    message.style.display = text ? '' : 'none';
  }

  function onClientChange(c) {
    showMessage(c.message);
    if (c.state === DashState.READY && builtFor !== c.hello.schemaHash) build(c);
    panel.classList.toggle('stale', c.state === DashState.STALE);
    updateEnable();
  }

  // ---- building the sections and cards ----

  let layoutPrefs = null;   // per-robot card layout { order: {group: [keys]}, size: {key: {w, h}} }

  function savedLayout() {
    return cleanSaved(layoutPrefs?.all());
  }

  // Builds one section per group (registration order; "Other" last) and a card per entry.
  // Entries sharing a graph name become one graph card.
  function build(c) {
    for (const w of widgets) w.widget.destroy?.();
    widgets = [];
    sections = new Map();
    body.textContent = '';
    tabs.textContent = '';
    builtFor = c.hello.schemaHash;
    layoutPrefs = prefsFor(robotName, 'layout');

    const groups = [];
    const graphs = new Map(); // tab + title -> { tab, title, members }
    c.entries.forEach((entry, id) => {
      const tab = entry.group || OTHER_TAB;
      if (!groups.includes(tab)) groups.push(tab);
      if (entry.kind === Kind.GRAPH) {
        // No graph name = the entry's own name, so other entries can join it with
        // .graph("<that name>") (e.g. Ramp joins Sine).
        const title = entry.graph || entry.name;
        const gk = `${tab}\u0000${title}`;
        if (!graphs.has(gk)) {
          graphs.set(gk, { tab, title, members: [] });
          widgets.push({ tab, graphKey: gk, kind: Kind.GRAPH, key: cardKey(Kind.GRAPH, title) });
        }
        graphs.get(gk).members.push({ id, entry });
        return;
      }
      let widget;
      if (entry.kind === Kind.READOUT) widget = createReadout(id, entry);
      else if (entry.kind === Kind.INDICATOR) widget = createIndicator(id, entry);
      else if (entry.kind === Kind.BUTTON) widget = createButton(id, entry, c.controls.get(id));
      else if (entry.kind === Kind.CHOICE) widget = createChoice(id, entry, c.controls.get(id));
      else if (entry.kind === Kind.TOGGLE) widget = createToggle(id, entry, c.controls.get(id));
      else widget = createTuneNumber(id, entry, c.controls.get(id));
      widgets.push({ tab, widget, kind: entry.kind, key: cardKey(entry.kind, entry.name) });
    });
    for (const w of widgets) {
      if (w.graphKey) {
        const g = graphs.get(w.graphKey);
        w.widget = createGraph(g.title, g.members, prefsFor(robotName, `graph:${g.title}`));
      }
      w.widget.el.dataset.key = w.key;
      addHandles(w);
    }
    if (groups.includes(OTHER_TAB)) groups.push(groups.splice(groups.indexOf(OTHER_TAB), 1)[0]);

    for (const g of groups) {
      const sec = el('section', 'dash-section');
      sec.dataset.group = g;
      const grid = el('div', 'dash-grid');
      sec.append(el('div', 'dash-section-title', g), grid);
      body.append(sec);
      sections.set(g, { el: sec, grid });
    }
    placeCards();

    const prefs = prefsFor(robotName, 'panel');
    const tabNames = groups.length > 1 ? [ALL_TAB, ...groups] : groups;
    currentTab = tabNames.includes(prefs.get('tab')) ? prefs.get('tab') : tabNames[0];
    for (const name of tabNames) {
      const t = el('button', 'dash-tab', name);
      t.tabIndex = -1;
      t.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        currentTab = name;
        prefs.set('tab', name);
        showTab();
      });
      tabs.append(t);
    }
    showTab();
  }

  // Puts every card in its section, in the saved order and size.
  function placeCards() {
    const saved = savedLayout();
    for (const [g, s] of sections) {
      const mine = widgets.filter((w) => w.tab === g);
      const order = orderSection(g, mine.map((w) => w.key), saved);
      for (const key of order) {
        const w = mine.find((x) => x.key === key);
        applySize(w, sizeOf(w.kind, w.key, saved));
        s.grid.append(w.widget.el);
      }
    }
  }

  function applySize(w, { w: cols, h: rows }) {
    w.size = { w: cols, h: rows };
    w.widget.el.style.gridColumn = `span ${Math.min(cols, COLUMNS)}`;
    w.widget.el.style.gridRow = `span ${rows}`;
    w.widget.el.dataset.rows = String(rows);
  }

  function showTab() {
    for (const t of tabs.children) t.classList.toggle('active', t.textContent === currentTab);
    for (const [g, s] of sections) s.el.style.display = currentTab === ALL_TAB || currentTab === g ? '' : 'none';
    // Section titles only help when more than one section is showing.
    body.classList.toggle('single', currentTab !== ALL_TAB || sections.size < 2);
    tabs.style.display = tabs.children.length > 1 ? '' : 'none';
  }

  // ---- arrange mode: drag to move, handles to resize (PRD W7) ----

  function addHandles(w) {
    const rule = sizeRule(w.kind);
    const handle = el('div', `dash-resize ${rule.resize === 'both' ? 'both' : 'width'}`);
    handle.title = rule.resize === 'both' ? 'Drag to change width and height' : 'Drag to change width';
    w.widget.el.append(handle);
    handle.addEventListener('pointerdown', (ev) => startResize(ev, w, handle));
    w.widget.el.addEventListener('pointerdown', (ev) => {
      if (!arranging || ev.target === handle) return;
      startMove(ev, w);
    });
  }

  function saveLayout() {
    const out = savedLayout();
    for (const [g, s] of sections) out.order[g] = [...s.grid.children].map((e) => e.dataset.key);
    for (const w of widgets) {
      const r = sizeRule(w.kind);
      if (w.size.w !== r.w || w.size.h !== r.h) out.size[w.key] = w.size;
      else delete out.size[w.key];
    }
    layoutPrefs.replace(out);
  }

  function startMove(ev, w) {
    ev.preventDefault();
    const card = w.widget.el;
    const grid = card.parentElement;
    card.setPointerCapture(ev.pointerId);
    card.classList.add('dragging');
    const move = (e) => {
      const under = document.elementsFromPoint(e.clientX, e.clientY)
        .find((x) => x !== card && x.classList?.contains('dash-card') && x.parentElement === grid);
      if (!under) return;
      const r = under.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      const ref = after ? under.nextSibling : under;
      if (ref !== card && ref !== card.nextSibling) grid.insertBefore(card, ref);
    };
    const up = () => {
      card.classList.remove('dragging');
      card.removeEventListener('pointermove', move);
      card.removeEventListener('pointerup', up);
      card.removeEventListener('pointercancel', up);
      saveLayout();
    };
    card.addEventListener('pointermove', move);
    card.addEventListener('pointerup', up);
    card.addEventListener('pointercancel', up);
  }

  function startResize(ev, w, handle) {
    if (!arranging) return;
    ev.preventDefault();
    ev.stopPropagation();
    const card = w.widget.el;
    const grid = card.parentElement;
    const start = card.getBoundingClientRect();
    const x0 = ev.clientX, y0 = ev.clientY;
    const colPx = (grid.clientWidth - GAP_PX * (COLUMNS - 1)) / COLUMNS;
    const rule = sizeRule(w.kind);
    handle.setPointerCapture(ev.pointerId);
    card.classList.add('resizing');
    const move = (e) => {
      const cols = cellsFor(start.width + e.clientX - x0, colPx, GAP_PX);
      const rows = rule.resize === 'both' ? cellsFor(start.height + e.clientY - y0, ROW_PX, GAP_PX) : 1;
      const next = clampSize(w.kind, cols, rows);
      if (next.w !== w.size.w || next.h !== w.size.h) applySize(w, next);
    };
    const up = () => {
      card.classList.remove('resizing');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      saveLayout();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  }

  arrangeButton.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    arranging = !arranging;
    panel.classList.toggle('arranging', arranging);
    arrangeButton.textContent = arranging ? '✓ Done' : '✎ Arrange';
    arrangeButton.classList.toggle('on', arranging);
  });

  resetLayout.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    layoutPrefs?.replace({});
    placeCards();
  });

  // ---- render loop ----

  let lastHealth = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (!visible) return;
    if (!client) {
      updateEnable();
      return;
    }
    client.tick();
    const live = client.isLive;

    if (now - lastHealth > 250) {
      lastHealth = now;
      updateHeader(live);
    }
    panel.classList.toggle('not-live', !live);
    updateEnable();
    updateValues(live);
    for (const w of widgets) if (currentTab === ALL_TAB || w.tab === currentTab) w.widget.update(client, live);
  }
  requestAnimationFrame(frame);

  function updateHeader(live) {
    const s = client.state;
    if (s === DashState.READY) setBadge(live ? 'Live' : 'No data', live ? 'ok' : 'warn');
    else if (s === DashState.LOADING) setBadge('Loading…', 'warn');
    else if (s === DashState.STALE) setBadge('Stale', 'muted');
    else setBadge('Problem', 'bad');
    const l = client.link;
    const parts = [`${l.msgsPerSec} msg/s`, `${l.gaps} lost`];
    if (l.dropped) parts.push(`${l.dropped} dropped`);
    if (l.updateRate !== null) parts.push(`loop ${l.updateRate}/s`);
    if (l.rttMs !== null) parts.push(`${Math.round(l.rttMs)} ms`);
    health.textContent = parts.join(' · ');
    health.title = `Dashboard messages per second · messages lost on the way${l.payload ? ` · ${l.payload}-byte packets` : ''}` +
      ' · how often the robot runs Dash.update() · round trip time';
    if (s === DashState.READY && !live && Number.isFinite(l.lastAt)) {
      showMessage(`No data from the robot for ${((performance.now() - l.lastAt) / 1000).toFixed(0)} s.`);
    } else if (s === DashState.READY) {
      showMessage('');
    }
  }

  showMessage('');
  updateEnable();
  return {
    attachGatt, detach, setVisible,
    get fakeMode() { return fakeMode; },
    connEl,   // health line + Enable button, for PestoLink's connect panel
  };
}
