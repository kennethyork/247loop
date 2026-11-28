'use strict';
// Video processing. Every upload is converted once into the same format
// (resolution, fps, codecs, keyframe interval). Because all files match, the
// live stream can use `-c copy` and costs almost no CPU, so it runs fine on a
// tiny free VPS or an old laptop.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const db = require('./db');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

const PROFILES = {
  '480p': { label: '480p 30fps (~1.6 Mbps)', w: 854, h: 480, fps: 30, vb: 1500, ab: 128 },
  '720p': { label: '720p 30fps (~3.2 Mbps)', w: 1280, h: 720, fps: 30, vb: 3000, ab: 160 },
  '1080p': { label: '1080p 30fps (~6.2 Mbps)', w: 1920, h: 1080, fps: 30, vb: 6000, ab: 160 },
};

function currentProfile() {
  return PROFILES[db.data.settings.profile] ? db.data.settings.profile : '720p';
}

// Runs a command and resolves with its stdout. The child process is exposed as
// `promise.proc` so callers can kill it.
function run(cmd, args, onStdout) {
  let proc;
  const promise = new Promise((resolve, reject) => {
    proc = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let err = '';
    proc.stdout.on('data', (chunk) => {
      out += chunk;
      if (onStdout) onStdout(chunk.toString());
    });
    proc.stderr.on('data', (chunk) => {
      err = (err + chunk).slice(-4000);
    });
    proc.on('error', (e) => reject(new Error(`Could not run ${cmd}: ${e.message}. Is ffmpeg installed and on PATH?`)));
    proc.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(lastLine(err) || `${cmd} exited with code ${code}`))));
  });
  promise.proc = proc;
  return promise;
}

function lastLine(text) {
  return text.trim().split(/\r?\n/).filter(Boolean).pop() || '';
}

async function probe(file) {
  const json = JSON.parse(await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]));
  const streams = json.streams || [];
  return {
    duration: Number(json.format?.duration) || 0,
    hasVideo: streams.some((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1),
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
  };
}

// --- processing queue (one job at a time) ---------------------------------

const queue = [];
let current = null; // { id, cancelled }

function findVideo(id) {
  return db.data.videos.find((v) => v.id === id);
}

function enqueue(id) {
  const video = findVideo(id);
  if (!video) return;
  if (current?.id !== id && !queue.includes(id)) queue.push(id);
  video.status = current?.id === id ? 'processing' : 'queued';
  video.progress = 0;
  video.error = null;
  db.save();
  next();
}

function cancel(id) {
  const i = queue.indexOf(id);
  if (i !== -1) queue.splice(i, 1);
  if (current?.id === id) {
    current.cancelled = true;
    current.proc?.kill();
  }
}

async function next() {
  if (current || queue.length === 0) return;
  const id = queue.shift();
  const video = findVideo(id);
  if (!video) return next();
  current = { id, cancelled: false, proc: null };
  const job = current;
  try {
    await processVideo(video, job);
  } catch (err) {
    if (!job.cancelled) {
      video.status = 'error';
      video.error = err.message;
      console.error(`Processing "${video.name}" failed: ${err.message}`);
    }
  }
  current = null;
  db.save();
  next();
}

async function processVideo(video, job) {
  video.status = 'processing';
  video.progress = 0;
  video.error = null;
  db.save();

  const src = path.join(db.DIRS.uploads, video.original);
  if (!fs.existsSync(src)) throw new Error('Original upload is missing');
  const info = await probe(src);
  if (job.cancelled) return;
  if (!info.hasVideo) throw new Error('No video track found in this file');
  video.duration = info.duration;

  const profileName = currentProfile();
  const p = PROFILES[profileName];
  const tmpOut = path.join(db.DIRS.media, `${video.id}.tmp.mp4`);
  const finalOut = path.join(db.DIRS.media, `${video.id}.mp4`);

  const args = ['-hide_banner', '-y', '-nostats', '-progress', 'pipe:1', '-i', src];
  if (!info.hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  args.push(
    '-map', '0:v:0', '-map', info.hasAudio ? '0:a:0' : '1:a:0',
    '-vf', `scale=${p.w}:${p.h}:force_original_aspect_ratio=decrease,pad=${p.w}:${p.h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${p.fps},format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high',
    '-g', String(p.fps * 2), '-keyint_min', String(p.fps * 2), '-sc_threshold', '0',
    '-b:v', `${p.vb}k`, '-maxrate', `${p.vb}k`, '-bufsize', `${p.vb * 2}k`,
    '-af', 'apad', '-c:a', 'aac', '-b:a', `${p.ab}k`, '-ar', '44100', '-ac', '2',
    '-shortest', '-movflags', '+faststart', '-f', 'mp4', tmpOut,
  );

  let buffer = '';
  const promise = run(FFMPEG, args, (text) => {
    buffer += text;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const m = line.match(/^out_time_us=(\d+)/);
      if (m && video.duration > 0) {
        video.progress = Math.min(0.99, Number(m[1]) / 1e6 / video.duration);
      }
    }
  });
  job.proc = promise.proc;

  try {
    await promise;
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  }
  if (job.cancelled) {
    fs.rmSync(tmpOut, { force: true });
    return;
  }
  fs.renameSync(tmpOut, finalOut);

  const thumb = path.join(db.DIRS.thumbs, `${video.id}.jpg`);
  const at = Math.min(5, (video.duration || 0) / 3).toFixed(2);
  await run(FFMPEG, ['-hide_banner', '-y', '-ss', at, '-i', finalOut, '-frames:v', '1', '-vf', 'scale=320:-2', thumb]).catch(() => {});

  video.file = `${video.id}.mp4`;
  video.profile = profileName;
  video.status = 'ready';
  video.progress = 1;
}

function removeFiles(video) {
  for (const f of [
    video.original && path.join(db.DIRS.uploads, video.original),
    path.join(db.DIRS.media, `${video.id}.mp4`),
    path.join(db.DIRS.media, `${video.id}.tmp.mp4`),
    path.join(db.DIRS.thumbs, `${video.id}.jpg`),
  ]) {
    if (f) fs.rmSync(f, { force: true });
  }
}

// Resume anything that was interrupted by a restart.
function resumeQueue() {
  for (const v of db.data.videos) {
    if (v.status === 'queued' || v.status === 'processing') enqueue(v.id);
  }
}

// Stop the running job without marking it failed; it is picked up again on next start.
function shutdown() {
  if (current) {
    current.cancelled = true;
    current.proc?.kill();
  }
}

module.exports = { PROFILES, currentProfile, enqueue, cancel, removeFiles, resumeQueue, shutdown, FFMPEG };
