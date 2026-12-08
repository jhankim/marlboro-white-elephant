import express from 'express';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialDeck, isValidCard } from './public/sra.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(process.env.CONFIG_PATH || path.join(__dirname, 'config.json'), 'utf8'));
const { title, names, budgets, buyIn } = config;
const N = names.length;

if (N < 2 || new Set(names).size !== N) throw new Error('config: names must be unique, at least 2');
if (budgets.length !== N || !budgets.every((b) => Number.isInteger(b) && b > 0)) {
  throw new Error('config: budgets must be positive integers, one per name');
}
if (buyIn != null) {
  if (!Number.isInteger(buyIn) || buyIn <= 0) throw new Error('config: buyIn must be a positive integer');
  const pool = budgets.reduce((a, b) => a + b, 0);
  if (pool !== buyIn * N) throw new Error(`config: budgets add up to $${pool}, but ${N} buy-ins of $${buyIn} make $${buyIn * N}`);
}

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, 'draw.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS draw (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    deck TEXT NOT NULL,
    shuffle_step INTEGER NOT NULL DEFAULT 0,
    config_hash TEXT
  );
  CREATE TABLE IF NOT EXISTS players (
    name TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    backup TEXT NOT NULL,
    login_salt TEXT,
    login_hash TEXT,
    joined_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS login_failures (
    name TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    locked_until INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS unlocks (
    card INTEGER NOT NULL,
    by_name TEXT NOT NULL,
    PRIMARY KEY (card, by_name)
  );
`);

// Databases created before passphrase login lack these columns.
const playerCols = db.prepare('PRAGMA table_info(players)').all().map((c) => c.name);
for (const col of ['login_salt', 'login_hash']) {
  if (!playerCols.includes(col)) db.exec(`ALTER TABLE players ADD COLUMN ${col} TEXT`);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const isHex = (s, len) => typeof s === 'string' && s.length === len && /^[0-9a-f]+$/.test(s);
const isB64 = (s) => typeof s === 'string' && s.length <= 64 && /^[A-Za-z0-9+/]+=*$/.test(s);

// Wrong passphrases allowed per name before a lockout.
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;

// The deck is built from names and budgets once, when the draw starts. Remember which config
// built it, so an edited config.json starts a fresh draw instead of dealing cards that no
// longer decode.
if (!db.prepare('PRAGMA table_info(draw)').all().some((c) => c.name === 'config_hash')) {
  db.exec('ALTER TABLE draw ADD COLUMN config_hash TEXT');
}
const configHash = sha256(JSON.stringify({ names, budgets }));

function initDraw() {
  db.prepare('INSERT OR IGNORE INTO draw (id, deck, shuffle_step, config_hash) VALUES (1, ?, 0, ?)')
    .run(JSON.stringify(initialDeck(budgets)), configHash);
}

// Clear every table: players, unlocks, the deck and anything else tied to this draw.
function resetDraw() {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  db.transaction(() => {
    for (const { name } of tables) db.exec(`DELETE FROM "${name}"`);
    initDraw();
  })();
}

initDraw();
const stored = db.prepare('SELECT config_hash FROM draw WHERE id = 1').get();
if (stored.config_hash !== configHash) {
  console.log(stored.config_hash
    ? 'config.json changed since this draw started (names or budgets). Starting a fresh draw; everyone joins again.'
    : 'This draw was started before the server tracked config changes. Starting a fresh draw; everyone joins again.');
  resetDraw();
}

function loadState() {
  const draw = db.prepare('SELECT deck, shuffle_step FROM draw WHERE id = 1').get();
  const joined = db.prepare('SELECT name FROM players ORDER BY joined_at').all().map((r) => r.name);
  const unlockRows = db.prepare('SELECT card, by_name FROM unlocks').all();
  const unlocks = Array.from({ length: N }, () => []);
  for (const r of unlockRows) unlocks[r.card].push(r.by_name);

  let phase;
  if (joined.length < N) phase = 'join';
  else if (draw.shuffle_step < N) phase = 'shuffle';
  else if (unlocks.some((u) => u.length < N - 1)) phase = 'unlock';
  else phase = 'done';

  return { deck: JSON.parse(draw.deck), shuffleStep: draw.shuffle_step, joined, unlocks, phase };
}

function whoAmI(req) {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const row = db.prepare('SELECT name FROM players WHERE token_hash = ?').get(sha256(token));
  return row ? row.name : null;
}

function publicState(req) {
  const s = loadState();
  const me = whoAmI(req);
  return {
    title,
    names,
    buyIn: buyIn ?? null,
    budgets, // the amounts in play, in deck-encoding order; says nothing about who holds which
    phase: s.phase,
    joined: s.joined,
    shuffleStep: s.shuffleStep,
    shuffleTurn: s.phase === 'shuffle' ? names[s.shuffleStep] : null,
    deck: s.deck,
    unlocks: s.unlocks,
    me,
    myCard: me ? names.indexOf(me) : null,
  };
}

const app = express();
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/api/state', (req, res) => res.json(publicState(req)));

app.post('/api/join', (req, res) => {
  const { name, token, backup, loginSalt, loginKey } = req.body || {};
  if (!names.includes(name)) return res.status(400).json({ error: 'Unknown name' });
  if (typeof token !== 'string' || token.length < 32) return res.status(400).json({ error: 'Bad token' });
  if (typeof backup !== 'string' || backup.length > 4096) return res.status(400).json({ error: 'Bad backup' });
  if (!isB64(loginSalt) || !isHex(loginKey, 64)) return res.status(400).json({ error: 'Bad login' });
  if (loadState().phase !== 'join') return res.status(409).json({ error: 'Joining is closed' });
  try {
    db.prepare('INSERT INTO players (name, token_hash, backup, login_salt, login_hash) VALUES (?, ?, ?, ?, ?)')
      .run(name, sha256(token), backup, loginSalt, sha256(loginKey));
  } catch {
    return res.status(409).json({ error: `${name} already joined` });
  }
  res.json(publicState({ get: () => `Bearer ${token}` }));
});

// Login step 1: the salt the browser needs to turn the passphrase into a login key.
app.get('/api/login/:name', (req, res) => {
  const row = db.prepare('SELECT login_salt FROM players WHERE name = ?').get(req.params.name);
  if (!row) return res.status(404).json({ error: 'That name hasn\'t joined' });
  if (!row.login_salt) return res.status(409).json({ error: 'This player joined before logins existed. Ask the organizer to reset the draw.' });
  res.json({ loginSalt: row.login_salt });
});

// Login step 2: check the login key and hand back the sealed key backup.
// The backup is still encrypted; only the passphrase in the browser opens it.
app.post('/api/login', (req, res) => {
  const { name, loginKey } = req.body || {};
  if (typeof name !== 'string' || !isHex(loginKey, 64)) return res.status(400).json({ error: 'Bad login' });
  const row = db.prepare('SELECT backup, login_hash FROM players WHERE name = ?').get(name);
  if (!row || !row.login_hash) return res.status(401).json({ error: 'Wrong name or passphrase' });

  const now = Date.now();
  const fail = db.prepare('SELECT count, locked_until FROM login_failures WHERE name = ?').get(name);
  if (fail && fail.locked_until > now) {
    const mins = Math.ceil((fail.locked_until - now) / 60000);
    return res.status(429).json({ error: `Too many wrong passphrases. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
  }

  const ok = crypto.timingSafeEqual(Buffer.from(sha256(loginKey), 'hex'), Buffer.from(row.login_hash, 'hex'));
  if (!ok) {
    const count = (fail?.count || 0) + 1; // a lockout stores count 0, so an expired one starts fresh
    const lockedUntil = count >= MAX_FAILURES ? now + LOCK_MS : 0;
    db.prepare('INSERT INTO login_failures (name, count, locked_until) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET count = excluded.count, locked_until = excluded.locked_until')
      .run(name, lockedUntil ? 0 : count, lockedUntil);
    const left = MAX_FAILURES - count;
    return res.status(401).json({ error: lockedUntil ? 'Too many wrong passphrases. Try again in 15 minutes.' : `Wrong name or passphrase. ${left} tr${left === 1 ? 'y' : 'ies'} left.` });
  }
  db.prepare('DELETE FROM login_failures WHERE name = ?').run(name);
  res.json({ backup: row.backup });
});

app.post('/api/shuffle', (req, res) => {
  const me = whoAmI(req);
  if (!me) return res.status(401).json({ error: 'Not joined' });
  const { step, deck } = req.body || {};
  const tx = db.transaction(() => {
    const s = loadState();
    if (s.phase !== 'shuffle') return [409, { error: 'Not in shuffle phase' }];
    if (step !== s.shuffleStep || names[s.shuffleStep] !== me) return [409, { error: 'Not your turn' }];
    if (!Array.isArray(deck) || deck.length !== N || !deck.every(isValidCard) || new Set(deck).size !== N) {
      return [400, { error: 'Bad deck' }];
    }
    db.prepare('UPDATE draw SET deck = ?, shuffle_step = shuffle_step + 1 WHERE id = 1').run(JSON.stringify(deck));
    return [200, null];
  });
  const [code, err] = tx();
  if (err) return res.status(code).json(err);
  res.json(publicState(req));
});

// Strip this player's layer from other players' cards. Compare-and-swap on each card value
// so two people unlocking the same card at once can't clobber each other.
app.post('/api/unlock', (req, res) => {
  const me = whoAmI(req);
  if (!me) return res.status(401).json({ error: 'Not joined' });
  const myCard = names.indexOf(me);
  const { updates } = req.body || {};
  if (!Array.isArray(updates) || updates.length === 0 || updates.length > N) {
    return res.status(400).json({ error: 'Bad updates' });
  }
  const tx = db.transaction(() => {
    const s = loadState();
    if (s.phase !== 'unlock') return [409, { error: 'Not in unlock phase' }];
    const deck = s.deck.slice();
    for (const u of updates) {
      const { card, from, to } = u || {};
      if (!Number.isInteger(card) || card < 0 || card >= N) return [400, { error: 'Bad card' }];
      if (card === myCard) return [400, { error: 'You unlock your own card last, on your device' }];
      if (s.unlocks[card].includes(me)) return [409, { error: 'Already unlocked that card' }];
      if (deck[card] !== from) return [409, { error: 'Card changed, retry' }];
      if (!isValidCard(to)) return [400, { error: 'Bad value' }];
      deck[card] = to;
      db.prepare('INSERT INTO unlocks (card, by_name) VALUES (?, ?)').run(card, me);
    }
    db.prepare('UPDATE draw SET deck = ? WHERE id = 1').run(JSON.stringify(deck));
    return [200, null];
  });
  const [code, err] = tx();
  if (err) return res.status(code).json(err);
  res.json(publicState(req));
});

// Restart the draw if someone loses their key mid-way. Nothing leaks; everyone rejoins.
app.post('/api/admin/reset', (req, res) => {
  const secret = process.env.ADMIN_SECRET;
  if (!secret || req.get('x-admin-secret') !== secret) return res.status(403).json({ error: 'Forbidden' });
  resetDraw();
  res.json({ ok: true });
});

const port = Number(process.env.PORT) || 8080;
app.listen(port, () => console.log(`budget-draw listening on :${port}`));
