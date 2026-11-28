'use strict';
// 247loop: a free, self-hosted 24/7 video looper for YouTube, Twitch, Kick, Facebook
// and any RTMP server. No dependencies besides Node.js and ffmpeg.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const db = require('./lib/db');
const media = require('./lib/media');
const streamer = require('./lib/streamer');
const account = require('./lib/account');

// PASSWORD (+ LOGIN_USER) is optional. Without it, the single account is created on first
// visit and stored in the data folder.
// Not USERNAME: Windows already sets that to your Windows account name.
const LOGIN_USER = process.env.LOGIN_USER || 'admin';
const PASSWORD = process.env.PASSWORD || '';
const PORT = Number(process.env.PORT) || 8247;
// Until there's a login, only listen on this computer unless HOST says otherwise.
const HOST = process.env.HOST || (PASSWORD || account.exists() ? '0.0.0.0' : '127.0.0.1');
const PUBLIC_DIR = path.join(__dirname, 'public');
// Proves the person creating the account can read the server log, so a stranger who finds
// the site first can't claim it.
const SETUP_CODE = crypto.randomBytes(5).toString('hex').toUpperCase();
const SETUP_FILES = new Set(['/setup.html', '/setup.js', '/style.css']);
const MIN_PASSWORD = 12;

if (PASSWORD && PASSWORD.length < MIN_PASSWORD) {
  console.warn('Warning: your PASSWORD is short. Use at least 12 characters on a server others can reach.');
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failures = new Map(); // ip -> { count, until }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' };

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

class HttpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// The visitor's real address. Behind a reverse proxy on the same machine (CloudPanel, nginx,
// Caddy) every request comes from 127.0.0.1, so trust the proxy's headers only in that case.
function clientIp(req) {
  const addr = req.socket.remoteAddress || '';
  if (!isLoopback(addr)) return addr;
  const real = req.headers['x-real-ip'];
  if (real) return String(real).trim();
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return forwarded.length ? forwarded[forwarded.length - 1] : addr;
}

// True if the request came straight from a browser on this computer, not through a proxy
// or a DNS-rebinding page that only pretends to be local.
function isDirectLocal(req) {
  if (!isLoopback(req.socket.remoteAddress || '')) return false;
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return false;
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  return LOCAL_HOSTS.has(host);
}

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function isLocked(ip) {
  const entry = failures.get(ip);
  return Boolean(entry && entry.until > Date.now());
}

// Counts a wrong login or setup code. Returns 'locked' once the IP hits the limit, else 'wrong'.
function recordFailure(ip) {
  const entry = failures.get(ip);
  const count = (entry ? entry.count : 0) + 1;
  const locked = count >= MAX_FAILURES;
  failures.set(ip, { count: locked ? 0 : count, until: locked ? Date.now() + LOCKOUT_MS : 0, seen: Date.now() });
  if (locked) console.warn(`Too many wrong attempts from ${ip}; blocked for ${LOCKOUT_MS / 60000} minutes.`);
  return locked ? 'locked' : 'wrong';
}

function needsSetup() {
  return !PASSWORD && !account.exists();
}

// Returns 'ok', 'missing' (no credentials sent yet), 'wrong', 'locked' or 'setup' (no account yet).
function checkAuth(req) {
  if (needsSetup()) return isDirectLocal(req) ? 'ok' : 'setup';
  const ip = clientIp(req);
  if (isLocked(ip)) return 'locked';
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic' || !encoded) return 'missing';
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  const user = sep < 0 ? decoded : decoded.slice(0, sep);
  const pass = sep < 0 ? '' : decoded.slice(sep + 1);
  let ok;
  if (PASSWORD) {
    // Evaluate both so a wrong username takes as long as a wrong password.
    const userOk = sameSecret(user, LOGIN_USER);
    const passOk = sameSecret(pass, PASSWORD);
    ok = userOk && passOk;
  } else {
    ok = account.verify(user, pass);
  }
  if (ok) {
    failures.delete(ip);
    return 'ok';
  }
  return recordFailure(ip);
}

// Creates the one and only account. Visitors from another device must give the setup code.
async function setupAccount(req, res, needCode) {
  if (!needsSetup()) throw new HttpError(409, 'The account has already been created. Sign-up is closed.');
  const ip = clientIp(req);
  if (isLocked(ip)) throw new HttpError(429, 'Too many wrong codes. Try again in 15 minutes.');
  const body = await readJson(req);
  if (needCode && !sameSecret(String(body.code ?? '').trim().toUpperCase(), SETUP_CODE)) {
    const locked = recordFailure(ip) === 'locked';
    throw new HttpError(locked ? 429 : 403, locked ? 'Too many wrong codes. Try again in 15 minutes.' : 'Wrong setup code.');
  }
  const user = String(body.user ?? '').trim();
  const pass = String(body.password ?? '');
  if (!user || user.length > 64 || user.includes(':')) throw new HttpError(400, 'Pick a username (up to 64 characters, no ":").');
  if (pass.length < MIN_PASSWORD) throw new HttpError(400, `Use a password of at least ${MIN_PASSWORD} characters.`);
  if (pass.length > 1024) throw new HttpError(400, 'That password is too long.');
  try {
    account.create(user, pass);
  } catch {
    throw new HttpError(409, 'The account has already been created. Sign-up is closed.');
  }
  failures.delete(ip);
  console.log(`Login "${user}" created. Sign-up is now closed. To reset it, delete ${account.FILE} and restart.`);
  send(res, 201, { ok: true });
}

// What a visitor from another device can reach before the account exists: the setup page.
async function routeSetup(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/api/setup' && req.method === 'POST') return setupAccount(req, res, true);
  if (pathname.startsWith('/api/')) throw new HttpError(403, 'Create the account first.');
  if (SETUP_FILES.has(pathname)) return serveFile(res, path.join(PUBLIC_DIR, pathname));
  res.writeHead(302, { Location: '/setup.html' });
  res.end();
}

// Forget old failed attempts so the map can't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of failures) if (e.until < now && now - e.seen > LOCKOUT_MS) failures.delete(ip);
}, 60_000).unref();

function serveFile(res, file) {
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': stat.size });
    fs.createReadStream(file).pipe(res);
  });
}

// --- views -----------------------------------------------------------------

function videoView(v) {
  const { original, ...rest } = v;
  return { ...rest, outdated: v.status === 'ready' && v.profile !== media.currentProfile() };
}

function streamView(s) {
  return { ...s, ...streamer.status(s.id), playable: streamer.playableVideos(s).length };
}

function stateView() {
  return {
    settings: db.data.settings,
    profiles: Object.fromEntries(Object.entries(media.PROFILES).map(([k, p]) => [k, p.label])),
    videos: db.data.videos.map(videoView),
    streams: db.data.streams.map(streamView),
  };
}

// --- handlers --------------------------------------------------------------

const STREAM_FIELDS = ['name', 'platform', 'rtmpUrl', 'streamKey', 'videoIds', 'shuffle'];

function applyStreamFields(stream, body) {
  for (const key of STREAM_FIELDS) {
    if (!(key in body)) continue;
    if (key === 'videoIds') {
      if (!Array.isArray(body.videoIds)) throw new HttpError(400, 'videoIds must be an array');
      stream.videoIds = body.videoIds.filter((id) => db.data.videos.some((v) => v.id === id));
    } else if (key === 'shuffle') {
      stream.shuffle = Boolean(body.shuffle);
    } else {
      stream[key] = String(body[key] ?? '').slice(0, 500);
    }
  }
}

async function uploadVideo(req, res, url) {
  const name = (url.searchParams.get('name') || 'video').slice(0, 200);
  let ext = path.extname(name).toLowerCase();
  if (!/^\.[a-z0-9]{1,8}$/.test(ext)) ext = '.bin';
  const id = newId();
  const original = id + ext;
  const dest = path.join(db.DIRS.uploads, original);
  try {
    await pipeline(req, fs.createWriteStream(dest));
  } catch (err) {
    fs.rmSync(dest, { force: true });
    throw new HttpError(500, `Upload failed: ${err.message}`);
  }
  const video = {
    id,
    name: path.basename(name, path.extname(name)) || 'video',
    original,
    size: fs.statSync(dest).size,
    status: 'queued',
    progress: 0,
    duration: 0,
    createdAt: Date.now(),
  };
  db.data.videos.push(video);
  media.enqueue(id);
  send(res, 201, videoView(video));
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method;

  if (parts[0] !== 'api') {
    if (parts[0] === 'thumbs' && /^[a-f0-9]+\.jpg$/.test(parts[1] || '')) {
      return serveFile(res, path.join(db.DIRS.thumbs, parts[1]));
    }
    const file = path.normalize(path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, { error: 'Not found' });
    return serveFile(res, file);
  }

  const [, resource, id, action] = parts;

  if (resource === 'state' && method === 'GET') return send(res, 200, stateView());

  // Reached only from this computer before the account exists, so no setup code needed.
  if (resource === 'setup' && method === 'POST') return setupAccount(req, res, false);

  if (resource === 'settings' && method === 'PUT') {
    const body = await readJson(req);
    if (body.profile && !media.PROFILES[body.profile]) throw new HttpError(400, 'Unknown quality profile');
    if (body.profile) db.data.settings.profile = body.profile;
    db.save();
    return send(res, 200, db.data.settings);
  }

  if (resource === 'videos') {
    if (!id && method === 'PUT') return uploadVideo(req, res, url);
    if (id === 'reprocess' && method === 'POST') {
      for (const v of db.data.videos) if (v.status === 'error' || (v.status === 'ready' && v.profile !== media.currentProfile())) media.enqueue(v.id);
      return send(res, 200, { ok: true });
    }
    const video = db.data.videos.find((v) => v.id === id);
    if (!video) throw new HttpError(404, 'Video not found');
    if (method === 'PATCH') {
      const body = await readJson(req);
      if (typeof body.name === 'string' && body.name.trim()) video.name = body.name.trim().slice(0, 200);
      db.save();
      return send(res, 200, videoView(video));
    }
    if (method === 'DELETE') {
      media.cancel(id);
      media.removeFiles(video);
      db.data.videos.splice(db.data.videos.indexOf(video), 1);
      for (const s of db.data.streams) {
        if (s.videoIds.includes(id)) {
          s.videoIds = s.videoIds.filter((x) => x !== id);
          streamer.restartIfRunning(s.id);
        }
      }
      db.save();
      return send(res, 200, { ok: true });
    }
  }

  if (resource === 'streams') {
    if (!id && method === 'POST') {
      const stream = { id: newId(), name: 'My 24/7 stream', platform: 'youtube', rtmpUrl: 'rtmp://a.rtmp.youtube.com/live2', streamKey: '', videoIds: [], shuffle: false, enabled: false };
      applyStreamFields(stream, await readJson(req));
      db.data.streams.push(stream);
      db.save();
      return send(res, 201, streamView(stream));
    }
    const stream = db.data.streams.find((s) => s.id === id);
    if (!stream) throw new HttpError(404, 'Stream not found');
    if (!action && method === 'PATCH') {
      applyStreamFields(stream, await readJson(req));
      db.save();
      streamer.restartIfRunning(id);
      return send(res, 200, streamView(stream));
    }
    if (!action && method === 'DELETE') {
      streamer.remove(id);
      db.data.streams.splice(db.data.streams.indexOf(stream), 1);
      db.save();
      return send(res, 200, { ok: true });
    }
    if (action === 'start' && method === 'POST') {
      streamer.start(id);
      return send(res, 200, streamView(stream));
    }
    if (action === 'stop' && method === 'POST') {
      streamer.stop(id);
      return send(res, 200, streamView(stream));
    }
    if (action === 'logs' && method === 'GET') return send(res, 200, { logs: streamer.logs(id) });
  }

  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  const auth = checkAuth(req);
  if (auth === 'locked') {
    res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(LOCKOUT_MS / 1000) });
    return res.end('Too many wrong logins. Try again in 15 minutes.');
  }
  if (auth !== 'ok' && auth !== 'setup') {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="247loop", charset="UTF-8"' });
    return res.end('Login required');
  }
  try {
    await (auth === 'setup' ? routeSetup(req, res) : route(req, res));
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    if (!res.headersSent) send(res, err.code && Number.isInteger(err.code) ? err.code : 500, { error: err.message });
  }
});

server.requestTimeout = 0; // allow large, slow uploads

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`247loop running at http://${shown}:${PORT}`);
  console.log(`Data folder: ${db.DATA_DIR}`);
  if (PASSWORD) {
    console.log(`Login: ${LOGIN_USER} + the PASSWORD you set.`);
  } else if (account.exists()) {
    console.log('Login: the account you created. Sign-up is closed.');
  } else {
    console.log(`No login yet. Open the site to create one. Setup code (only needed from another device): ${SETUP_CODE}`);
  }
  media.resumeQueue();
  streamer.resumeAll();
});

function shutdown() {
  console.log('Shutting down...');
  streamer.shutdown();
  media.shutdown();
  db.flush();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
