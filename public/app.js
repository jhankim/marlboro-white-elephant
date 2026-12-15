import { generateKey, lockAndShuffle, applyKey, decodeCard } from './sra.js';
import { sealBackup, openBackup } from './backup.js';

const STORE = 'budget-draw-v1';
const $ = (id) => document.getElementById(id);
const view = $('view');
let state = null;
let busy = false;
let mixing = false; // this phone is taking its mixing turn
let seenVersion = null; // the page version this tab loaded with
let revealed = false;
let revealPlayed = false; // the spin and confetti run once per reveal
let mode = null; // 'recover' when the restore form is showing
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
function render(...nodes) { view.replaceChildren(...nodes.filter((n) => n != null)); }

// ---------- screens ----------
function poolLine() {
  const top = Math.max(...state.budgets);
  const parts = [`${state.names.length} people`];
  if (state.buyIn) parts.push(`$${state.buyIn} buy-in`);
  if (state.budgets.filter((b) => b === top).length === 1) parts.push(`$${top} jackpot`);
  parts.push(`${state.joined.length} of ${state.names.length} joined`);
  return parts.join(' · ');
}

const money = (n) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);

// How the draw evens out, worked out from the budgets. Only for the usual setup:
// one big budget and everyone else on the same smaller one.
function explainer() {
  const top = Math.max(...state.budgets);
  const rest = state.budgets.filter((b) => b !== top);
  if (rest.length !== state.budgets.length - 1 || new Set(rest).size !== 1) return null;
  const small = rest[0];
  // Everyone else pays the big spender the same amount so all totals match:
  // small + share = top - share * (people - 1).
  const share = (top - small) / state.budgets.length;
  // "an $80", "an $18", "a $35": by how the number is said aloud.
  const article = /^8|^1[18](\d{3})*$/.test(String(top)) ? 'an' : 'a';
  return `One of us gets ${article} ${money(top)} budget. Everyone else gets ${money(small)}. `
    + `After the gift exchange, the big spender reveals themselves and everyone else Venmos them ${money(share)}, `
    + `so we all pay ${money(small + share)}.`;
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
    busy = true; btn.disabled = true; btn.textContent = 'Setting you up…';
    try {
      const key = generateKey();
      const token = randomToken();
      const backup = await sealBackup({ name: name.value, token, ...key }, pass.value);
      if (!saveLocal({ name: name.value, token, ...key })) throw new Error('This browser can\'t save your spot. Close the private or incognito tab and use a normal one.');
      state = await api('/api/join', { name: name.value, token, backup });
      busy = false; draw();
    } catch (e) {
      localStorage.removeItem(STORE);
      busy = false; btn.disabled = false; btn.textContent = 'Join draw'; showError(e.message);
    }
  }
  const btn = h('button', { onclick: onJoin }, 'Join draw');

  return [
    h('div', { class: 'card' },
      explainer() ? h('p', { class: 'explainer' }, explainer()) : null,
      h('p', { class: 'muted' }, poolLine()),
      h('label', { for: 'name' }, 'Your name'), name,
      h('label', { for: 'pass' }, 'Passphrase'), pass,
      h('label', { for: 'pass2' }, 'Confirm passphrase'), pass2,
      btn,
      h('ul', { class: 'warn' },
        h('li', {}, 'Your secret stays on this phone.'),
        h('li', {}, 'Switching phones? Your passphrase gets you back in. It can\'t be reset, so don\'t forget it.'),
        h('li', {}, 'Don\'t use a private or incognito tab.'))),
    state.joined.length ? h('button', { class: 'link', onclick: () => { mode = 'recover'; showError(''); draw(); } }, 'Joined on another phone? Sign back in') : null,
  ];
}

function recoverScreen() {
  const name = h('select', {}, h('option', { value: '' }, 'Pick your name'), state.joined.map((n) => h('option', { value: n }, n)));
  const pass = h('input', { type: 'password', autocomplete: 'current-password' });
  async function onRecover() {
    showError('');
    if (!name.value) return showError('Pick your name first.');
    btn.disabled = true; btn.textContent = 'Signing in…';
    try {
      const { backup } = await api(`/api/backup/${encodeURIComponent(name.value)}`);
      const secret = await openBackup(backup, pass.value).catch(() => { throw new Error('Wrong passphrase.'); });
      if (!saveLocal(secret)) throw new Error('This browser can\'t save your spot. Close the private or incognito tab and use a normal one.');
      await refresh();
    } catch (e) { btn.disabled = false; btn.textContent = 'Sign in'; showError(e.message); }
  }
  const btn = h('button', { onclick: onRecover }, 'Sign in');
  return [
    h('div', { class: 'card' },
      h('p', { class: 'muted' }, 'Enter the passphrase you picked when you joined.'),
      h('label', {}, 'Your name'), name,
      h('label', {}, 'Passphrase'), pass, btn),
    state.phase === 'join' ? h('button', { class: 'link', onclick: () => { mode = null; showError(''); draw(); } }, 'Back') : null,
  ];
}

function waitingJoin() {
  return [h('div', { class: 'card' },
    h('p', { class: 'muted' }, `${state.joined.length} of ${state.names.length} joined`),
    state.names.map((n) => h('div', { class: 'row' }, h('span', {}, n === state.me ? `${n} (you)` : n),
      state.joined.includes(n) ? h('span', { class: 'ok' }, 'Joined') : h('span', { class: 'muted' }, 'Waiting'))))];
}

function shuffleScreen() {
  const iMixed = state.shuffled.includes(state.me);
  const cards = h('div', { class: 'cards' }, state.deck.map(() => h('span')));
  let mine;
  if (iMixed) mine = h('p', { class: 'ok' }, 'You\'ve mixed. Nice!');
  else if (mixing) mine = h('p', {}, 'Mixing the envelopes on your phone…');
  else mine = h('p', { class: 'muted' }, 'Your phone mixes as soon as the envelopes are free.');
  return [h('div', { class: 'card' },
    h('p', { class: 'muted' }, `${state.shuffleStep} of ${state.names.length} have mixed`), cards,
    mine,
    state.names.map((n) => h('div', { class: 'row' }, h('span', {}, n === state.me ? `${n} (you)` : n),
      state.shuffled.includes(n) ? h('span', { class: 'ok' }, 'Mixed') : h('span', { class: 'muted' }, 'Not yet'))),
    h('p', { class: 'muted' }, 'Everyone\'s phone mixes on its own when they open this page, in any order. Remind anyone who hasn\'t.'))];
}

// Take the next free turn: lock every envelope with our key and mix. If another phone mixed
// first, the server says so and we try again on the deck it left.
async function mixMine(local) {
  for (let attempt = 0; attempt < state.names.length + 2; attempt++) {
    if (state.phase !== 'shuffle' || state.shuffled.includes(state.me)) return;
    mixing = true; draw();
    await new Promise((r) => setTimeout(r, 30)); // let the label paint before the math blocks
    const deck = lockAndShuffle(state.deck, local.e);
    try { state = await api('/api/shuffle', { step: state.shuffleStep, deck }); }
    catch (e) {
      if (e.status !== 409) throw e;
      state = await api('/api/state');
    } finally { mixing = false; }
  }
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
    h('p', { class: 'muted' }, `Opening your envelope · ${done.length} of ${others.length} done`),
    others.map((n) => h('div', { class: 'row' }, h('span', {}, n),
      done.includes(n) ? h('span', { class: 'ok' }, 'Done') : h('span', { class: 'muted' }, 'Not yet'))),
    h('div', { class: 'row' }, h('span', {}, 'You'), h('span', { class: 'muted' }, 'Opens it last')),
    h('p', { class: 'muted' }, 'Your phone has done its part. Everyone else\'s happens when they open this page, so remind them.'))];
}

function revealScreen(local) {
  if (!revealed) {
    return [h('div', { class: 'card' },
      h('p', {}, 'Your envelope is ready. Make sure nobody is looking!'),
      h('button', { onclick: () => { revealed = true; draw(); } }, 'Reveal my budget'))];
  }
  const value = applyKey(state.deck[state.myCard], local.d);
  const budget = decodeCard(value, state.budgets);
  const top = Math.max(...state.budgets);
  const jackpot = budget === top && state.budgets.filter((b) => b === top).length === 1;
  const final = budget == null ? '??' : `$${budget}`;

  const amount = h('p', { class: 'budget' }, final);
  const banner = jackpot ? h('p', { class: 'jackpot' }, 'Jackpot! You\'re the big spender this year. Go find a gift worth stealing.') : null;
  const note = h('p', { class: 'muted' }, budget == null ? 'We couldn\'t open your envelope. Let the organizer know.' : 'Only this phone can see this. Keep it secret!');
  const card = h('div', { class: 'card', style: 'text-align:center' },
    h('p', { class: 'muted' }, 'Your budget'), amount, banner, note,
    h('button', { class: 'secondary', onclick: () => { revealed = false; revealPlayed = false; draw(); } }, 'Hide'));

  // Play once per reveal; a redraw (like switching back to the tab) just shows the result.
  if (!revealPlayed && budget != null) {
    revealPlayed = true;
    spinReveal(amount, state.budgets, final, () => {
      if (banner) banner.classList.add('show');
      if (jackpot) confetti();
    });
    if (banner) banner.classList.add('pending');
  } else if (banner) banner.classList.add('show');
  return [card];
}

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// A slot-machine reel of the amounts in play scrolls past, slows down and stops on yours.
// The reel only uses the public list of amounts, so it gives nothing away.
function spinReveal(el, budgets, final, done) {
  if (reducedMotion()) { done(); return; }
  const amounts = [...new Set(budgets)].map((b) => `$${b}`);
  const strip = [];
  let prev = null;
  for (let i = 0; i < 36; i++) {
    // Mix the amounts, avoiding the same one twice in a row when there's a choice.
    const pool = amounts.length > 1 ? amounts.filter((a) => a !== prev) : amounts;
    prev = pool[Math.floor(Math.random() * pool.length)];
    strip.push(prev);
  }
  if (strip[strip.length - 1] === final && amounts.length > 1) strip.pop();
  strip.push(final);

  const reel = h('span', { class: 'reel-strip' }, strip.map((a) => h('span', {}, a)));
  el.replaceChildren(h('span', { class: 'reel' }, reel));
  // Spin at full speed for the first part, then ease to a stop on the last amount.
  const end = (strip.length - 1) * 1.2;
  const anim = reel.animate(
    [
      { transform: 'translateY(0)', offset: 0, easing: 'cubic-bezier(0.4, 0, 1, 1)' },
      { transform: `translateY(-${end * 0.7}em)`, offset: 0.5, easing: 'cubic-bezier(0, 0, 0.2, 1)' },
      { transform: `translateY(-${end}em)`, offset: 1 },
    ],
    { duration: 2600, fill: 'forwards' }
  );
  anim.onfinish = () => {
    el.textContent = final;
    el.classList.add('landed');
    done();
  };
}

function confetti() {
  if (reducedMotion()) return;
  const canvas = h('canvas', { class: 'confetti', 'aria-hidden': 'true' });
  document.body.append(canvas);
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const W = (canvas.width = innerWidth * dpr);
  const H = (canvas.height = innerHeight * dpr);
  const colors = ['#f5c542', '#e8a317', '#ffe08a', '#d4af37', '#ffffff', '#ff6b6b', '#4dabf7'];
  const pieces = Array.from({ length: 160 }, () => ({
    x: W / 2 + (Math.random() - 0.5) * W * 0.3,
    y: H * 0.35,
    vx: (Math.random() - 0.5) * 16 * dpr,
    vy: (-Math.random() * 14 - 6) * dpr,
    size: (5 + Math.random() * 6) * dpr,
    rot: Math.random() * Math.PI,
    spin: (Math.random() - 0.5) * 0.3,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));
  const start = performance.now();
  function frame(now) {
    ctx.clearRect(0, 0, W, H);
    for (const p of pieces) {
      p.vy += 0.35 * dpr;
      p.vx *= 0.99;
      p.x += p.vx; p.y += p.vy; p.rot += p.spin;
      ctx.save();
      ctx.translate(p.x, p.y); ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      ctx.restore();
    }
    if (now - start < 4000) requestAnimationFrame(frame);
    else canvas.remove();
  }
  requestAnimationFrame(frame);
}

// ---------- main loop ----------
function draw() {
  $('title').textContent = state.title;
  const local = loadLocal();
  const joinedHere = local && state.me === local.name;

  if (!joinedHere) {
    const form = state.phase === 'join' && mode !== 'recover' ? 'join' : 'recover';
    if (lastFormKey === form) return;
    lastFormKey = form;
    $('eyebrow').textContent = form === 'join' ? 'Join' : 'Sign back in';
    return render(...(form === 'join' ? joinScreen() : recoverScreen()));
  }
  lastFormKey = null;
  const labels = { join: 'Step 1 of 3 · Waiting for everyone to join', shuffle: 'Step 2 of 3 · Mixing the envelopes', unlock: 'Step 3 of 3 · Opening the envelopes', done: 'Done' };
  $('eyebrow').textContent = `${local.name} · ${labels[state.phase]}`;
  if (state.phase === 'join') return render(...waitingJoin());
  if (state.phase === 'shuffle') return render(...shuffleScreen());
  return render(...unlockScreen(local));
}

async function refresh() {
  if (busy) return;
  try {
    state = await api('/api/state');
    // After a deploy, reload to pick up the new page, unless the person is mid-reveal or typing.
    if (seenVersion && state.version && state.version !== seenVersion && !revealed && document.activeElement?.tagName !== 'INPUT') {
      location.reload();
      return;
    }
    seenVersion = seenVersion || state.version;
    const local = loadLocal();
    if (local && state.me === local.name && (state.phase === 'shuffle' || state.phase === 'unlock')) {
      busy = true;
      try {
        if (state.phase === 'shuffle') await mixMine(local);
        if (state.phase === 'unlock') await unlockOthers(local);
      } finally { busy = false; }
    }
    draw();
  } catch (e) { showError(e.message); }
}

refresh();
setInterval(() => { if (!document.hidden && !revealed) refresh(); }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
