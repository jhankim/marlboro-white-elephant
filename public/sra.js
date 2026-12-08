// SRA commutative encryption over the RFC 3526 2048-bit MODP group (safe prime p = 2q + 1).
// Cards are quadratic residues, so they live in the order-q subgroup and keys are taken mod q.
// Shared by the browser client, the server (initial deck) and the test script.

export const P = BigInt(
  '0xFFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF'
);
export const Q = (P - 1n) / 2n;

export function modPow(base, exp, mod) {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return result;
}

function modInverse(a, m) {
  let [oldR, r] = [a % m, m];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const quot = oldR / r;
    [oldR, r] = [r, oldR - quot * r];
    [oldS, s] = [s, oldS - quot * s];
  }
  if (oldR !== 1n) throw new Error('not invertible');
  return ((oldS % m) + m) % m;
}

function randomBigInt(bytes) {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return BigInt('0x' + [...buf].map((b) => b.toString(16).padStart(2, '0')).join(''));
}

// Secret exponent e in [2, q-1] and its inverse d mod q. q is prime, so any such e works.
export function generateKey() {
  const e = (randomBigInt(64) % (Q - 2n)) + 2n;
  return { e: e.toString(16), d: modInverse(e, Q).toString(16) };
}

export const toHex = (n) => n.toString(16);
export const fromHex = (h) => BigInt('0x' + h);

// Each card gets a unique plaintext even when two budgets match, otherwise equal
// ciphertexts would reveal which seat holds the odd budget.
export function encodeCard(budget, index) {
  const k = BigInt(budget) * 10n + BigInt(index) + 2n;
  return (k * k) % P;
}

export function initialDeck(budgets) {
  return budgets.map((b, i) => toHex(encodeCard(b, i)));
}

export function decodeCard(valueHex, budgets) {
  const v = fromHex(valueHex);
  for (let i = 0; i < budgets.length; i++) {
    if (encodeCard(budgets[i], i) === v) return budgets[i];
  }
  return null;
}

export function applyKey(hexValue, keyHex) {
  return toHex(modPow(fromHex(hexValue), fromHex(keyHex), P));
}

export function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const buf = new Uint32Array(1);
    let j;
    // rejection sampling to avoid modulo bias
    const limit = Math.floor(0x100000000 / (i + 1)) * (i + 1);
    do { globalThis.crypto.getRandomValues(buf); } while (buf[0] >= limit);
    j = buf[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Lock every card with e, then reshuffle.
export function lockAndShuffle(deck, eHex) {
  return shuffle(deck.map((c) => applyKey(c, eHex)));
}

export function isValidCard(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{1,512}$/.test(hex)) return false;
  const v = fromHex(hex);
  return v > 1n && v < P;
}
