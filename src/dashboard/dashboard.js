// The dashboard panel: header with link health, tabs by group, and a grid of widgets.
//
// index.js calls:
//   dashboard.attachGatt(service, robotName, writeQueue)  after connecting (Web Bluetooth)
//   dashboard.detach()                                     on disconnect
//   dashboard.setVisible(bool)                             from the Settings toggle
// With ?fakerobot=1 in the URL, a "Connect fake robot" button appears instead (PRD W12).
//
// Enable/Disable (PRD §7): the ENABLE button, spacebar (always disables, never enables),
// and losing window focus or hiding the tab (disables). The banner shows what the ROBOT
// reports in its STATUS, not just what the button was set to.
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

const OTHER_TAB = 'Other';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// Small per-robot preferences in localStorage (selected tab, graph windows).
function prefsFor(robotName, scope) {
  const key = `dash:${robotName}:${scope}`;
  let data = {};
  try { data = JSON.parse(localStorage.getItem(key) ?? '{}'); } catch { data = {}; }
  return {
    get: (k) => data[k],
    set: (k, v) => { data[k] = v; localStorage.setItem(key, JSON.stringify(data)); },
  };
}

export function createDashboard(host) {
  const fakeMode = new URLSearchParams(location.search).has('fakerobot');

  // ---- static skeleton ----
  const panel = el('section', 'dash-panel');
  panel.id = 'dashboard-panel';
  const header = el('div', 'dash-header');
  const stateBadge = el('span', 'dash-state', 'Not connected');
  const robotLabel = el('span', 'dash-robot', '');
  const health = el('span', 'dash-health', '');
  header.append(stateBadge, robotLabel, health);
  let fakeButton = null;
  if (fakeMode) {
    fakeButton = el('button', 'dash-small-button', 'Connect fake robot');
    header.append(fakeButton);
  }
  // Enable row: ● DISABLED  [ ENABLE ]  space = disable   (reason for the last auto-disable)
  const enableRow = el('div', 'dash-enable-row');
  const enableBanner = el('span', 'dash-enable-banner', '● DISABLED');
  const enableButton = el('button', 'dash-enable-button', 'ENABLE');
  enableButton.tabIndex = -1;   // never keyboard-focused, so space/enter can't "press" it
  const enableHint = el('span', 'dash-enable-hint', 'space = disable');
  const enableReason = el('span', 'dash-enable-reason', '');
  const unsent = el('span', 'dash-unsent', '');   // "N unsent changes" (PRD §6.2)
  enableRow.append(enableBanner, enableButton, enableHint, enableReason, unsent);
  // Values row: Values: [Code values]  [Save to robot] [Clear saved]  (PRD §6.1, W10)
  const valuesRow = el('div', 'dash-values-row');
  const sourceBadge = el('span', 'dash-source', '');
  const saveButton = el('button', 'dash-small-button dash-save', 'Save to robot');
  const clearButton = el('button', 'dash-small-button dash-clear', 'Clear saved');
  const configButton = el('button', 'dash-small-button dash-config', 'Config.h ⬇');
  saveButton.tabIndex = clearButton.tabIndex = configButton.tabIndex = -1;
  const valuesNote = el('span', 'dash-values-note', '');
  valuesRow.append(el('span', 'dash-values-label', 'Values:'), sourceBadge, saveButton, clearButton, configButton, valuesNote);
  const message = el('div', 'dash-message', '');
  const tabs = el('div', 'dash-tabs');
  const grid = el('div', 'dash-grid');
  panel.append(header, enableRow, valuesRow, message, tabs, grid);
  host.append(panel);

  let client = null;
  let robotName = '';
  let visible = false;
  let pendingGatt = null;     // { service, name, queue } when connected while hidden
  let widgets = [];           // { tab, widget }
  let builtFor = null;        // schema hash the widgets were built from
  let currentTab = null;
  let fake = null;
  let detachNotify = null;
  let saveAction = null;      // ActionModel for SAVE
  let clearAction = null;     // ActionModel for CLEAR_SAVED
  let armed = null;           // 'save' / 'clear' waiting for a second click
  let armedAt = 0;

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
    robotLabel.textContent = name;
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

  // ---- enable / disable ----

  enableButton.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();          // keep focus where it was
    if (!client) return;
    if (client.enableWanted) client.setEnabled(false, '');
    else if (!client.setEnabled(true)) enableReason.textContent = 'Connect to a robot with a live dashboard first.';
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
    [EnableState.DISABLED]: '● DISABLED',
    [EnableState.ENABLING]: '● ENABLING…',
    [EnableState.ENABLED]: '● ENABLED',
    [EnableState.DISABLING]: '● DISABLING…',
  };

  function updateEnable() {
    if (!client) return;
    const s = client.enableState;
    enableBanner.textContent = ENABLE_TEXT[s];
    enableRow.dataset.state = s;
    enableButton.textContent = client.enableWanted ? 'DISABLE' : 'ENABLE';
    enableButton.disabled = !client.enableWanted && !client.canEnable;
    enableReason.textContent = client.enableWanted ? '' : client.disableReason;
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

  // Builds tabs and widgets from the schema. Tabs appear in the order their first entry
  // was registered; entries without a group go to "Other", which is always last.
  function build(c) {
    for (const w of widgets) w.widget.destroy?.();
    widgets = [];
    grid.textContent = '';
    tabs.textContent = '';
    builtFor = c.hello.schemaHash;

    const tabNames = [];
    const graphs = new Map(); // graph key -> { tab, title, members }
    c.entries.forEach((entry, id) => {
      const tab = entry.group || OTHER_TAB;
      if (!tabNames.includes(tab)) tabNames.push(tab);
      if (entry.kind === Kind.GRAPH) {
        // No graph name = the entry's own name, so other entries can join it with
        // .graph("<that name>") (e.g. Ramp joins Sine).
        const title = entry.graph || entry.name;
        const key = `${tab}\u0000${title}`;
        if (!graphs.has(key)) {
          graphs.set(key, { tab, title, members: [] });
          widgets.push({ tab, graphKey: key });   // placeholder keeps registration order
        }
        graphs.get(key).members.push({ id, entry });
        return;
      }
      let widget;
      if (entry.kind === Kind.READOUT) widget = createReadout(id, entry);
      else if (entry.kind === Kind.INDICATOR) widget = createIndicator(id, entry);
      else if (entry.kind === Kind.BUTTON) widget = createButton(id, entry, c.controls.get(id));
      else if (entry.kind === Kind.CHOICE) widget = createChoice(id, entry, c.controls.get(id));
      else if (entry.kind === Kind.TOGGLE) widget = createToggle(id, entry, c.controls.get(id));
      else widget = createTuneNumber(id, entry, c.controls.get(id));
      widgets.push({ tab, widget });
    });
    for (const w of widgets) {
      if (w.graphKey) {
        const g = graphs.get(w.graphKey);
        w.widget = createGraph(g.title, g.members, prefsFor(robotName, `graph:${g.title}`));
      }
    }
    if (tabNames.includes(OTHER_TAB)) tabNames.push(tabNames.splice(tabNames.indexOf(OTHER_TAB), 1)[0]);

    const prefs = prefsFor(robotName, 'panel');
    currentTab = tabNames.includes(prefs.get('tab')) ? prefs.get('tab') : tabNames[0];
    for (const name of tabNames) {
      const t = el('button', 'dash-tab', name);
      t.addEventListener('pointerdown', () => {
        currentTab = name;
        prefs.set('tab', name);
        showTab();
      });
      tabs.append(t);
    }
    for (const w of widgets) grid.append(w.widget.el);
    showTab();
  }

  function showTab() {
    for (const t of tabs.children) t.classList.toggle('active', t.textContent === currentTab);
    for (const w of widgets) w.widget.el.style.display = w.tab === currentTab ? '' : 'none';
    tabs.style.display = tabs.children.length > 1 ? '' : 'none';
  }

  // ---- render loop ----

  let lastHealth = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (!visible || !client) return;
    client.tick();
    const live = client.isLive;

    if (now - lastHealth > 250) {
      lastHealth = now;
      updateHeader(live);
    }
    panel.classList.toggle('not-live', !live);
    updateEnable();
    updateValues(live);
    for (const w of widgets) if (w.tab === currentTab) w.widget.update(client, live);
  }
  requestAnimationFrame(frame);

  function updateHeader(live) {
    const s = client.state;
    if (s === DashState.READY) setBadge(live ? 'Live' : 'No data', live ? 'ok' : 'warn');
    else if (s === DashState.LOADING) setBadge('Loading…', 'warn');
    else if (s === DashState.STALE) setBadge('Stale', 'muted');
    else setBadge('Problem', 'bad');
    const l = client.link;
    const parts = [`${l.msgsPerSec} msg/s`];
    if (l.payload) parts.push(`${l.payload} B packets`);
    parts.push(`${l.gaps} lost`);
    if (l.dropped) parts.push(`${l.dropped} dropped by robot`);
    if (l.updateRate !== null) parts.push(`robot loop ${l.updateRate}/s`);
    if (l.rttMs !== null) parts.push(`${Math.round(l.rttMs)} ms round trip`);
    health.textContent = parts.join(' · ');
    if (s === DashState.READY && !live && Number.isFinite(l.lastAt)) {
      showMessage(`No data from the robot for ${((performance.now() - l.lastAt) / 1000).toFixed(0)} s.`);
    } else if (s === DashState.READY) {
      showMessage('');
    }
  }

  showMessage('');
  return { attachGatt, detach, setVisible, get fakeMode() { return fakeMode; } };
}
