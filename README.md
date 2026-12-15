# budget-draw

A secret budget draw for a white elephant game. Each person ends up with one budget from the pool, and nobody can see who got which amount. That includes whoever runs the server.

## How it works (the simple version)

Picture each budget written on a slip of paper and sealed in its own envelope. There is one envelope per person.

**Step 1: Join.** You pick your name and a passphrase. Your phone makes you a personal seal that only you can break. The passphrase is a spare copy of it, so you can sign back in if you switch phones.

**Step 2: Mix the envelopes.** One at a time, each person adds their own seal to every envelope and mixes them up. Nobody has to wait for a particular person: your phone does it on its own the next time you open the page, whenever the envelopes are free. After everyone has had a turn, every envelope carries everyone's seal, and nobody knows which envelope holds which budget. Not even the last person to mix, because nobody can see inside.

**Step 3: Open the envelopes.** Envelope 1 goes to the first person, envelope 2 to the second, and so on. Your phone breaks your seal on everyone else's envelope, and it does this on its own whenever you open the page. These are special seals: they come off in any order. So if you're waiting on someone, remind them to open the app.

**Reveal.** Once everyone else has broken their seal on your envelope, only yours is left. Your phone breaks it, and only you see your budget.

The server is like a table where the envelopes sit between turns. It can't break any seal, so it can't look inside either.

## Under the hood

The seals are SRA "mental poker" encryption: each player raises every card (envelope) to their secret exponent modulo a large prime, and these layers can be removed in any order. Each player's key lives in the browser's localStorage. The server stores a copy of it encrypted with the player's passphrase (PBKDF2, then AES-GCM).

Players shuffle one at a time, in whatever order they open the page; the order doesn't affect secrecy. The server takes a shuffle only if it was made from the current deck, so two phones shuffling at once can't overwrite each other. Card `i` belongs to `names[i]`. Each card is encoded as `(budget*10 + index + 2)^2 mod p` in the RFC 3526 2048-bit group. Every card has a different value even when two budgets match, and each value is a quadratic residue, which closes the residuosity leak in plain SRA.

## Configure

The real names and amounts go in environment variables, so they never land in this repo:

| Variable | Example | Overrides |
|---|---|---|
| `DRAW_NAMES` | `Alex,Sam,Jordan` | `names` |
| `DRAW_BUDGETS` | `50,35,35` | `budgets` |
| `DRAW_BUY_IN` | `40` | `buyIn` |
| `DRAW_TITLE` | `Office white elephant` | `title` |

Names and budgets are comma-separated. Any variable that isn't set falls back to `config.json`, which holds placeholders:

```json
{
  "title": "Holiday budget draw",
  "names": ["Person 1", "Person 2", "Person 3", "Person 4", "Person 5", "Person 6"],
  "buyIn": 40,
  "budgets": [90, 30, 30, 30, 30, 30]
}
```

Give `budgets` one amount per name. Their order doesn't matter. `buyIn` is optional. When it is set, the server refuses to start unless the budgets add up to `buyIn` times the number of people. The join screen shows the buy-in, the pool, and a jackpot when one budget is the single highest.

Changing the names or budgets (in the environment or `config.json`) after the draw has started resets it when the server restarts: everyone joins again, and the server logs that it did so. The cards are built from those values, so a draw dealt under the old ones could not be revealed. Changing `title` or `buyIn` alone keeps the draw.

On Fly.io, set them as secrets so they stay out of `fly.toml` too:

```sh
fly secrets set DRAW_NAMES="Alex,Sam,Jordan" DRAW_BUDGETS="50,35,35" DRAW_BUY_IN=40
```

For local runs, put the same lines in a `.env` file (`DRAW_NAMES=Alex,Sam,Jordan` and so on). `npm run dev` loads it, and git and Docker ignore it.

## Run locally

```sh
npm install
npm test        # full draw for everyone in config.json, against a temp DB
npm run dev     # http://localhost:8080
```

## Deploy to Fly.io

```sh
fly launch --no-deploy            # pick a unique app name; keep the existing fly.toml
fly volumes create draw_data --size 1 --region ewr
fly secrets set ADMIN_SECRET=$(openssl rand -hex 16)
fly deploy
```

Keep the app at a single machine, because SQLite lives on one volume.

## If someone loses their key

- **They remember their passphrase:** they choose "Joined on another phone? Sign back in" on any device.
- **They forgot it:** reset the draw and everyone joins again. The reset reveals nothing.

```sh
curl -X POST https://marlboro-white-elephant.fly.dev/api/admin/reset -H "x-admin-secret: $ADMIN_SECRET"
```

## Trust notes

- The server operator sees only ciphertext, the join order and the turn progress.
- The key backups are protected by each person's passphrase. Anyone can download a backup from `/api/backup/<name>` and guess passphrases on their own computer as fast as it allows, so a player who cracks another player's passphrase can learn that player's budget. The app requires at least 6 characters. Each guess costs 600,000 rounds of PBKDF2-SHA256, and one high-end gaming graphics card manages roughly 15,000 guesses a second. Trying every possible passphrase takes about:

  | Passphrase | Possibilities | Time on one graphics card |
  |---|---|---|
  | 6 lowercase letters | 3 × 10⁸ | ~6 hours |
  | 6 lowercase letters and digits | 2 × 10⁹ | ~2 days |
  | 6 characters of any kind | 7 × 10¹¹ | ~1.5 years |
  | 12 lowercase letters | 10¹⁷ | ~200,000 years |

  These are rough estimates. Ten rented graphics cards are ten times faster. Predictable choices fall much sooner, because attackers try them first: a word plus a number, or a name plus a birth year, can take minutes. A longer passphrase that isn't based on personal details is much safer.
- The operator serves the client JavaScript. If the group wants to check it, they can compare the files the app serves against this repo.
- A player who cheats by posting garbage can stall the draw but can't learn anyone else's budget.
