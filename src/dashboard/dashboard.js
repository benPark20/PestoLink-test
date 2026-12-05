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

import { UUID, Kind } from './protocol.js';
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
  const message = el('div', 'dash-message', '');
  const tabs = el('div', 'dash-tabs');
  const grid = el('div', 'dash-grid');
  panel.append(header, enableRow, message, tabs, grid);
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
