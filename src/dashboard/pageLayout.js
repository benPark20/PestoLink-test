// Page layout while the dashboard is on (desktop, PRD 3.4 — mockup v4):
//
//   ┌──────────────────────────── dashboard ────────────────────────────┐
//   │                                                                     │
//   ├══════════════════════════ drag ═══════════════════════════════════┤
//   │ ⟳ │ Axis panel │ connect panel │ 0–15 buttons ║ terminal           │
//   │ 🎮 │            │ (+ health,    │              ║                    │
//   │ ⚙ │            │   Enable)     │              ║                    │
//   └──────────────────────────────────────────────────────────────────┘
//
// PestoLink's own elements (floating buttons, the three panels, the terminal) are MOVED
// into this grid, so all of index.js keeps working on the same elements, and moved back
// to where they were when the dashboard is turned off (or the mobile layout is on).
// Both dividers drag, stop at the limits in arrange.js, and are remembered for the whole
// site (they depend on the screen, not the robot).

import { DIVIDER_LIMITS, dividerPixels } from './arrange.js';

const STORE_KEY = 'dash-layout-dividers';
const DEFAULTS = { bottomFrac: 0.3, inputsFrac: 0.58 };

function el(tag, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

export function createPageLayout({ connEl }) {
  const body = document.body;
  const ids = ['refresh-button', 'gamepad-select-button', 'settings-button', 'user-container', 'terminal-container', 'dashboard-host'];
  const parts = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));
  if (ids.some((id) => !parts[id])) return { update() {} };
  const iface = document.getElementById('interface');

  // The grid. Built once; filled when active.
  const root = el('div', 'dl-root');
  const zone = el('div', 'dl-dash');
  const splitH = el('div', 'dl-split dl-split-h');
  const bottom = el('div', 'dl-bottom');
  const inputs = el('div', 'dl-inputs');
  const icons = el('div', 'dl-icons');
  const splitV = el('div', 'dl-split dl-split-v');
  splitH.title = 'Drag to give the dashboard or the controls more room';
  splitV.title = 'Drag to give the controls or the terminal more room';
  inputs.append(icons);
  bottom.append(inputs, splitV);
  root.append(zone, splitH, bottom);

  let fracs = { ...DEFAULTS };
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null');
    if (s && Number.isFinite(s.bottomFrac) && Number.isFinite(s.inputsFrac)) fracs = { bottomFrac: s.bottomFrac, inputsFrac: s.inputsFrac };
  } catch { /* defaults */ }

  const homes = new Map();   // element -> { parent, next } before we moved it
  let active = false;

  function moveInto(target, elmt) {
    if (!homes.has(elmt)) homes.set(elmt, { parent: elmt.parentNode, next: elmt.nextSibling });
    target.append(elmt);
  }

  function enter() {
    active = true;
    parts['dashboard-host'].before(root);
    moveInto(zone, parts['dashboard-host']);
    for (const id of ['refresh-button', 'gamepad-select-button', 'settings-button']) moveInto(icons, parts[id]);
    moveInto(inputs, parts['user-container']);
    moveInto(bottom, parts['terminal-container']);
    if (iface && connEl) iface.append(connEl);
    body.classList.add('dash-layout');
    apply();
  }

  function leave() {
    active = false;
    body.classList.remove('dash-layout');
    connEl?.remove();
    // Put everything back exactly where it was, in reverse order of moving.
    for (const [elmt, { parent, next }] of [...homes].reverse()) {
      if (next && next.parentNode === parent) parent.insertBefore(elmt, next);
      else parent.append(elmt);
    }
    homes.clear();
    root.remove();
  }

  // Desktop + dashboard on = this layout. Watches the body classes that index.js sets.
  function update() {
    const want = body.classList.contains('dashboard-visible') && !body.classList.contains('mobile-mode');
    if (want && !active) enter();
    else if (!want && active) leave();
    else if (active) apply();
  }

  // ---- dividers ----

  function space() {
    const r = root.getBoundingClientRect();
    const cs = getComputedStyle(root);
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const split = splitH.getBoundingClientRect().height || 8;
    return { height: r.height - pad - split, width: r.width - padX - (splitV.getBoundingClientRect().width || 8) };
  }

  function terminalOn() {
    return body.classList.contains('terminal-visible');
  }

  function apply() {
    if (!active) return;
    const { height, width } = space();
    const px = dividerPixels(fracs, height, width, terminalOn() ? DIVIDER_LIMITS : { ...DIVIDER_LIMITS, terminalMin: 0 });
    root.style.setProperty('--dl-bottom', `${px.bottomPx}px`);
    root.style.setProperty('--dl-inputs', `${px.inputsPx}px`);
    root.classList.toggle('no-terminal', !terminalOn());
  }

  function save() {
    localStorage.setItem(STORE_KEY, JSON.stringify(fracs));
  }

  function drag(handle, onMove) {
    handle.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      handle.setPointerCapture(ev.pointerId);
      handle.classList.add('active');
      const move = (e) => handle.classList.toggle('at-limit', onMove(e));
      const up = () => {
        handle.classList.remove('active', 'at-limit');
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        save();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  // Returns true when the divider is held back by a limit (it turns red).
  drag(splitH, (e) => {
    const { height } = space();
    const r = bottom.getBoundingClientRect();
    const want = r.bottom - e.clientY - splitH.getBoundingClientRect().height / 2;
    fracs.bottomFrac = Math.min(1, Math.max(0, want / height));
    apply();
    const got = bottom.getBoundingClientRect().height;
    return Math.abs(got - want) > 2;
  });
  drag(splitV, (e) => {
    const { width } = space();
    const r = inputs.getBoundingClientRect();
    const want = e.clientX - r.left - splitV.getBoundingClientRect().width / 2;
    fracs.inputsFrac = Math.min(1, Math.max(0, want / width));
    apply();
    const got = inputs.getBoundingClientRect().width;
    return Math.abs(got - want) > 2;
  });

  new MutationObserver(update).observe(body, { attributes: true, attributeFilter: ['class'] });
  new ResizeObserver(() => apply()).observe(root);
  update();
  return { update };
}
