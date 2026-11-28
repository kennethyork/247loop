'use strict';

const $ = (sel, el = document) => el.querySelector(sel);

const PLATFORMS = {
  youtube: 'rtmp://a.rtmp.youtube.com/live2',
  twitch: 'rtmp://live.twitch.tv/app',
  kick: 'rtmps://fa723fc1b171.global-contribute.live-video.net/app',
  facebook: 'rtmps://live-api-s.facebook.com:443/rtmp',
  custom: '',
};
const PLATFORM_NAMES = { youtube: 'YouTube', twitch: 'Twitch', kick: 'Kick', facebook: 'Facebook', custom: 'Custom RTMP' };

let state = { settings: {}, profiles: {}, videos: [], streams: [] };

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function fmtDuration(seconds) {
  seconds = Math.round(seconds || 0);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function fmtUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}

function fmtSize(bytes) {
  if (bytes > 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || res.statusText);
  return json;
}

async function refresh() {
  try {
    state = await api('GET', '/api/state');
    render();
  } catch (err) {
    console.error(err);
  }
}

// --- rendering ---------------------------------------------------------------

function render() {
  renderProfile();
  renderStreams();
  renderVideos();
}

function renderProfile() {
  const sel = $('#profile');
  if (document.activeElement === sel) return;
  sel.innerHTML = Object.entries(state.profiles)
    .map(([k, label]) => `<option value="${k}" ${k === state.settings.profile ? 'selected' : ''}>${esc(label)}</option>`)
    .join('');
}

function renderStreams() {
  const el = $('#streams');
  if (!state.streams.length) {
    el.innerHTML = '<div class="empty">No streams yet. Upload some videos, then create a stream.</div>';
    return;
  }
  el.innerHTML = state.streams.map((s) => {
    const running = s.enabled || s.status === 'stopping';
    let meta = `${esc(PLATFORM_NAMES[s.platform] || s.platform)} · ${s.playable} video${s.playable === 1 ? '' : 's'}${s.shuffle ? ' · shuffled' : ''}`;
    if (s.status === 'live' && s.liveSince) {
      meta += ` · up ${fmtUptime(Date.now() - s.liveSince)}`;
      if (s.stats?.bitrate && s.stats.bitrate !== 'N/A') meta += ` · ${esc(s.stats.bitrate)}`;
    }
    if (s.status === 'retrying' && s.retryAt) meta += ` · retrying in ${Math.max(0, Math.round((s.retryAt - Date.now()) / 1000))}s`;
    const showError = s.lastError && (s.status === 'error' || s.status === 'retrying');
    return `
      <div class="card">
        <div class="top">
          <span class="name">${esc(s.name)}</span>
          <span class="badge ${esc(s.status)}">${esc(s.status)}</span>
        </div>
        <div class="meta">${meta}</div>
        ${showError ? `<div class="error">${esc(s.lastError)}</div>` : ''}
        <div class="actions">
          ${running
            ? `<button class="live-btn" data-action="stop" data-id="${s.id}">■ Stop</button>`
            : `<button class="primary" data-action="start" data-id="${s.id}">▶ Go live</button>`}
          <button data-action="edit" data-id="${s.id}">Edit</button>
          <button data-action="logs" data-id="${s.id}">Logs</button>
        </div>
      </div>`;
  }).join('');
}

function renderVideos() {
  const el = $('#videos');
  $('#reprocess').hidden = !state.videos.some((v) => v.outdated || v.status === 'error');
  if (!state.videos.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = state.videos.map((v) => {
    const thumb = v.status === 'ready' ? `style="background-image:url('/thumbs/${v.id}.jpg?${v.profile}')"` : '';
    let status = `<span class="badge ${v.status}">${v.status}</span>`;
    if (v.outdated) status = '<span class="badge processing" title="Converted at a different quality. Click Re-process videos.">old quality</span>';
    return `
      <div class="video">
        <div class="thumb" ${thumb}>${v.status === 'ready' ? '' : '🎞️'}</div>
        <div class="body">
          <div class="title" title="${esc(v.name)}">${esc(v.name)}</div>
          ${v.status === 'processing' ? `<progress value="${v.progress || 0}" max="1"></progress>` : ''}
          ${v.status === 'error' ? `<div class="row" style="color:var(--live)">${esc(v.error)}</div>` : ''}
          <div class="row">
            ${status}
            <span>${v.duration ? fmtDuration(v.duration) : ''}</span>
            <span class="spacer"></span>
            <button class="small" data-action="rename-video" data-id="${v.id}" title="Rename">✎</button>
            <button class="small danger" data-action="delete-video" data-id="${v.id}" title="Delete">🗑</button>
          </div>
        </div>
      </div>`;
  }).join('');
}

// --- stream editor -------------------------------------------------------------

let editing = null; // { id, videoIds }

function openStreamDialog(stream) {
  const form = $('#stream-form');
  editing = { id: stream?.id || null, videoIds: [...(stream?.videoIds || [])] };
  $('#stream-dialog-title').textContent = stream ? 'Edit stream' : 'New stream';
  form.name.value = stream?.name || 'My 24/7 stream';
  form.platform.value = stream?.platform || 'youtube';
  form.rtmpUrl.value = stream?.rtmpUrl ?? PLATFORMS.youtube;
  form.streamKey.value = stream?.streamKey || '';
  form.streamKey.type = 'password';
  $('#toggle-key').textContent = 'Show';
  form.shuffle.checked = Boolean(stream?.shuffle);
  $('#delete-stream').hidden = !stream;
  if (!stream) editing.videoIds = state.videos.filter((v) => v.status === 'ready' && !v.outdated).map((v) => v.id);
  renderPlaylistEditor();
  $('#stream-dialog').showModal();
}

function renderPlaylistEditor() {
  const byId = Object.fromEntries(state.videos.map((v) => [v.id, v]));
  const ids = editing.videoIds.filter((id) => byId[id]);
  $('#pl-count').textContent = `(${ids.length})`;
  $('#pl-selected').innerHTML = ids.length
    ? ids.map((id, i) => {
      const v = byId[id];
      const usable = v.status === 'ready' && !v.outdated;
      return `<li class="${usable ? '' : 'muted'}" title="${usable ? '' : 'Not ready yet; will be skipped'}">
        <span>${esc(v.name)}</span>
        <button type="button" data-pl="up" data-i="${i}" ${i === 0 ? 'disabled' : ''}>↑</button>
        <button type="button" data-pl="down" data-i="${i}" ${i === ids.length - 1 ? 'disabled' : ''}>↓</button>
        <button type="button" data-pl="remove" data-i="${i}">✕</button>
      </li>`;
    }).join('')
    : '<li class="muted"><span>Add videos from the library →</span></li>';
  $('#pl-library').innerHTML = state.videos.length
    ? state.videos.map((v) => `<li class="${v.status === 'ready' ? '' : 'muted'}">
        <span title="${esc(v.name)}">${esc(v.name)}${v.duration ? ` · ${fmtDuration(v.duration)}` : ''}</span>
        <button type="button" data-pl="add" data-id="${v.id}">+ Add</button>
      </li>`).join('')
    : '<li class="muted"><span>Upload videos first</span></li>';
  editing.videoIds = ids;
}

$('#pl-selected').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-pl]');
  if (!btn) return;
  const i = Number(btn.dataset.i);
  const ids = editing.videoIds;
  if (btn.dataset.pl === 'up') [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]];
  if (btn.dataset.pl === 'down') [ids[i + 1], ids[i]] = [ids[i], ids[i + 1]];
  if (btn.dataset.pl === 'remove') ids.splice(i, 1);
  renderPlaylistEditor();
});

$('#pl-library').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-pl="add"]');
  if (!btn) return;
  editing.videoIds.push(btn.dataset.id);
  renderPlaylistEditor();
});

$('#stream-form').platform.addEventListener('change', (e) => {
  const form = $('#stream-form');
  if (e.target.value !== 'custom') form.rtmpUrl.value = PLATFORMS[e.target.value];
  else form.rtmpUrl.value = '';
});

$('#toggle-key').addEventListener('click', () => {
  const input = $('#stream-form').streamKey;
  input.type = input.type === 'password' ? 'text' : 'password';
  $('#toggle-key').textContent = input.type === 'password' ? 'Show' : 'Hide';
});

$('#stream-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const body = {
    name: form.name.value,
    platform: form.platform.value,
    rtmpUrl: form.rtmpUrl.value,
    streamKey: form.streamKey.value,
    shuffle: form.shuffle.checked,
    videoIds: editing.videoIds,
  };
  try {
    if (editing.id) await api('PATCH', `/api/streams/${editing.id}`, body);
    else await api('POST', '/api/streams', body);
    $('#stream-dialog').close();
    refresh();
  } catch (err) {
    alert(err.message);
  }
});

$('#cancel-stream').addEventListener('click', () => $('#stream-dialog').close());

$('#delete-stream').addEventListener('click', async () => {
  if (!editing.id || !confirm('Delete this stream? It will stop if it is live.')) return;
  await api('DELETE', `/api/streams/${editing.id}`).catch((err) => alert(err.message));
  $('#stream-dialog').close();
  refresh();
});

// --- logs ----------------------------------------------------------------------

let logTimer = null;

async function showLogs(id) {
  const load = async () => {
    const { logs } = await api('GET', `/api/streams/${id}/logs`);
    const pre = $('#log-output');
    const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
    pre.textContent = logs.join('\n') || 'No logs yet.';
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  await load();
  $('#log-output').scrollTop = $('#log-output').scrollHeight;
  $('#log-dialog').showModal();
  logTimer = setInterval(load, 2000);
}

$('#close-logs').addEventListener('click', () => $('#log-dialog').close());
$('#log-dialog').addEventListener('close', () => clearInterval(logTimer));

// --- uploads -------------------------------------------------------------------

const uploadQueue = [];
let uploading = false;

function queueUploads(files) {
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'upload-row';
    row.innerHTML = `<span>${esc(file.name)}</span><progress value="0" max="1"></progress><span class="pct">waiting</span>`;
    $('#uploads').append(row);
    uploadQueue.push({ file, row });
  }
  nextUpload();
}

function nextUpload() {
  if (uploading || !uploadQueue.length) return;
  uploading = true;
  const { file, row } = uploadQueue.shift();
  const xhr = new XMLHttpRequest();
  xhr.open('PUT', `/api/videos?name=${encodeURIComponent(file.name)}`);
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    $('progress', row).value = e.loaded / e.total;
    $('.pct', row).textContent = `${Math.round((e.loaded / e.total) * 100)}% of ${fmtSize(e.total)}`;
  };
  xhr.onloadend = () => {
    uploading = false;
    if (xhr.status >= 200 && xhr.status < 300) row.remove();
    else $('.pct', row).textContent = `failed (${xhr.status || 'network error'})`;
    refresh();
    nextUpload();
  };
  xhr.send(file);
}

const dropzone = $('#dropzone');
$('#file-input').addEventListener('change', (e) => {
  queueUploads([...e.target.files]);
  e.target.value = '';
});
dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('over');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('over');
  queueUploads([...e.dataTransfer.files]);
});
window.addEventListener('beforeunload', (e) => {
  if (uploading) e.preventDefault();
});

// --- global actions --------------------------------------------------------------

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  try {
    if (action === 'start') await api('POST', `/api/streams/${id}/start`);
    if (action === 'stop') await api('POST', `/api/streams/${id}/stop`);
    if (action === 'edit') openStreamDialog(state.streams.find((s) => s.id === id));
    if (action === 'logs') await showLogs(id);
    if (action === 'rename-video') {
      const video = state.videos.find((v) => v.id === id);
      const name = prompt('Video name', video.name);
      if (name) await api('PATCH', `/api/videos/${id}`, { name });
    }
    if (action === 'delete-video') {
      const inUse = state.streams.filter((s) => s.videoIds.includes(id)).map((s) => s.name);
      const msg = inUse.length ? `This video is in: ${inUse.join(', ')}. Delete it anyway?` : 'Delete this video?';
      if (confirm(msg)) await api('DELETE', `/api/videos/${id}`);
    }
    refresh();
  } catch (err) {
    alert(err.message);
  }
});

$('#new-stream').addEventListener('click', () => openStreamDialog(null));

$('#reprocess').addEventListener('click', async () => {
  await api('POST', '/api/videos/reprocess').catch((err) => alert(err.message));
  refresh();
});

$('#profile').addEventListener('change', async (e) => {
  const profile = e.target.value;
  if (!confirm('Change stream quality? Existing videos must be re-processed before they can stream at the new quality.')) {
    e.target.value = state.settings.profile;
    return;
  }
  await api('PUT', '/api/settings', { profile }).catch((err) => alert(err.message));
  await api('POST', '/api/videos/reprocess').catch(() => {});
  e.target.blur();
  refresh();
});

refresh();
setInterval(refresh, 2000);
