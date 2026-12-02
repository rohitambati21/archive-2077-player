import { matchFiles } from './match.mjs';

const $ = id => document.getElementById(id);
const { Engine, hashFile } = window.ArchiveAudioEngine;
let tracks = [];
let connected = new Map();
let mode = 'demo';
let scan = 0;
let scanning = false;
let scrubbing = false;
const cards = new Map();

const absolute = path => new URL(path, document.baseURI).href;
const time = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const queue = () => tracks.filter(track => mode === 'demo' || connected.has(track.id));
const available = track => mode === 'demo' || connected.has(track.id);
const asEngineTrack = catalog => ({
  id: `${mode}:${catalog.id}`,
  catalog,
  technical: { filename: catalog.filename, sha256: catalog.sha256, sampleRate: catalog.sample_rate_hz },
});

function adjacent(direction) {
  const list = queue();
  if (!list.length) return null;
  const current = list.findIndex(track => track.id === engine.active.track?.catalog.id);
  const index = current === -1 ? (direction > 0 ? 0 : list.length - 1) : current + direction;
  return list[index] ? asEngineTrack(list[index]) : null;
}

const engine = new Engine({
  resolve({ catalog, id }) {
    if (id.startsWith('local:')) {
      return { file: connected.get(catalog.id) };
    }
    return { url: absolute(catalog.audio), metadata: { sampleRate: catalog.sample_rate_hz } };
  },
  next: () => adjacent(1),
  onInvalid({ catalog }) {
    connected.delete(catalog.id);
    updateCards();
  },
});
$('volume').value = engine.settings.volume;

function say(element, message) {
  $(element).textContent = message;
  $(element).hidden = !message;
}

function setMode(nextMode) {
  if (mode === nextMode && mode !== 'local') return;
  engine.pause();
  void engine.release(engine.active);
  mode = nextMode;
  $('mode').textContent = mode === 'local' ? 'Local mode · device files' : 'Demo mode · hosted audio';
  say('playback-status', '');
  updateCards();
  updatePlayer(true);
}

function play(track) {
  if (!track || !available(track.catalog)) return;
  say('playback-status', '');
  void engine.play(track);
}

function skip(direction) {
  const track = adjacent(direction);
  if (track) play(track);
}

function togglePlayback() {
  if (!engine.active.track) return play(adjacent(1));
  if (!engine.audio.paused) return engine.pause();
  say('playback-status', '');
  void (engine.audio.ended ? engine.restart() : engine.resume());
}

function updatePlayer(updateTrack = false) {
  const { audio } = engine;
  const track = engine.active.track?.catalog;
  const duration = Number.isFinite(audio.duration) ? audio.duration : track?.duration_seconds ?? 0;
  const playing = Boolean(track && !audio.paused && !audio.ended);
  if (updateTrack) {
    $('current-title').textContent = track?.title ?? 'Choose a track';
    const source = track && mode === 'local' ? connected.get(track.id)?.name : track?.collection;
    $('current-source').textContent = source ?? (mode === 'local' ? 'Select a matched recording below.' : 'Three original instrumentals ready to stream.');
    $('current-art').hidden = !track;
    if (track) $('current-art').src = track.artwork;
    else $('current-art').removeAttribute('src');
    for (const [id, card] of cards) card.button.setAttribute('aria-current', id === track?.id ? 'true' : 'false');
    updateMediaTrack(track);
  }
  $('play-pause').textContent = playing ? 'Pause' : 'Play';
  $('play-pause').disabled = !queue().length;
  $('previous').disabled = !track || !adjacent(-1);
  $('next').disabled = !track || !adjacent(1);
  $('seek').disabled = !track || !Number.isFinite(audio.duration);
  $('seek').max = duration || 1;
  if (!scrubbing) {
    $('seek').value = audio.currentTime;
    $('elapsed').textContent = time(audio.currentTime);
  }
  $('duration').textContent = time(duration);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = track ? (playing ? 'playing' : 'paused') : 'none';
    if (duration > 0 && track) {
      try { navigator.mediaSession.setPositionState({ duration, position: Math.min(audio.currentTime, duration), playbackRate: 1 }); } catch { /* Unsupported browser */ }
    }
  }
}

function updateMediaTrack(track) {
  if (!('mediaSession' in navigator) || !('MediaMetadata' in window)) return;
  navigator.mediaSession.metadata = track ? new MediaMetadata({
    title: track.title,
    album: track.collection,
    artwork: [{ src: absolute(track.artwork), type: 'image/png' }],
  }) : null;
}

if ('mediaSession' in navigator) {
  const actions = {
    play: () => engine.active.track ? engine.resume({ remote: true }) : play(adjacent(1)),
    pause: () => engine.pause(),
    previoustrack: () => skip(-1),
    nexttrack: () => skip(1),
    seekto: ({ seekTime }) => engine.seek(seekTime),
  };
  for (const [action, handler] of Object.entries(actions)) {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* Unsupported action */ }
  }
}

for (const event of ['state', 'playing', 'pause', 'loadedmetadata', 'durationchange', 'seeked', 'timeupdate']) {
  engine.addEventListener(event, () => updatePlayer());
}
engine.addEventListener('trackchange', () => {
  say('playback-status', '');
  updatePlayer(true);
});
engine.addEventListener('failure', event => say('playback-status', event.detail.error.message));

function updateCards() {
  const search = $('search').value.trim().toLowerCase();
  let visible = 0;
  for (const track of tracks) {
    const { card, badge, button } = cards.get(track.id);
    const local = connected.get(track.id);
    card.hidden = !`${track.title} ${track.description} ${track.collection}`.toLowerCase().includes(search);
    visible += Number(!card.hidden);
    button.disabled = !available(track) || scanning;
    badge.hidden = mode !== 'local';
    badge.textContent = local ? `Matched · ${local.name}` : 'No matching local file';
    badge.classList.toggle('matched', Boolean(local));
  }
  $('no-results').hidden = visible > 0;
}

function renderCatalog() {
  for (const track of tracks) {
    const card = $('track-template').content.firstElementChild.cloneNode(true);
    const cover = card.querySelector('img');
    cover.src = track.artwork;
    cover.alt = track.artwork_alt;
    card.querySelector('h3').textContent = track.title;
    card.querySelector('.specs').textContent = `${track.bpm} BPM · ${track.format} · ${track.sample_rate_hz / 1000} kHz · ${track.channels === 2 ? 'stereo' : `${track.channels} ch`}`;
    card.querySelector('.description').textContent = track.description;
    const button = card.querySelector('button');
    button.setAttribute('aria-label', `Play ${track.title}`);
    button.addEventListener('click', () => play(asEngineTrack(track)));
    cards.set(track.id, { card, button, badge: card.querySelector('.local-badge') });
    $('tracks').append(card);
  }
  updateCards();
}

async function connect(input) {
  const files = [...input.files].filter(file => /\.wav$/i.test(file.name) || /wav/i.test(file.type));
  input.value = '';
  const revision = ++scan;
  scanning = true;
  connected = new Map();
  setMode('local');
  say('match-status', `Checking ${files.length} WAV ${files.length === 1 ? 'file' : 'files'} on this device…`);
  const result = await matchFiles(tracks, files, hashFile);
  if (scan !== revision) return;
  connected = result.matches;
  scanning = false;
  const rejected = result.unmatched ? ` ${result.unmatched} ${result.unmatched === 1 ? 'file didn’t' : 'files didn’t'} match.` : '';
  const unreadable = result.unreadable ? ` Couldn’t read ${result.unreadable}. Try selecting again.` : '';
  say('match-status', `${connected.size} of ${tracks.length} tracks matched.${rejected}${unreadable}`);
  updateCards();
  updatePlayer();
}

$('play-demo').addEventListener('click', () => {
  ++scan;
  scanning = false;
  if (mode === 'local') {
    connected = new Map();
    say('match-status', '');
    setMode('demo');
  }
  if (engine.active.track?.catalog.id === tracks[0]?.id && engine.audio.ended) void engine.restart();
  else if (tracks[0]) play(asEngineTrack(tracks[0]));
});
$('choose-folder').addEventListener('click', () => $('folder-input').click());
$('choose-files').addEventListener('click', () => $('files-input').click());
for (const id of ['folder-input', 'files-input']) $(id).addEventListener('change', () => void connect($(id)));
$('search').addEventListener('input', updateCards);
$('play-pause').addEventListener('click', togglePlayback);
$('previous').addEventListener('click', () => skip(-1));
$('next').addEventListener('click', () => skip(1));
$('volume').addEventListener('input', event => engine.setVolume(Number(event.target.value)));
$('seek').addEventListener('input', event => {
  scrubbing = true;
  $('elapsed').textContent = time(Number(event.target.value));
});
$('seek').addEventListener('change', event => {
  scrubbing = false;
  engine.seek(Number(event.target.value));
});

async function offlineSetup() {
  if (!('serviceWorker' in navigator)) {
    say('offline-status', 'Offline saving needs a browser with service worker support.');
    return;
  }
  await navigator.serviceWorker.register('./sw.js', { type: 'module' });
  const registration = await navigator.serviceWorker.ready;
  const send = type => new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => {
      channel.port1.close();
      reject(new Error('Offline preparation timed out.'));
    }, 120_000);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timeout);
      channel.port1.close();
      if (data.error) reject(new Error(data.error));
      else resolve(data.saved);
    };
    registration.active.postMessage({ type }, [channel.port2]);
  });
  const saved = 'Saved in this browser. All three demo tracks play offline.';
  if (await send('status')) say('offline-status', saved);
  $('save-offline').disabled = false;
  $('save-offline').addEventListener('click', async () => {
    $('save-offline').disabled = true;
    say('offline-status', 'Saving the app, audio and WAV download…');
    try {
      await send('save');
      say('offline-status', saved);
    } catch {
      say('offline-status', 'Couldn’t save offline. Check your connection and browser storage, then retry.');
    } finally {
      $('save-offline').disabled = false;
    }
  });
}

async function start() {
  const response = await fetch('./catalog.json');
  if (!response.ok) throw new Error('Catalog unavailable');
  ({ tracks } = await response.json());
  renderCatalog();
  for (const id of ['play-demo', 'choose-folder', 'choose-files', 'search']) $(id).disabled = false;
  if (!('webkitdirectory' in $('folder-input'))) $('choose-folder').hidden = true;
  updatePlayer();
  void offlineSetup().catch(() => say('offline-status', 'Offline saving couldn’t initialize in this browser.'));
}

void start().catch(() => say('playback-status', 'Couldn’t load the demo catalog. Reopen the page while online.'));
