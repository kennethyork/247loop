'use strict';
// Tiny JSON-file database. Everything lives in DATA_DIR so the whole app state
// can be backed up or moved by copying one folder.
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const DIRS = {
  uploads: path.join(DATA_DIR, 'uploads'),     // original files as uploaded
  media: path.join(DATA_DIR, 'media'),         // normalized, stream-ready files
  thumbs: path.join(DATA_DIR, 'thumbs'),
  playlists: path.join(DATA_DIR, 'playlists'), // ffmpeg concat lists
};
for (const dir of Object.values(DIRS)) fs.mkdirSync(dir, { recursive: true });

const DB_FILE = path.join(DATA_DIR, 'db.json');

const data = { settings: { profile: '720p' }, videos: [], streams: [] };

try {
  Object.assign(data, JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
} catch (err) {
  if (err.code !== 'ENOENT') {
    const backup = `${DB_FILE}.corrupt-${Date.now()}`;
    fs.renameSync(DB_FILE, backup);
    console.error(`Could not read ${DB_FILE} (${err.message}); moved it to ${backup} and started fresh.`);
  }
}

let timer = null;

function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 200);
}

function flush() {
  clearTimeout(timer);
  timer = null;
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

module.exports = { data, save, flush, DIRS, DATA_DIR };
