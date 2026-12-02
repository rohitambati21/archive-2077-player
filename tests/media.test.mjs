import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import '../docs/audio-tools.js';
import { matchFiles } from '../docs/match.mjs';
import { parseRange } from '../docs/range.mjs';

const { hashBlob, inspect } = globalThis.ArchiveAudioTools;
const { tracks } = JSON.parse(await readFile(new URL('../docs/catalog.json', import.meta.url)));

test('the reused streaming hash agrees with native SHA-256 at chunk boundaries', async () => {
  const chunkSize = globalThis.ArchiveAudioTools.CHUNK;
  for (const size of [0, 55, 56, 64, chunkSize - 1, chunkSize, chunkSize + 1]) {
    const bytes = Buffer.alloc(size, 0xa9);
    assert.equal(await hashBlob(new Blob([bytes])), createHash('sha256').update(bytes).digest('hex'));
  }
});

test('the original WAVs match the catalog digests, sizes and PCM headers', async () => {
  for (const track of tracks) {
    const bytes = await readFile(new URL(`../docs/${track.audio}`, import.meta.url));
    const file = new File([bytes], track.filename, { type: 'audio/wav' });
    assert.equal(file.size, track.size_bytes);
    assert.equal(await hashBlob(file), track.sha256);
    const metadata = await inspect(file);
    assert.equal(metadata.sampleRate, track.sample_rate_hz);
    assert.equal(metadata.channels, track.channels);
    assert.equal(metadata.bitsPerSample, 16);
    assert.ok(Math.abs(metadata.duration - track.duration_seconds) < 0.001);
  }
});

test('renaming preserves matching while a changed PCM byte invalidates the same-size file', async () => {
  const track = tracks[0];
  const bytes = await readFile(new URL(`../docs/${track.audio}`, import.meta.url));
  const renamed = new File([bytes], 'renamed.wav');
  bytes[bytes.length - 257] ^= 1;
  const edited = new File([bytes], track.filename);
  assert.equal(edited.size, renamed.size);
  const result = await matchFiles(tracks, [edited, renamed], hashBlob);
  assert.deepEqual([...result.matches], [[track.id, renamed]]);
  assert.equal(result.unmatched, 1);
  assert.equal(result.unreadable, 0);
});

test('byte-range parsing handles seeks, suffixes and unsatisfiable requests', () => {
  assert.deepEqual(parseRange('bytes=12-', 64), { start: 12, end: 63 });
  assert.deepEqual(parseRange('bytes=12-70', 64), { start: 12, end: 63 });
  assert.deepEqual(parseRange('bytes=-4', 64), { start: 60, end: 63 });
  for (const request of ['bytes=-0', 'bytes=-', 'bytes=64-', 'bytes=5-2', 'bytes=1-3,6-8']) {
    assert.equal(parseRange(request, 64), null);
  }
});
