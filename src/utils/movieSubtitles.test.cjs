const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readMovieSubtitles, subtitleSourceKey } = require('./movieSubtitles.cjs');

test('returns only valid text sidecars for the exact authorized source and file', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'movie-subtitle-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const src = { hash: 'a'.repeat(40), type: 'series', season_int: 1, episode_int: 2 };
  const url = 'https://cdn.example/files/episode02.mkv?sig=first';
  const directory = path.join(root, subtitleSourceKey(src, url));
  await fs.mkdir(directory);
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nTest cue\n';
  await fs.writeFile(path.join(directory, 'en.vtt'), vtt);
  await fs.writeFile(path.join(directory, 'fr.vtt'), 'Not a VTT file');
  await fs.writeFile(path.join(directory, 'de.vtt'), 'WEBVTT\n' + 'x'.repeat(256 * 1024));
  assert.deepEqual(await readMovieSubtitles(root, src, url.replace('first', 'second')), [{ language: 'en', label: 'English', vtt }]);
  assert.deepEqual(await readMovieSubtitles(root, { ...src, episode_int: 3 }, url), []);
  assert.deepEqual(await readMovieSubtitles(root, { ...src, hash: 'b'.repeat(40) }, url), []);
  assert.deepEqual(await readMovieSubtitles(root, src, url.replace('episode02.mkv', 'alternate.mkv')), []);
  assert.deepEqual(await readMovieSubtitles('', src, url), []);
  assert.equal(subtitleSourceKey(src, 'file:///tmp/episode02.mkv'), null);
});
