'use strict';
// The single dashboard account, created once on first visit. Stored in DATA_DIR/login.json
// as a salted scrypt hash. Delete that file to reset the login.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR } = require('./db');

const FILE = path.join(DATA_DIR, 'login.json');

let account = null;
try {
  account = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') console.error(`Could not read ${FILE}: ${err.message}`);
}

// scrypt is slow on purpose, and the dashboard polls every few seconds, so remember the
// last credentials that checked out (as a hash, in memory only).
let verified = null;

function digest(user, pass) {
  return crypto.createHash('sha256').update(`${user}\0${pass}`).digest();
}

function exists() {
  return account !== null;
}

function create(user, pass) {
  if (account) throw new Error('An account already exists');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pass, salt, 64).toString('hex');
  const next = { user, salt, hash, createdAt: Date.now() };
  // 'wx' fails if the file appeared meanwhile, so two setups can never both win.
  fs.writeFileSync(FILE, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
  account = next;
}

function verify(user, pass) {
  if (!account) return false;
  const d = digest(user, pass);
  if (verified && crypto.timingSafeEqual(d, verified)) return true;
  const userOk = crypto.timingSafeEqual(crypto.createHash('sha256').update(user).digest(), crypto.createHash('sha256').update(account.user).digest());
  const passOk = crypto.timingSafeEqual(crypto.scryptSync(pass, account.salt, 64), Buffer.from(account.hash, 'hex'));
  if (userOk && passOk) verified = d;
  return userOk && passOk;
}

module.exports = { exists, create, verify, FILE };
