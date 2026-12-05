// The dashboard: the panel above the driving controls (PRD §6.1, 3.4 layout).
//
//   ┌ dashboard panel ─────────────────────────────────────────────────────────┐
//   │ (message, when there is one)                                             │
//   │ cards placed freely on a 24-column snapping grid (✎ Arrange)             │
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
  COLUMNS, sizeRule, cardKey, clampSize, clampPos, placeCard, layoutView, layoutHeight, columnPx, rectPx, cellsFromPx,
  cleanSaved,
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
  const body = el('div', 'dash-body');          // scrolls; holds the card canvas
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
    el('span', '', 'Drag a card anywhere · '),
    el('b', '', 'corner'), el('span', '', ' = width + height · '),
    el('b', '', 'side bar'), el('span', '', ' = width only'),
    resetLayout,
  );
  // Footer, right: [All | groups]  [✎ Arrange]
  const tabs = el('div', 'dash-tabs');
  const arrangeButton = el('button', 'dash-small-button dash-arrange', '✎ Arrange');
  let fakeButton = null;
  if (fakeMode) fakeButton = el('button', 'dash-small-button dash-fake', 'Connect fake robot');
  const helpButton = el('button', 'dash-small-button dash-help-button', '?');
  helpButton.title = 'How the dashboard works';
  arrangeButton.title = 'Move and resize the cards. Saved in this browser, per robot and per group.';
  tabs.title = 'Show every group, or just one. Groups come from .group("…") in the robot code.';
  foot.append(valuesRow, arrangeHelp, ...(fakeButton ? [fakeButton] : []), tabs, arrangeButton, helpButton);
  for (const b of [saveButton, clearButton, configButton, resetLayout, arrangeButton, fakeButton, helpButton]) if (b) b.tabIndex = -1;

  // Shown while there is nothing to display yet.
  const empty = el('div', 'dash-empty');
  empty.innerHTML = `
    <b>No robot dashboard yet</b>
    <span>Connect (🔗 below) to a robot whose code uses <code>Dash</code> from PestoLink-Receive.
    Its values, graphs and tuning controls appear here.</span>
    <span>New to it? Start with the <code>Dashboard_Basic</code> example (File → Examples → PestoLink-Receive).</span>`;
  body.append(empty);

  // "?" help: a short guide over the dashboard.
  const help = el('div', 'dash-help');
  help.innerHTML = `
    <div class="dash-help-head"><b>Dashboard help</b><button class="dash-small-button dash-help-close" tabindex="-1">✕</button></div>
    <div class="dash-help-cols">
      <section><h4>Enable / Disable</h4>
        <p>The big button under the robot's status. The robot only reports <i>enabled</i> while this page is
        connected, open and in front. <b>Spacebar</b>, switching windows or losing Bluetooth disables within
        half a second. Every connection starts disabled.</p>
        <p>The line above it: Live / No data, messages per second, messages lost, how often the robot runs
        <code>Dash.update()</code>, and the round trip time.</p></section>
      <section><h4>Changing values</h4>
        <p>Type a value, then press <b>✓</b> or Enter. Nothing is sent before that.</p>
        <p><span class="ok">✓</span> the robot uses it ·
        <span class="warn">orange</span> the robot adjusted it to its range ·
        <span class="bad">✕</span> refused (some values only change while disabled) ·
        <span class="bad">⚠</span> no reply, press ✓ to retry.</p>
        <p><span class="dot">●</span> ↺ = differs from the value in the code; ↺ puts it back.</p></section>
      <section><h4>Keeping values</h4>
        <p><b>Save to robot</b>: the values come back after a restart (badge: <i>Saved</i>).
        <b>Clear saved</b>: back to the code values. Uploading new code also goes back to the code values.</p>
        <p><b>Config.h ⬇</b>: a Config.h with the confirmed values, to put in your code.</p></section>
      <section><h4>Layout</h4>
        <p><b>All / groups</b> (bottom right): every group together, or one. Groups are set in the robot code.</p>
        <p><b>✎ Arrange</b>: drag cards anywhere; drag the corner (or side bar) to resize. Each view keeps its own
        layout. The dividers between the dashboard, controls and terminal can be dragged too.</p></section>
    </div>`;
  const setHelp = (on) => {
    help.classList.toggle('on', on);
    helpButton.classList.toggle('on', on);
  };
  helpButton.addEventListener('pointerdown', (ev) => { ev.preventDefault(); setHelp(!help.classList.contains('on')); });
  help.querySelector('.dash-help-close').addEventListener('pointerdown', (ev) => { ev.preventDefault(); setHelp(false); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') setHelp(false); });

  panel.append(message, body, foot, help);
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

  // ---- building the cards ----

  let layoutPrefs = null;   // per-robot layouts: { version: 2, views: { [view]: { key: {x,y,w,h} } } }
  let layout = {};          // the current view's layout
  const canvas = el('div', 'dash-canvas');   // cards are placed absolutely on this
  const ghost = el('div', 'dash-ghost');     // where a dragged card will land
  canvas.append(ghost);
  body.append(canvas);

  function savedLayouts() {
    return cleanSaved(layoutPrefs?.all());
  }

  // One card per entry (entries sharing a graph name become one graph card). Groups come
  // from the robot code's .group("…"); "Other" (no group) is listed last.
  function build(c) {
    for (const w of widgets) { w.widget.destroy?.(); w.widget.el.remove(); }
    widgets = [];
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
      canvas.append(w.widget.el);
    }
    if (groups.includes(OTHER_TAB)) groups.push(groups.splice(groups.indexOf(OTHER_TAB), 1)[0]);

    const prefs = prefsFor(robotName, 'panel');
    const tabNames = groups.length > 1 ? [ALL_TAB, ...groups] : groups;
    currentTab = tabNames.includes(prefs.get('tab')) ? prefs.get('tab') : tabNames[0];
    for (const name of tabNames) {
      const t = el('button', 'dash-tab', name);
      t.tabIndex = -1;
      t.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        if (currentTab === name) return;
        currentTab = name;
        prefs.set('tab', name);
        showTab(true);
      });
      tabs.append(t);
    }
    showTab(false);
  }

  function inView(w) {
    return currentTab === ALL_TAB || w.tab === currentTab;
  }

  // Each view ("All", or one group) has its own free layout, so a group shown on its own
  // has no holes where the other groups' cards would be.
  function showTab(animate) {
    for (const t of tabs.children) t.classList.toggle('active', t.textContent === currentTab);
    tabs.style.display = tabs.children.length > 1 ? '' : 'none';
    const visibleCards = widgets.filter(inView);
    layout = layoutView(visibleCards.map((w) => ({ key: w.key, kind: w.kind })), savedLayouts().views[currentTab]);
    canvas.classList.add('no-anim');   // jump straight to the new view's spots...
    for (const w of widgets) {
      const show = inView(w);
      w.widget.el.style.display = show ? '' : 'none';
      if (show && animate) {
        w.widget.el.classList.remove('appear');
        void w.widget.el.offsetWidth;   // restart the fade-in
        w.widget.el.classList.add('appear');
      }
    }
    draw();
    void canvas.offsetWidth;
    canvas.classList.remove('no-anim'); // ...then animate moves from here on
  }

  // Puts every visible card at its layout spot (CSS transitions animate the change).
  function draw(except = null) {
    const col = columnPx(canvas.clientWidth);
    if (!(col > 0)) return;
    for (const w of widgets) {
      if (!inView(w) || w.key === except) continue;
      const r = layout[w.key];
      if (!r) continue;
      setRect(w.widget.el, rectPx(r, col));
      w.widget.el.dataset.rows = String(r.h);
    }
    canvas.style.height = `${rectPx({ x: 0, y: 0, w: 1, h: Math.max(1, layoutHeight(layout)) }, col).height}px`;
  }

  function setRect(e, { left, top, width, height }) {
    e.style.left = `${left}px`;
    e.style.top = `${top}px`;
    e.style.width = `${width}px`;
    e.style.height = `${height}px`;
  }

  new ResizeObserver(() => {
    canvas.classList.add('no-anim');
    draw();
    void canvas.offsetWidth;
    canvas.classList.remove('no-anim');
  }).observe(canvas);

  // ---- arrange mode: free placement on a snapping grid (PRD W7) ----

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
    const all = savedLayouts();
    all.views[currentTab] = layout;
    layoutPrefs.replace(all);
  }

  // Shared by move and resize: the card follows the pointer freely; a ghost shows the
  // snapped spot it will land on, and the cards it would push move out of the way.
  function track(ev, w, captureEl, rectFromPointer) {
    ev.preventDefault();
    ev.stopPropagation();
    const card = w.widget.el;
    const start = layout;
    const col = columnPx(canvas.clientWidth);
    captureEl.setPointerCapture(ev.pointerId);
    card.classList.add('dragging');
    let target = start[w.key];
    const showGhost = (r) => {
      setRect(ghost, rectPx(r, col));
      ghost.classList.add('on');
    };
    showGhost(target);
    let last = ev;
    let scrollTimer = null;
    // Near the top/bottom edge of the dashboard, scroll it so cards can go anywhere.
    const autoScroll = () => {
      const br = body.getBoundingClientRect();
      const edge = 40;
      const dy = last.clientY < br.top + edge ? -12 : last.clientY > br.bottom - edge ? 12 : 0;
      if (dy && body.scrollTop + dy >= 0) {
        // Let the canvas grow while dragging down so there is room to drop below the last card.
        if (dy > 0) canvas.style.height = `${canvas.offsetHeight + dy}px`;
        body.scrollTop += dy;
        update(last);
      }
      scrollTimer = dy ? setTimeout(autoScroll, 16) : null;
    };
    const move = (e) => {
      last = e;
      update(e);
      if (!scrollTimer) autoScroll();
    };
    const update = (e) => {
      const { px, cells } = rectFromPointer(e, col);
      setRect(card, px);
      const next = { ...clampPos(cells.x, cells.y, cells.w), w: cells.w, h: cells.h };
      if (next.x === target.x && next.y === target.y && next.w === target.w && next.h === target.h) return;
      target = next;
      layout = placeCard(start, w.key, target);
      showGhost(target);
      draw(w.key);
    };
    const up = () => {
      clearTimeout(scrollTimer);
      scrollTimer = null;
      captureEl.removeEventListener('pointermove', move);
      captureEl.removeEventListener('pointerup', up);
      captureEl.removeEventListener('pointercancel', up);
      card.classList.remove('dragging');
      ghost.classList.remove('on');
      layout = placeCard(start, w.key, target);
      draw();               // the card glides into its snapped spot
      saveLayout();
    };
    captureEl.addEventListener('pointermove', move);
    captureEl.addEventListener('pointerup', up);
    captureEl.addEventListener('pointercancel', up);
  }

  function startMove(ev, w) {
    const card = w.widget.el;
    const r0 = card.getBoundingClientRect();
    const dx = ev.clientX - r0.left, dy = ev.clientY - r0.top;
    const { w: cw, h: ch } = layout[w.key];
    track(ev, w, card, (e, col) => {
      const cr = canvas.getBoundingClientRect();
      const px = { left: e.clientX - cr.left - dx, top: e.clientY - cr.top - dy, width: r0.width, height: r0.height };
      const c = cellsFromPx(px, col);
      return { px, cells: { x: c.x, y: c.y, w: cw, h: ch } };
    });
  }

  function startResize(ev, w, handle) {
    if (!arranging) return;
    const card = w.widget.el;
    const c0 = canvas.getBoundingClientRect();
    const r0 = card.getBoundingClientRect();
    const left = r0.left - c0.left, top = r0.top - c0.top;   // in canvas coordinates
    const { x, y } = layout[w.key];
    const rule = sizeRule(w.kind);
    track(ev, w, handle, (e, col) => {
      const cr = canvas.getBoundingClientRect();
      const width = Math.max(20, e.clientX - cr.left - left + (r0.right - ev.clientX));
      const height = rule.resize === 'both' ? Math.max(20, e.clientY - cr.top - top + (r0.bottom - ev.clientY)) : r0.height;
      const px = { left, top, width, height };
      const c = cellsFromPx(px, col);
      const size = clampSize(w.kind, c.w, c.h);
      // Keep the card inside the grid on the right.
      size.w = Math.min(size.w, COLUMNS - x);
      return { px, cells: { x, y, ...size } };
    });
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
    const all = savedLayouts();
    delete all.views[currentTab];
    layoutPrefs?.replace(all);
    showTab(false);
  });

  // ---- render loop ----

  let lastHealth = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (!visible) return;
    empty.style.display = widgets.length ? 'none' : '';
    canvas.style.display = widgets.length ? '' : 'none';
    arrangeButton.style.display = widgets.length ? '' : 'none';
    if (!widgets.length) valuesRow.style.display = 'none';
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
    for (const w of widgets) if (inView(w)) w.widget.update(client, live);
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
