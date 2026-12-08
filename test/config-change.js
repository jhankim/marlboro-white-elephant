// Changing config.json after the database exists must not leave a deck built from the old
// amounts. Starts the server with one config, restarts it on the same DB with another, then
// plays a full 2-player draw and checks both cards decode.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKey, lockAndShuffle, applyKey, decodeCard } from '../public/sra.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-draw-cfg-'));
const PORT = 19000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${PORT}`;
const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); };

function writeConfig(file, cfg) { fs.writeFileSync(file, JSON.stringify(cfg)); return file; }

async function startServer(configPath) {
  const proc = spawn('node', ['server.js'], { cwd: root, env: { ...process.env, PORT, DATA_DIR: dir, CONFIG_PATH: configPath }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  for (let i = 0; i < 50; i++) {
    try { await fetch(base + '/api/state'); return { proc, log: () => out }; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('server did not start');
}
const stopServer = (s) => new Promise((r) => { s.proc.on('exit', r); s.proc.kill(); });

async function call(p, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + p, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  const json = await res.json();
  if (!res.ok) throw Object.assign(new Error(json.error), { status: res.status });
  return json;
}

let server;
try {
  const names = ['Alex', 'Sam'];
  const first = writeConfig(path.join(dir, 'a.json'), { title: 't', names, buyIn: 40, budgets: [50, 30] });
  const second = writeConfig(path.join(dir, 'b.json'), { title: 't', names, buyIn: 60, budgets: [90, 30] });

  server = await startServer(first);
  // someone joins under the first config, then the organizer edits the amounts and restarts
  await call('/api/join', { name: 'Alex', token: 'a'.repeat(40), backup: '{}', loginSalt: 'c2FsdA==', loginKey: '0'.repeat(64) });
  await stopServer(server);
  server = await startServer(second);
  assert(/config/i.test(server.log()), 'server should log that it reset for the new config');

  let state = await call('/api/state');
  assert(state.joined.length === 0, 'players from the old config are cleared');
  assert(state.budgets.join() === '90,30', 'state shows the new amounts');

  const players = Object.fromEntries(names.map((n) => [n, { token: crypto.randomUUID() + crypto.randomUUID(), ...generateKey() }]));
  for (const n of names) {
    await call('/api/join', { name: n, token: players[n].token, backup: '{}', loginSalt: 'c2FsdA==', loginKey: '0'.repeat(64) });
  }
  for (const n of names) {
    state = await call('/api/state', null, players[n].token);
    state = await call('/api/shuffle', { step: state.shuffleStep, deck: lockAndShuffle(state.deck, players[n].e) }, players[n].token);
  }
  for (const n of names) {
    state = await call('/api/state', null, players[n].token);
    const mine = names.indexOf(n);
    const updates = state.deck.map((v, i) => i).filter((i) => i !== mine).map((i) => ({ card: i, from: state.deck[i], to: applyKey(state.deck[i], players[n].d) }));
    state = await call('/api/unlock', { updates }, players[n].token);
  }
  const dealt = names.map((n, i) => decodeCard(applyKey(state.deck[i], players[n].d), state.budgets));
  console.log('Dealt after config change:', dealt);
  assert(dealt.every((b) => b != null), 'every card decodes after a config change');

  // restarting with the same config keeps the draw
  await stopServer(server);
  server = await startServer(second);
  assert((await call('/api/state')).phase === 'done', 'same config keeps the draw');

  console.log('Config-change checks passed.');
  await stopServer(server);
  fs.rmSync(dir, { recursive: true, force: true });
} catch (e) {
  console.error(e);
  if (server) await stopServer(server);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}
