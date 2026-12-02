import { parseRange } from './range.mjs';

const prefix = `archive-2077-public:${self.registration.scope}:`;
const cacheName = `${prefix}v1`;
const url = path => new URL(path, self.registration.scope).href;
const shell = [
  './', './styles.css', './app.mjs', './match.mjs', './catalog.json', './manifest.webmanifest',
  './audio-engine.js', './audio-tools.js', './audio-worker.js', './audio-cache.js',
  './archive-2077-demo-wavs.zip',
];
let save;

async function saveOffline() {
  const response = await fetch(url('./catalog.json'), { cache: 'reload' });
  if (!response.ok) throw new Error('Catalog unavailable');
  const { tracks } = await response.json();
  const files = shell.concat(tracks.flatMap(track => [track.audio, track.artwork]));
  const cache = await caches.open(cacheName);
  // Cache.addAll commits as a batch. The marker is written only after all files are available.
  await cache.addAll(files.map(path => new Request(url(path), { cache: 'reload' })));
  await cache.put(url('./offline-ready'), new Response('saved'));
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  const port = event.ports[0];
  if (!port || !['save', 'status'].includes(event.data?.type)) return;
  event.waitUntil((async () => {
    try {
      if (event.data.type === 'save') {
        save ??= saveOffline().finally(() => { save = undefined; });
        await save;
      }
      const cache = await caches.open(cacheName);
      port.postMessage({ saved: Boolean(await cache.match(url('./offline-ready'))) });
    } catch (error) {
      port.postMessage({ error: error.message });
    }
  })());
});

async function serve(request) {
  const cache = await caches.open(cacheName);
  const key = request.mode === 'navigate' ? url('./') : request.url;
  const hit = await cache.match(key);
  if (!hit) return fetch(request);
  const header = request.headers.get('range');
  if (!header) return hit;
  const blob = await hit.blob();
  const range = parseRange(header, blob.size);
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': blob.type || 'audio/wav', 'X-Archive-Source': 'offline-cache' };
  if (!range) {
    headers['Content-Range'] = `bytes */${blob.size}`;
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = range;
  headers['Content-Range'] = `bytes ${start}-${end}/${blob.size}`;
  headers['Content-Length'] = String(end - start + 1);
  return new Response(blob.slice(start, end + 1), { status: 206, headers });
}

self.addEventListener('fetch', event => {
  if (event.request.method === 'GET' && event.request.url.startsWith(self.registration.scope)) {
    event.respondWith(serve(event.request));
  }
});
