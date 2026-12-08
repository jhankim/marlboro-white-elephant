# budget-draw

A secret budget draw for a white elephant game. Each person ends up with one budget from the pool, and nobody can see who got which amount. That includes whoever runs the server.

The cards are dealt with SRA "mental poker." Every player puts their own layer of encryption on the deck and shuffles it, so no single player knows the final order. Then everyone removes their layer from the other players' cards. Each person removes the last layer from their own card in their browser. The server only stores and relays ciphertext.

## How it works

1. **Join:** each person picks their name and sets a passphrase of at least 6 characters. Their browser generates a secret key and keeps it in localStorage. The server stores a copy of the key encrypted with the passphrase (PBKDF2 then AES-GCM), so a lost phone doesn't stall the draw.
   - **Log in:** on another device, a player picks their name and enters their passphrase. The browser derives a login key from the passphrase with its own salt, and the server checks it against a stored hash before handing over the encrypted key copy. After 5 wrong passphrases, that name is locked out for 15 minutes. The browser then decrypts the copy itself. The login key can't decrypt it.
2. **Round 1, shuffle:** players take turns in the order listed in `config.json`. On each turn, the browser locks every card with the player's key and reshuffles.
3. **Round 2, unlock:** whenever a player opens the page, it removes their layer from everyone else's card. Order doesn't matter, because the encryption is commutative.
4. **Reveal:** once the other 5 players have unlocked a card, its owner removes the last layer on their own device and sees their budget.

Card `i` belongs to `names[i]`. Each card is encoded as `(budget*10 + index + 2)^2 mod p` in the RFC 3526 2048-bit group. Every card has a different value even when two budgets match, and each value is a quadratic residue, which closes the residuosity leak in plain SRA.

## Configure

Edit `config.json`:

```json
{
  "title": "Holiday budget draw",
  "names": ["Person 1", "Person 2", "Person 3", "Person 4", "Person 5", "Person 6"],
  "buyIn": 40,
  "budgets": [90, 30, 30, 30, 30, 30]
}
```

Give `budgets` one amount per name. Their order doesn't matter. `buyIn` is optional. When it is set, the server refuses to start unless the budgets add up to `buyIn` times the number of people. The join screen shows the buy-in, the pool, and a jackpot when one budget is the single highest.

Changing `names` or `budgets` after the draw has started resets it when the server restarts: everyone joins again, and the server logs that it did so. The cards are built from those values, so a draw dealt under the old ones could not be revealed. Changing `title` or `buyIn` alone keeps the draw.

## Run locally

```sh
npm install
npm test        # full 6-player draw against a temp DB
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

- **They remember their passphrase:** they choose "Already joined? Log in" on any device.
- **They forgot it:** reset the draw and everyone joins again. The reset reveals nothing.

```sh
curl -X POST https://<app>.fly.dev/api/admin/reset -H "x-admin-secret: $ADMIN_SECRET"
```

## Trust notes

- The server operator sees only ciphertext, the join order and the turn progress.
- The key backups are protected by each person's passphrase. Other players can only guess passphrases through the login, which allows 5 tries per name every 15 minutes. Whoever holds the database can guess offline with no limit, and a 6-character passphrase can be cracked that way in hours to days. Longer passphrases make this much harder.
- Someone who knows another player's name can lock that player out of logging in for 15 minutes by entering wrong passphrases. It doesn't affect a device that is already logged in.
- Players who joined before logins existed can't log in. The organizer has to reset the draw so everyone rejoins.
- The operator serves the client JavaScript. If the group wants to check it, they can compare the files the app serves against this repo.
- A player who cheats by posting garbage can stall the draw but can't learn anyone else's budget.
