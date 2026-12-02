// A clean Chromium profile and the DevTools protocol keep this check free of npm dependencies.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';
import { parseRange } from '../docs/range.mjs';

const docs = new URL('../docs/', import.meta.url);
const { tracks } = JSON.parse(await readFile(new URL('catalog.json', docs)));
const local = !process.env.DEMO_URL;
const basePath = '/archive-2077-player/';
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wav': 'audio/wav', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.zip': 'application/zip' };

const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const filename = path === basePath ? 'index.html' : path.slice(basePath.length);
  try {
    if (!path.startsWith(basePath) || !/^[\w./-]+$/.test(filename) || filename.includes('..')) throw Error();
    const body = await readFile(new URL(filename, docs));
    const headers = { 'Content-Type': mime[extname(filename)] ?? 'text/plain', 'Accept-Ranges': 'bytes' };
    if (request.headers.range) {
      const range = parseRange(request.headers.range, body.length);
      if (!range) return response.writeHead(416, { 'Content-Range': `bytes */${body.length}` }).end();
      const { start, end } = range;
      headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
      headers['Content-Length'] = end - start + 1;
      return response.writeHead(206, headers).end(body.subarray(start, end + 1));
    }
    response.writeHead(200, { ...headers, 'Content-Length': body.length }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.pending = new Map();
    this.id = 0;
    this.consoleErrors = [];
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const job = this.pending.get(message.id);
      if (job) {
        this.pending.delete(message.id);
        clearTimeout(job.timer);
        if (message.error) job.reject(Error(message.error.message));
        else job.resolve(message.result);
      }
      if (message.method === 'Runtime.exceptionThrown') this.consoleErrors.push(message.params.exceptionDetails.text);
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`Timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, { timer, resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  async wait(expression) {
    for (let attempt = 0; attempt < 120; attempt++) {
      try { if (await this.evaluate(expression)) return; } catch { /* Navigation may replace the execution context */ }
      await sleep(100);
    }
    const status = await this.evaluate(`document.querySelector('#match-status')?.textContent`).catch(() => '');
    throw Error(`Condition never met: ${expression}\n${status ?? ''}\n${this.consoleErrors.join('\n')}`);
  }

  click(selector) { return this.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); }

  async select(selector, files) {
    const { result } = await this.send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
    await this.send('DOM.setFileInputFiles', { objectId: result.objectId, files });
  }
}

const profile = await mkdtemp(join(process.env.TEST_SCRATCH ?? tmpdir(), 'archive-2077-browser-'));
let browser;
const sessions = [];
try {
  if (local) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  const demo = process.env.DEMO_URL ?? `http://127.0.0.1:${server.address().port}${basePath}`;
  const executable = process.env.CHROMIUM ?? 'chromium';
  browser = spawn(executable, ['--headless=new', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let launchLog = '';
  browser.stderr.on('data', chunk => { launchLog = (launchLog + chunk).slice(-3000); });
  const started = once(browser, 'spawn');
  await started;
  let port;
  for (let attempt = 0; !port && attempt < 100; attempt++) {
    try { [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n'); } catch { await sleep(100); }
  }
  assert.ok(port, `Chromium did not open its localhost DevTools port (exit ${browser.exitCode}). ${launchLog}`);
  const debug = `http://127.0.0.1:${port}`;

  async function newTab(width, height) {
    const target = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(response => response.json());
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    const client = new CDP(socket);
    sessions.push({ client, id: target.id });
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    await client.send('Network.setCacheDisabled', { cacheDisabled: true });
    await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    return client;
  }

  async function visit(client) {
    const result = await client.send('Page.navigate', { url: demo });
    assert.equal(result.errorText, undefined);
    await client.wait(`document.querySelectorAll('.track').length === 3 && !document.querySelector('#play-demo').disabled`);
  }

  const desktop = await newTab(1360, 1020);
  await visit(desktop);
  await desktop.wait(`Array.from(document.querySelectorAll('.cover')).every(image => image.complete && image.naturalWidth === 600)`);
  await desktop.click('#play-demo');
  const playing = expected => `(() => {
    const audio = [...document.querySelectorAll('audio')].find(element => !element.paused);
    return document.querySelector('#current-title').textContent === ${JSON.stringify(expected)} && audio && !audio.muted && audio.volume > 0 && audio.currentTime > 0.15 && audio.readyState >= 2;
  })()`;
  const seek = (client, seconds) => client.evaluate(`(() => {
    const slider = document.querySelector('#seek');
    slider.value = ${seconds};
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
  })()`);

  for (const [index, track] of tracks.entries()) {
    if (index) await desktop.click('#next');
    await desktop.wait(playing(track.title));
    assert.equal(await desktop.evaluate(`document.querySelector('#current-art').getAttribute('src')`), track.artwork);
    await seek(desktop, 9);
    await desktop.wait(`document.querySelector('audio:not(#archive-audio-b)').currentTime >= 9`);
    assert.match(await desktop.evaluate(`document.querySelector('#archive-audio').currentSrc`), /\/audio\/[^/]+\.wav$/);
    console.log(`Hosted playback, seek and cover: ${track.title}`);
  }
  await desktop.click('#previous');
  await desktop.wait(playing(tracks[1].title));
  await seek(desktop, tracks[1].duration_seconds - 0.5);
  await desktop.wait(playing(tracks[2].title));
  await desktop.click('#play-pause');
  await desktop.wait(`document.querySelector('#archive-audio').paused`);
  await desktop.evaluate(`document.querySelector('#search').value = 'electric-piano'; document.querySelector('#search').dispatchEvent(new Event('input'))`);
  assert.equal(await desktop.evaluate(`document.querySelectorAll('.track:not([hidden])').length`), 1);
  await desktop.evaluate(`document.querySelector('#search').value = ''; document.querySelector('#search').dispatchEvent(new Event('input'))`);
  if (process.env.SCREENSHOT) {
    const { data } = await desktop.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(process.env.SCREENSHOT, Buffer.from(data, 'base64'));
  }
  console.log('Previous, natural queue advance, pause and search passed');

  const phone = await newTab(390, 844);
  await visit(phone);
  assert.equal(await phone.evaluate(`document.documentElement.scrollWidth === innerWidth`), true);
  assert.equal(await phone.evaluate(`document.querySelector('#play-demo').getBoundingClientRect().bottom < innerHeight && document.querySelector('#choose-folder').getBoundingClientRect().bottom < innerHeight`), true);
  await phone.click('#play-demo');
  await phone.wait(playing(tracks[0].title));
  console.log('Phone-width Chromium layout and playback passed');

  const folder = join(profile, 'selected-wavs');
  const [first, second, third] = tracks;
  await mkdir(folder);
  const renamed = join(folder, 'My renamed copy.wav');
  const firstBytes = await readFile(new URL(first.audio, docs));
  await writeFile(renamed, firstBytes);
  const unchanged = join(folder, second.filename);
  await writeFile(unchanged, await readFile(new URL(second.audio, docs)));
  const changed = join(folder, third.filename);
  const thirdBytes = await readFile(new URL(third.audio, docs));
  thirdBytes[thirdBytes.length - 251] ^= 1;
  assert.equal(thirdBytes.length, third.size_bytes);
  await writeFile(changed, thirdBytes);

  await desktop.select('#folder-input', [folder]);
  // Some headless Chromium builds do not enumerate a directory supplied over CDP.
  // The real file-input path still exercises the same matching and playback code.
  await sleep(500);
  const folderEnumerated = Boolean(await desktop.evaluate(`document.querySelector('#match-status').textContent`));
  if (!folderEnumerated) await desktop.select('#files-input', [renamed, unchanged, changed]);
  await desktop.wait(`document.querySelector('#match-status').textContent.includes('2 of 3 tracks matched. 1 file didn’t match.')`);
  assert.match(await desktop.evaluate(`document.querySelector('.local-badge').textContent`), /My renamed copy\.wav/);
  assert.equal(await desktop.evaluate(`document.querySelector('[aria-label="Play Last Platform"]').disabled`), true);
  await desktop.click('[aria-label="Play Amber Relay"]');
  await desktop.wait(playing(first.title));
  assert.match(await desktop.evaluate(`document.querySelector('#archive-audio').currentSrc`), /^blob:/);
  await seek(desktop, 7);
  await desktop.wait(`document.querySelector('#archive-audio').currentTime >= 7`);
  console.log(`${folderEnumerated ? 'Folder selection' : 'WAV file selection'} matches renamed content and rejects the same-size edited WAV`);

  await desktop.wait(`!document.querySelector('#save-offline').disabled`);
  await desktop.click('#save-offline');
  await desktop.wait(`document.querySelector('#offline-status').textContent.includes('All three demo tracks play offline')`);
  await fetch(`${debug}/json/close/${sessions[0].id}`);
  if (local) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  const offline = await newTab(390, 844);
  await offline.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await visit(offline);
  assert.equal(await offline.evaluate('navigator.onLine'), false);
  if (local) assert.equal(await offline.evaluate(`fetch('./uncached-probe').then(() => false, () => true)`), true);
  await offline.wait('Boolean(navigator.serviceWorker.controller)');
  await offline.wait(`document.querySelector('#offline-status').textContent.includes('All three demo tracks play offline')`);
  const cachedRange = await offline.evaluate(`fetch('./${first.audio}', {headers: { Range: 'bytes=1024-2047' }}).then(async r => [r.status, r.headers.get('Content-Range'), (await r.arrayBuffer()).byteLength, r.headers.get('X-Archive-Source')])`);
  assert.deepEqual(cachedRange, [206, `bytes 1024-2047/${first.size_bytes}`, 1024, 'offline-cache']);
  await offline.click('#play-demo');
  for (const [index, track] of tracks.entries()) {
    if (index) await offline.click('#next');
    await offline.wait(playing(track.title));
    await seek(offline, 7);
    await offline.wait(`document.querySelector('#archive-audio').currentTime >= 7`);
  }
  await offline.select('#files-input', [renamed]);
  await offline.wait(`document.querySelector('#match-status').textContent.includes('1 of 3 tracks matched.')`);
  await offline.click('[aria-label="Play Amber Relay"]');
  await offline.wait(playing(first.title));
  assert.match(await offline.evaluate(`document.querySelector('#archive-audio').currentSrc`), /^blob:/);
  for (const { client } of sessions) assert.deepEqual(client.consoleErrors, []);
  console.log(`Offline reopening, cached byte ranges, all hosted tracks and reselected local playback passed on ${demo}`);
} finally {
  for (const { client } of sessions) client.socket.close();
  if (browser?.exitCode === null) {
    browser.kill();
    await Promise.race([once(browser, 'exit'), sleep(2500)]);
  }
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
}
