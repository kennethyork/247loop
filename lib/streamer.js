'use strict';
// Runs one ffmpeg process per live stream. Each one loops its playlist forever
// and is restarted automatically (with backoff) if it crashes or the
// connection drops.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const db = require('./db');
const media = require('./media');

const MAX_LOG_LINES = 200;
const runtime = new Map(); // stream id -> runtime state (not persisted)

function rt(id) {
  if (!runtime.has(id)) {
    runtime.set(id, { proc: null, status: 'stopped', startedAt: null, liveSince: null, stats: {}, logs: [], backoff: 0, retryTimer: null, retryAt: null, restartNow: false, lastError: null });
  }
  return runtime.get(id);
}

function findStream(id) {
  return db.data.streams.find((s) => s.id === id);
}

function log(r, stream, line) {
  if (stream?.streamKey) line = line.split(stream.streamKey).join('****');
  r.logs.push(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
  if (r.logs.length > MAX_LOG_LINES) r.logs.splice(0, r.logs.length - MAX_LOG_LINES);
}

function playableVideos(stream) {
  const profile = media.currentProfile();
  return stream.videoIds
    .map((id) => db.data.videos.find((v) => v.id === id))
    .filter((v) => v && v.status === 'ready' && v.profile === profile);
}

function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function writePlaylist(stream, videos) {
  // For shuffle, write many shuffled passes so the order keeps changing even
  // though ffmpeg loops the list file as a whole.
  const order = stream.shuffle ? Array.from({ length: 20 }, () => shuffled(videos)).flat() : videos;
  const lines = ['ffconcat version 1.0'];
  for (const v of order) {
    const file = path.join(db.DIRS.media, v.file).replace(/\\/g, '/').replace(/'/g, "'\\''");
    lines.push(`file '${file}'`);
  }
  const listFile = path.join(db.DIRS.playlists, `${stream.id}.txt`);
  fs.writeFileSync(listFile, lines.join('\n') + '\n');
  return listFile;
}

function fail(stream, r, message) {
  r.status = 'error';
  r.lastError = message;
  log(r, stream, `ERROR: ${message}`);
  stream.enabled = false;
  db.save();
}

function launch(id) {
  const stream = findStream(id);
  const r = rt(id);
  clearTimeout(r.retryTimer);
  r.retryTimer = null;
  r.retryAt = null;
  if (!stream || !stream.enabled || r.proc) return;

  if (!stream.rtmpUrl || !stream.streamKey) return fail(stream, r, 'Set the server URL and stream key first.');
  const videos = playableVideos(stream);
  if (videos.length === 0) return fail(stream, r, 'The playlist has no ready videos.');

  const listFile = writePlaylist(stream, videos);
  const target = `${stream.rtmpUrl.trim().replace(/\/+$/, '')}/${stream.streamKey.trim()}`;
  const args = [
    '-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1',
    '-re', '-stream_loop', '-1', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-map', '0:v', '-map', '0:a', '-c', 'copy',
    '-f', 'flv', '-flvflags', 'no_duration_filesize', target,
  ];

  const proc = spawn(media.FFMPEG, args, { windowsHide: true });
  r.proc = proc;
  r.status = 'starting';
  r.startedAt = Date.now();
  r.liveSince = null;
  r.stats = {};
  r.lastError = null;
  log(r, stream, `Starting stream with ${videos.length} video(s)${stream.shuffle ? ' (shuffled)' : ''}...`);

  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk;
    const lines = outBuf.split('\n');
    outBuf = lines.pop();
    for (const line of lines) {
      const [key, value] = line.trim().split('=');
      if (key === 'bitrate' || key === 'speed' || key === 'total_size') r.stats[key] = value;
      if (key === 'progress' && value === 'continue' && r.status !== 'live') {
        r.status = 'live';
        r.liveSince = Date.now();
        log(r, stream, 'Connected - stream is live.');
      }
    }
  });

  let errBuf = '';
  proc.stderr.on('data', (chunk) => {
    errBuf += chunk;
    const lines = errBuf.split(/\r?\n/);
    errBuf = lines.pop();
    for (const line of lines) {
      if (line.trim()) {
        log(r, stream, line.trim());
        r.lastError = line.trim();
      }
    }
  });

  proc.on('error', (err) => log(r, stream, `Could not start ffmpeg: ${err.message}`));

  proc.on('close', (code) => {
    r.proc = null;
    const s = findStream(id);
    if (r.restartNow && s?.enabled) {
      r.restartNow = false;
      log(r, s, 'Restarting to apply changes...');
      return launch(id);
    }
    if (!s || !s.enabled) {
      r.status = 'stopped';
      r.liveSince = null;
      if (s) log(r, s, 'Stream stopped.');
      return;
    }
    // Unexpected exit: retry with exponential backoff (5s, 10s, 20s ... 60s).
    if (Date.now() - r.startedAt > 60_000) r.backoff = 0;
    r.backoff = Math.min(r.backoff ? r.backoff * 2 : 5, 60);
    r.status = 'retrying';
    r.liveSince = null;
    r.retryAt = Date.now() + r.backoff * 1000;
    log(r, s, `ffmpeg exited (code ${code}). Reconnecting in ${r.backoff}s...`);
    r.retryTimer = setTimeout(() => launch(id), r.backoff * 1000);
  });
}

function stopProc(r) {
  if (!r.proc) return;
  const proc = r.proc;
  try { proc.stdin.write('q'); } catch {}
  setTimeout(() => { if (r.proc === proc) proc.kill(); }, 3000);
}

function start(id) {
  const stream = findStream(id);
  if (!stream) return;
  stream.enabled = true;
  db.save();
  rt(id).backoff = 0;
  launch(id);
}

function stop(id) {
  const stream = findStream(id);
  const r = rt(id);
  if (stream) {
    stream.enabled = false;
    db.save();
  }
  clearTimeout(r.retryTimer);
  r.retryTimer = null;
  r.retryAt = null;
  r.restartNow = false;
  if (r.proc) {
    r.status = 'stopping';
    stopProc(r);
  } else {
    r.status = 'stopped';
  }
}

// Apply edited settings/playlist to a stream that is currently running.
function restartIfRunning(id) {
  const r = rt(id);
  if (r.proc) {
    r.restartNow = true;
    stopProc(r);
  } else if (r.retryTimer) {
    launch(id);
  }
}

function remove(id) {
  stop(id);
  const r = rt(id);
  if (r.proc) r.proc.kill();
  runtime.delete(id);
  fs.rmSync(path.join(db.DIRS.playlists, `${id}.txt`), { force: true });
}

function status(id) {
  const r = rt(id);
  return { status: r.status, liveSince: r.liveSince, retryAt: r.retryAt, stats: r.stats, lastError: r.lastError };
}

function logs(id) {
  return rt(id).logs;
}

// Bring back every stream that was running when the app last shut down.
function resumeAll() {
  for (const s of db.data.streams) if (s.enabled) launch(s.id);
}

function shutdown() {
  for (const r of runtime.values()) {
    clearTimeout(r.retryTimer);
    if (r.proc) r.proc.kill();
  }
}

module.exports = { start, stop, restartIfRunning, remove, status, logs, resumeAll, shutdown, playableVideos };
