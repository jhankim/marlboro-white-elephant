import { generateKey, lockAndShuffle, applyKey, decodeCard } from './sra.js';
import { sealBackup, openBackup, newLoginSalt, deriveLoginKey } from './backup.js';

const STORE = 'budget-draw-v1';
const $ = (id) => document.getElementById(id);
const view = $('view');
let state = null;
let busy = false;
let revealed = false;
let mode = null; // 'login' when the login form is showing
let lastFormKey = null; // don't wipe a half-filled form on every poll

// ---------- local key storage ----------
function loadLocal() {
  try { return JSON.parse(localStorage.getItem(STORE)); } catch { return null; }
}
function saveLocal(v) {
  try { localStorage.setItem(STORE, JSON.stringify(v)); return true; } catch { return false; }
}

// ---------- api ----------
async function api(path, body) {
  const local = loadLocal();
  const headers = { 'content-type': 'application/json' };
  if (local?.token) headers.authorization = `Bearer ${local.token}`;
  const res = await fetch(path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(json.error || `Request failed (${res.status})`); err.status = res.status; throw err; }
  return json;
}

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ---------- tiny DOM helpers ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}
const showError = (msg) => { $('error').textContent = msg || ''; };
function render(...nodes) { view.replaceChildren(...nodes); }

// ---------- screens ----------
function poolLine() {
  const pool = state.budgets.reduce((a, b) => a + b, 0);
  const top = Math.max(...state.budgets);
  const parts = [`${state.names.length} people`];
  if (state.buyIn) parts.push(`$${state.buyIn} buy-in`);
  if (state.budgets.filter((b) => b === top).length === 1) parts.push(`$${top} jackpot`);
  parts.push(`$${pool} pool`, `${state.joined.length} of ${state.names.length} joined`);
  return parts.join(' · ');
}

function joinScreen() {
  const open = state.names.filter((n) => !state.joined.includes(n));
  const name = h('select', { id: 'name' }, h('option', { value: '' }, 'Pick your name'), open.map((n) => h('option', { value: n }, n)));
  const pass = h('input', { type: 'password', id: 'pass', autocomplete: 'new-password', placeholder: 'At least 6 characters' });
  const pass2 = h('input', { type: 'password', id: 'pass2', autocomplete: 'new-password' });

  async function onJoin() {
    showError('');
    if (!name.value) return showError('Pick your name first.');
    if (pass.value.length < 6) return showError('Use a passphrase of at least 6 characters.');
    if (pass.value !== pass2.value) return showError('Passphrases don\'t match.');
    busy = true; btn.disabled = true; btn.textContent = 'Making your key…';
    try {
      const key = generateKey();
      const token = randomToken();
      const loginSalt = newLoginSalt();
      const [backup, loginKey] = await Promise.all([
        sealBackup({ name: name.value, token, ...key }, pass.value),
        deriveLoginKey(pass.value, loginSalt),
      ]);
      if (!saveLocal({ name: name.value, token, ...key })) throw new Error('This browser won\'t store your key. Turn off private browsing.');
      state = await api('/api/join', { name: name.value, token, backup, loginSalt, loginKey });
      busy = false; draw();
    } catch (e) {
      localStorage.removeItem(STORE);
      busy = false; btn.disabled = false; btn.textContent = 'Join draw'; showError(e.message);
    }
  }
  const btn = h('button', { onclick: onJoin }, 'Join draw');

  return [
    h('div', { class: 'card' },
      h('p', { class: 'muted' }, poolLine()),
      h('label', { for: 'name' }, 'Your name'), name,
      h('label', { for: 'pass' }, 'Passphrase'), pass,
      h('label', { for: 'pass2' }, 'Confirm passphrase'), pass2,
      btn,
      h('ul', { class: 'warn' },
        h('li', {}, 'Your secret key is made and kept on this phone.'),
        h('li', {}, 'Your name and passphrase log you in on another device. Nobody can reset the passphrase.'),
        h('li', {}, 'Don\'t use private browsing.'))),
    state.joined.length ? h('button', { class: 'link', onclick: () => { mode = 'login'; showError(''); draw(); } }, 'Already joined? Log in') : null,
  ];
}

function loginScreen() {
  const name = h('select', { id: 'login-name', autocomplete: 'username' }, h('option', { value: '' }, 'Pick your name'), state.joined.map((n) => h('option', { value: n }, n)));
  const pass = h('input', { type: 'password', id: 'login-pass', autocomplete: 'current-password' });
  async function onLogin() {
    showError('');
    if (!name.value) return showError('Pick your name first.');
    if (!pass.value) return showError('Enter your passphrase.');
    busy = true; btn.disabled = true; btn.textContent = 'Logging in…';
    try {
      const who = encodeURIComponent(name.value);
      const { loginSalt } = await api(`/api/login/${who}`);
      const loginKey = await deriveLoginKey(pass.value, loginSalt);
      const { backup } = await api('/api/login', { name: name.value, loginKey });
      const secret = await openBackup(backup, pass.value);
      if (!saveLocal(secret)) throw new Error('This browser won\'t store your key. Turn off private browsing.');
      mode = null; busy = false;
      await refresh();
    } catch (e) { busy = false; btn.disabled = false; btn.textContent = 'Log in'; showError(e.message); }
  }
  const btn = h('button', { onclick: onLogin }, 'Log in');
  pass.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') onLogin(); });
  return [
    h('div', { class: 'card' },
      h('p', { class: 'muted' }, 'Log in with the name and passphrase you joined with. Your key is restored on this device.'),
      h('label', { for: 'login-name' }, 'Your name'), name,
      h('label', { for: 'login-pass' }, 'Passphrase'), pass, btn),
    state.phase === 'join' ? h('button', { class: 'link', onclick: () => { mode = null; showError(''); draw(); } }, 'Back') : null,
  ];
}

function waitingJoin() {
  return [h('div', { class: 'card' },
    h('p', { class: 'muted' }, `${state.joined.length} of ${state.names.length} joined`),
    state.names.map((n) => h('div', { class: 'row' }, h('span', {}, n === state.me ? `${n} (you)` : n),
      state.joined.includes(n) ? h('span', { class: 'ok' }, 'Joined') : h('span', { class: 'muted' }, 'Waiting'))))];
}

function shuffleScreen(local) {
  const mine = state.shuffleTurn === state.me;
  const cards = h('div', { class: 'cards' }, state.deck.map(() => h('span')));
  if (!mine) {
    return [h('div', { class: 'card' },
      h('p', { class: 'muted' }, `${state.shuffleStep} of ${state.names.length} shuffled`), cards,
      h('p', {}, `Waiting on ${state.shuffleTurn} to shuffle.`),
      state.names.indexOf(state.me) < state.shuffleStep ? h('p', { class: 'ok' }, 'You\'ve shuffled.') : h('p', { class: 'muted' }, 'You\'ll get a turn. Keep this page open or check back.'))];
  }
  async function onShuffle() {
    btn.disabled = true; btn.textContent = 'Shuffling…'; busy = true;
    await new Promise((r) => setTimeout(r, 30)); // let the label paint before the math blocks
    try {
      const deck = lockAndShuffle(state.deck, local.e);
      state = await api('/api/shuffle', { step: state.shuffleStep, deck });
    } catch (e) { showError(e.message); }
    busy = false; draw();
  }
  const btn = h('button', { onclick: onShuffle }, 'Shuffle and lock');
  return [h('div', { class: 'card' },
    h('p', { class: 'muted' }, `${state.shuffleStep} of ${state.names.length} shuffled`), cards,
    h('p', {}, state.shuffleStep === 0 ? 'You go first. Lock and shuffle the deck.' : `${state.names[state.shuffleStep - 1]} shuffled. Your turn.`), btn)];
}

// Strip our layer from every other card we haven't done yet.
async function unlockOthers(local) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const pending = state.deck.map((v, i) => i).filter((i) => i !== state.myCard && !state.unlocks[i].includes(state.me));
    if (pending.length === 0) return;
    const updates = pending.map((i) => ({ card: i, from: state.deck[i], to: applyKey(state.deck[i], local.d) }));
    try { state = await api('/api/unlock', { updates }); return; }
    catch (e) { if (e.status !== 409) throw e; state = await api('/api/state'); }
  }
}

function unlockScreen(local) {
  const others = state.names.filter((n) => n !== state.me);
  const done = state.unlocks[state.myCard];
  const ready = done.length === state.names.length - 1;
  if (ready) return revealScreen(local);
  return [h('div', { class: 'card' },
    h('p', { class: 'muted' }, `Unlocking your card · ${done.length} of ${others.length}`),
    others.map((n) => h('div', { class: 'row' }, h('span', {}, n),
      done.includes(n) ? h('span', { class: 'ok' }, 'Done') : h('span', { class: 'muted' }, 'Waiting'))),
    h('div', { class: 'row' }, h('span', {}, 'You'), h('span', { class: 'muted' }, 'Unlocks last')),
    h('p', { class: 'muted' }, 'Your phone has already unlocked its layer on everyone else\'s cards.'))];
}

function revealScreen(local) {
  if (!revealed) {
    return [h('div', { class: 'card' },
      h('p', {}, 'Your card is ready. Make sure nobody is looking.'),
      h('button', { onclick: () => { revealed = true; draw(); } }, 'Reveal my budget'))];
  }
  const value = applyKey(state.deck[state.myCard], local.d);
  const budget = decodeCard(value, state.budgets);
  return [h('div', { class: 'card', style: 'text-align:center' },
    h('p', { class: 'muted' }, 'Your budget'),
    h('p', { class: 'budget' }, budget == null ? '??' : `$${budget}`),
    h('p', { class: 'muted' }, budget == null ? 'Something went wrong decoding your card.' : 'Unlocked on this device only. Keep it secret.'),
    h('button', { class: 'secondary', onclick: () => { revealed = false; draw(); } }, 'Hide'))];
}

// ---------- main loop ----------
function draw() {
  $('title').textContent = state.title;
  const local = loadLocal();
  const joinedHere = local && state.me === local.name;

  if (!joinedHere) {
    $('logout').hidden = true;
    const form = state.phase === 'join' && mode !== 'login' ? 'join' : 'login';
    if (lastFormKey === form) return;
    lastFormKey = form;
    $('eyebrow').textContent = form === 'join' ? 'Join' : 'Log in';
    return render(...(form === 'join' ? joinScreen() : loginScreen()));
  }
  lastFormKey = null;
  $('logout').hidden = false;
  const labels = { join: 'Waiting for everyone to join', shuffle: 'Round 1 · Shuffle', unlock: 'Round 2 · Unlock', done: 'Done' };
  $('eyebrow').textContent = `${local.name} · ${labels[state.phase]}`;
  if (state.phase === 'join') return render(...waitingJoin());
  if (state.phase === 'shuffle') return render(...shuffleScreen(local));
  return render(...unlockScreen(local));
}

async function refresh() {
  if (busy) return;
  try {
    state = await api('/api/state');
    const local = loadLocal();
    if (state.phase === 'unlock' && local && state.me === local.name) {
      busy = true;
      try { await unlockOthers(local); } finally { busy = false; }
    }
    draw();
  } catch (e) { showError(e.message); }
}

$('logout').addEventListener('click', () => {
  if (!confirm('Log out on this device? You\'ll need your name and passphrase to log back in.')) return;
  localStorage.removeItem(STORE);
  revealed = false; mode = null; lastFormKey = null;
  refresh();
});

refresh();
setInterval(() => { if (!document.hidden && !revealed) refresh(); }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
