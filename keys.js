'use strict';
/* Keys, codes, hashes. Everything secret is random from crypto and only ever stored as a hash. */
const crypto = require('crypto');

/* Crockford base32: no I, L, O or U, so keys are easy to read out and type. 32 symbols = exactly 5 bits each. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_SHAPE = { PD: 25, PE: 30 }; // director key: 125 bits, engineer key: 150 bits

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function randomSymbols(n) {
  const bytes = crypto.randomBytes(n);
  let s = '';
  for (const b of bytes) s += ALPHABET[b & 31]; // 256 is a multiple of 32, so no bias
  return s;
}

function group(s, size) {
  return s.match(new RegExp('.{1,' + size + '}', 'g')).join('-');
}

function newKey(prefix) {
  return prefix + '-' + group(randomSymbols(KEY_SHAPE[prefix]), 5);
}

/* Returns the cleaned-up key (no dashes or spaces, capitals, look-alike letters fixed) or null if it cannot be a key. */
function normalizeKey(raw, prefix) {
  if (typeof raw !== 'string' || raw.length > 80) return null;
  let s = raw.toUpperCase().replace(/[\s-]/g, '');
  if (!s.startsWith(prefix)) return null;
  s = s.slice(prefix.length).replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== KEY_SHAPE[prefix]) return null;
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  return prefix + s;
}

/* Keys are long and random, so a plain hash is enough (nobody can guess one, even from a leaked database). */
function hashKey(raw, prefix) {
  const k = normalizeKey(raw, prefix);
  return k ? sha256('pasel-key-v1:' + k) : null;
}

/* A short, non-reversible tag of a stored key hash, written to the audit log so a swapped key is noticed. */
function fingerprint(keyHash) {
  return sha256('fp:' + keyHash).slice(0, 16);
}

function sixDigitCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function token() {
  return crypto.randomBytes(32).toString('base64url');
}

/* Stable text for hashing: keys in sorted order, so the same data always gives the same hash. */
function canon(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}

module.exports = { ALPHABET, sha256, hmac, safeEqual, newKey, normalizeKey, hashKey, fingerprint, sixDigitCode, token, canon };
