import express from 'express';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialDeck, isValidCard } from './public/sra.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(process.env.CONFIG_PATH || path.join(__dirname, 'config.json'), 'utf8'));

// Environment variables override config.json, so real names and amounts can stay out of git.
const env = process.env;
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const toInt = (s, what) => {
  if (!/^\s*\d+\s*$/.test(s)) throw new Error(`config: ${what} must be whole numbers, got "${s}"`);
  return Number(s);
};
const title = env.DRAW_TITLE || config.title;
const names = env.DRAW_NAMES ? list(env.DRAW_NAMES) : config.names;
const budgets = env.DRAW_BUDGETS ? list(env.DRAW_BUDGETS).map((b) => toInt(b, 'DRAW_BUDGETS')) : config.budgets;
const buyIn = env.DRAW_BUY_IN ? toInt(env.DRAW_BUY_IN, 'DRAW_BUY_IN') : config.buyIn;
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
    joined_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS unlocks (
    card INTEGER NOT NULL,
    by_name TEXT NOT NULL,
    PRIMARY KEY (card, by_name)
  );
  CREATE TABLE IF NOT EXISTS shuffles (
    name TEXT PRIMARY KEY,
    step INTEGER NOT NULL
  );
`);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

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

// Draws started before mixing could happen in any order went down the names list, so the
// first shuffle_step names have mixed. Record them, so those draws carry on.
{
  const { shuffle_step: step } = db.prepare('SELECT shuffle_step FROM draw WHERE id = 1').get();
  const recorded = db.prepare('SELECT COUNT(*) AS n FROM shuffles').get().n;
  if (recorded < step) {
    const add = db.prepare('INSERT OR IGNORE INTO shuffles (name, step) VALUES (?, ?)');
    db.transaction(() => { for (let i = 0; i < step; i++) add.run(names[i], i); })();
    console.log(`Recorded the first ${step} players in the list as having mixed.`);
  }
}

// Changes whenever the page's files change, so open pages can reload after a deploy.
const version = sha256(['index.html', 'app.js', 'sra.js', 'backup.js', 'style.css']
  .map((f) => fs.readFileSync(path.join(__dirname, 'public', f), 'utf8')).join('\n')).slice(0, 12);

function loadState() {
  const draw = db.prepare('SELECT deck, shuffle_step FROM draw WHERE id = 1').get();
  const joined = db.prepare('SELECT name FROM players ORDER BY joined_at').all().map((r) => r.name);
  const shuffled = db.prepare('SELECT name FROM shuffles ORDER BY step').all().map((r) => r.name);
  const unlockRows = db.prepare('SELECT card, by_name FROM unlocks').all();
  const unlocks = Array.from({ length: N }, () => []);
  for (const r of unlockRows) unlocks[r.card].push(r.by_name);

  let phase;
  if (joined.length < N) phase = 'join';
  else if (draw.shuffle_step < N) phase = 'shuffle';
  else if (unlocks.some((u) => u.length < N - 1)) phase = 'unlock';
  else phase = 'done';

  return { deck: JSON.parse(draw.deck), shuffleStep: draw.shuffle_step, shuffled, joined, unlocks, phase };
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
    version,
    shuffleStep: s.shuffleStep,
    shuffled: s.shuffled, // who has mixed, in the order they did
    // For pages still running the script from before any-order mixing, which show their
    // "Mix the envelopes" button only when shuffleTurn is them: tell each person who hasn't
    // mixed that it's their turn, so their old button works without a refresh.
    shuffleTurn: s.phase !== 'shuffle' ? null
      : me && !s.shuffled.includes(me) ? me
      : names.find((n) => !s.shuffled.includes(n)),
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
  const { name, token, backup } = req.body || {};
  if (!names.includes(name)) return res.status(400).json({ error: 'Unknown name' });
  if (typeof token !== 'string' || token.length < 32) return res.status(400).json({ error: 'Bad token' });
  if (typeof backup !== 'string' || backup.length > 4096) return res.status(400).json({ error: 'Bad backup' });
  if (loadState().phase !== 'join') return res.status(409).json({ error: 'Joining is closed' });
  try {
    db.prepare('INSERT INTO players (name, token_hash, backup) VALUES (?, ?, ?)').run(name, sha256(token), backup);
  } catch {
    return res.status(409).json({ error: `${name} already joined` });
  }
  res.json(publicState({ get: () => `Bearer ${token}` }));
});

// Anyone can fetch the sealed backup; it's useless without the passphrase.
app.get('/api/backup/:name', (req, res) => {
  const row = db.prepare('SELECT backup FROM players WHERE name = ?').get(req.params.name);
  if (!row) return res.status(404).json({ error: 'No backup for that name' });
  res.json({ backup: row.backup });
});

// Anyone who hasn't mixed can take the next turn, in any order. `step` must match the current
// step, so two phones mixing at once can't overwrite each other: the second gets 409 and retries
// on the new deck.
app.post('/api/shuffle', (req, res) => {
  const me = whoAmI(req);
  if (!me) return res.status(401).json({ error: 'Not joined' });
  const { step, deck } = req.body || {};
  const tx = db.transaction(() => {
    const s = loadState();
    if (s.phase !== 'shuffle') return [409, { error: 'Not in shuffle phase' }];
    if (s.shuffled.includes(me)) return [409, { error: 'You already mixed' }];
    if (step !== s.shuffleStep) return [409, { error: 'Someone else just mixed. Wait a few seconds, then tap again (or refresh the page).' }];
    if (!Array.isArray(deck) || deck.length !== N || !deck.every(isValidCard) || new Set(deck).size !== N) {
      return [400, { error: 'Bad deck' }];
    }
    db.prepare('INSERT INTO shuffles (name, step) VALUES (?, ?)').run(me, s.shuffleStep);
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
