// End-to-end run: starts the server on a temp DB, plays all players through
// join -> shuffle -> unlock -> reveal, and checks every budget was dealt exactly once.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKey, lockAndShuffle, applyKey, decodeCard } from '../public/sra.js';
import { sealBackup, openBackup, newLoginSalt, deriveLoginKey } from '../public/backup.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-draw-'));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${PORT}`;

const server = spawn('node', ['server.js'], { cwd: root, env: { ...process.env, PORT, DATA_DIR: dataDir, ADMIN_SECRET: 'test' }, stdio: 'inherit' });
const stop = () => { server.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); };

async function call(p, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + p, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  const json = await res.json();
  if (!res.ok) throw Object.assign(new Error(json.error), { status: res.status });
  return json;
}
const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); };

try {
  for (let i = 0; i < 50; i++) { try { await call('/api/state'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  let state = await call('/api/state');
  const { names, budgets } = state;
  const players = {};

  // join
  for (const name of names) {
    const key = generateKey();
    const token = crypto.randomUUID() + crypto.randomUUID();
    const backup = await sealBackup({ name, token, ...key }, 'correct horse battery');
    const loginSalt = newLoginSalt();
    const loginKey = await deriveLoginKey('correct horse battery', loginSalt);
    players[name] = { name, token, ...key, backup };
    await call('/api/join', { name, token, backup, loginSalt, loginKey });
  }
  state = await call('/api/state');
  assert(state.phase === 'shuffle', 'phase should be shuffle after all join');

  // duplicate join rejected
  await call('/api/join', { name: names[0], token: 'x'.repeat(40), backup: '{}' }).then(() => assert(false, 'dup join'), () => {});

  // backups are no longer public
  assert((await fetch(`${base}/api/backup/${encodeURIComponent(names[2])}`)).status === 404, 'backup endpoint removed');

  // login round-trip
  async function login(name, pass) {
    const { loginSalt } = await call(`/api/login/${encodeURIComponent(name)}`);
    const { backup } = await call('/api/login', { name, loginKey: await deriveLoginKey(pass, loginSalt) });
    return openBackup(backup, pass);
  }
  const restored = await login(names[2], 'correct horse battery');
  assert(restored.d === players[names[2]].d && restored.token === players[names[2]].token, 'login restores key and token');
  await openBackup(players[names[2]].backup, 'wrong passphrase!!').then(() => assert(false, 'wrong pass opened'), () => {});

  // wrong passphrase: 4 tries give 401, the 5th locks the name, then even the right one gets 429
  for (let i = 1; i <= 5; i++) {
    await login(names[3], 'wrong ' + i).then(() => assert(false, 'wrong login accepted'), (e) => assert(e.status === 401, `wrong login ${i} should be 401, got ${e.status}`));
  }
  await login(names[3], 'correct horse battery').then(() => assert(false, 'locked login accepted'), (e) => assert(e.status === 429, 'locked login should be 429, got ' + e.status));
  // a lockout on one name doesn't affect others
  assert((await login(names[4], 'correct horse battery')).d === players[names[4]].d, 'other names unaffected by lockout');
  // a success clears earlier failures
  for (let i = 0; i < 4; i++) await login(names[5], 'nope ' + i).catch(() => {});
  await login(names[5], 'correct horse battery');
  for (let i = 0; i < 4; i++) await login(names[5], 'nope ' + i).catch((e) => assert(e.status === 401, 'failures reset after success'));
  await login(names[5], 'correct horse battery');
  await call('/api/login/Nobody').then(() => assert(false, 'unknown name salt'), (e) => assert(e.status === 404, 'unknown name 404'));

  // out-of-turn shuffle rejected
  await call('/api/shuffle', { step: 0, deck: state.deck }, players[names[1]].token).then(() => assert(false, 'out of turn'), (e) => assert(e.status === 409, 'out-of-turn 409'));

  // shuffle round
  for (const name of names) {
    state = await call('/api/state', null, players[name].token);
    assert(state.shuffleTurn === name, `turn should be ${name}`);
    state = await call('/api/shuffle', { step: state.shuffleStep, deck: lockAndShuffle(state.deck, players[name].e) }, players[name].token);
  }
  assert(state.phase === 'unlock', 'phase should be unlock');

  // own-card unlock rejected
  const p0 = players[names[0]];
  await call('/api/unlock', { updates: [{ card: 0, from: state.deck[0], to: state.deck[0] }] }, p0.token).then(() => assert(false, 'own card'), () => {});

  // unlock round, in reverse order to show order doesn't matter; first one sends a stale value to exercise the 409 path
  const stale = state.deck.slice();
  for (const name of [...names].reverse()) {
    const me = players[name];
    const myCard = names.indexOf(name);
    for (let attempt = 0; attempt < 3; attempt++) {
      state = await call('/api/state', null, me.token);
      const deck = attempt === 0 && name === names[0] ? stale : state.deck;
      const updates = deck.map((v, i) => i).filter((i) => i !== myCard).map((i) => ({ card: i, from: deck[i], to: applyKey(deck[i], me.d) }));
      try { state = await call('/api/unlock', { updates }, me.token); break; } catch (e) { if (e.status !== 409) throw e; }
    }
  }
  assert(state.phase === 'done', 'phase should be done, got ' + state.phase);

  // reveal: each player strips their own last layer
  const dealt = names.map((name, i) => decodeCard(applyKey(state.deck[i], players[name].d), budgets));
  console.log('\nDealt:', Object.fromEntries(names.map((n, i) => [n, dealt[i]])));
  assert(dealt.every((b) => b != null), 'every card decodes');
  assert([...dealt].sort((a, b) => a - b).join() === [...budgets].sort((a, b) => a - b).join(), 'each budget dealt exactly once');

  // nobody can read someone else's card with only their own key
  const peek = decodeCard(applyKey(state.deck[1], players[names[0]].d), budgets);
  assert(peek == null, 'wrong key must not decode');

  // admin reset
  await call('/api/admin/reset', {}).then(() => assert(false, 'reset w/o secret'), () => {});
  const r = await fetch(base + '/api/admin/reset', { method: 'POST', headers: { 'x-admin-secret': 'test' } });
  assert(r.ok && (await call('/api/state')).phase === 'join', 'reset returns to join');

  console.log('All checks passed.');
  stop();
} catch (e) {
  console.error(e);
  stop();
  process.exit(1);
}
