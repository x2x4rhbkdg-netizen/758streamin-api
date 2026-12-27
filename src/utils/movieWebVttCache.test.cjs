const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createMovieWebVttCache } = require('./movieWebVttCache.cjs');
const { createAutomaticSubtitles } = require('./automaticMovieSubtitles.cjs');
const { subtitleSourceKey } = require('./movieSubtitles.cjs');

const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nFixture caption.\n';
const srt = '1\n00:00:01,000 --> 00:00:03,000\nFallback caption.\n';
const url = 'https://media.example/file.mkv?signature=one';
const refreshed = 'https://media.example/file.mkv?signature=two';
const DAY = 24 * 60 * 60 * 1000;
const key = (n) => n.toString(16).padStart(64, '0');

async function tempRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'movie-vtt-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function poll(service, mediaUrl, options) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await service.find(mediaUrl, { ...options, pollEmbedded: true });
    if (result.status !== 'embedded_pending') return result;
    await delay(5);
  }
  assert.fail('Subtitle extraction did not finish');
}

test('embedded English persists across restarts and signed URL rotation for Movies, Series and Anime', async t => {
  const dir = await tempRoot(t);
  for (const [index, section] of ['movies', 'series', 'anime'].entries()) {
    const source = { hash: String(index + 1).repeat(40),
      ...(section === 'movies' ? { type: 'movie' } : { type: 'series', season_int: 1, episode_int: 2 }) };
    const embeddedSourceKey = subtitleSourceKey(source, url);
    const first = createAutomaticSubtitles({ webVttCache: createMovieWebVttCache(dir),
      extractEmbedded: async () => vtt });
    const ticket = first.issue(url, 'device', section, undefined, undefined, embeddedSourceKey);
    const record = first.readTicket(ticket, 'device');
    assert.equal(record.section, section);
    assert.equal((await poll(first, record.url, record)).status, 'embedded_matched');

    let unexpectedCalls = 0;
    const restart = createAutomaticSubtitles({ webVttCache: createMovieWebVttCache(dir),
      apiKey: 'test', extractEmbedded: async () => { unexpectedCalls++; }, read: async () => { unexpectedCalls++; } });
    assert.equal(subtitleSourceKey(source, refreshed), embeddedSourceKey);
    const hit = await poll(restart, refreshed, { embeddedSourceKey });
    assert.equal(hit.status, 'embedded_matched');
    assert.equal(hit.diskCacheHit, true);
    assert.equal(hit.subtitleTracks[0].vtt, vtt);
    assert.equal(unexpectedCalls, 0);
    const different = subtitleSourceKey(source, 'https://media.example/other.mkv');
    assert.equal(await createMovieWebVttCache(dir).read(different, 'embedded_matched'), null);
    if (source.type === 'series') {
      assert.equal(await createMovieWebVttCache(dir)
        .read(subtitleSourceKey({ ...source, episode_int: 3 }, url), 'embedded_matched'), null);
    }
  }
});

test('OpenSubtitles runs after embedded failure, persists the match, and never overrides embedded English', async t => {
  const dir = await tempRoot(t);
  const embeddedSourceKey = key(1);
  const webVttCache = createMovieWebVttCache(dir);
  let finishEmbedded, reads = 0;
  const first = createAutomaticSubtitles({ apiKey: 'fixture', webVttCache,
    extractEmbedded: () => new Promise(resolve => { finishEmbedded = resolve; }),
    async read(request, { range }) {
      reads++;
      if (range) return { buffer: Buffer.alloc(65536), headers: { 'content-range': range.replace('=', ' ') + '/131072' } };
      if (request.includes('/subtitles?')) return { buffer: Buffer.from(JSON.stringify({ data: [{ attributes: {
        language: 'en', moviehash_match: true, files: [{ file_id: 42 }],
      } }] })) };
      if (request.endsWith('/download')) return { buffer: Buffer.from('{"link":"https://www.opensubtitles.com/download/example"}') };
      return { buffer: Buffer.from(srt) };
    } });
  const options = { embeddedSourceKey, pollEmbedded: true };
  assert.equal((await first.find(url, options)).status, 'embedded_pending');
  assert.equal((await first.find(url, options)).status, 'embedded_pending');
  assert.equal(reads, 0);
  finishEmbedded(null);
  const fallback = await poll(first, url, options);
  assert.equal(fallback.status, 'matched');
  assert.match(fallback.subtitleTracks[0].vtt, /Fallback caption/);
  assert.equal(reads, 5);

  const restart = createAutomaticSubtitles({ apiKey: 'fixture', webVttCache: createMovieWebVttCache(dir),
    extractEmbedded: async () => null, read: async () => { reads++; throw new Error('Unexpected provider request'); } });
  assert.equal((await poll(restart, refreshed, options)).diskCacheHit, true);
  assert.equal(reads, 5);
  const embeddedAvailable = createAutomaticSubtitles({ webVttCache, extractEmbedded: async () => vtt });
  assert.equal((await poll(embeddedAvailable, refreshed, options)).status, 'embedded_matched');
});

test('cached embedded tracks still honor client size limits', async t => {
  const dir = await tempRoot(t);
  const webVttCache = createMovieWebVttCache(dir);
  const track = vtt + 'a'.repeat(300 * 1024);
  await webVttCache.write(key(1), 'embedded_matched', track);
  const service = createAutomaticSubtitles({ webVttCache });
  assert.equal((await service.find(url, { embeddedSourceKey: key(1) })).embeddedLimit, 'webvtt_output');
  const result = await service.find(url, { embeddedSourceKey: key(1), maxEmbeddedVttBytes: 8 * 1024 ** 2 });
  assert.equal(result.subtitleTracks[0].vtt, track);
});

test('cache expiry, eviction and storage failures do not affect manual tracks or block extraction', async t => {
  const dir = await tempRoot(t);
  let now = Date.now();
  const webVttCache = createMovieWebVttCache(dir, { now: () => now });
  await fs.writeFile(path.join(dir, 'en.vtt'), vtt);
  await webVttCache.write(key(0), 'matched', vtt);
  now += 8 * DAY;
  assert.equal(await webVttCache.read(key(0), 'matched'), null);
  now = Date.now();
  for (let i = 1; i <= 65; i++) await webVttCache.write(key(i), 'embedded_matched', vtt);
  const names = await fs.readdir(dir);
  assert.equal(names.filter(name => name.endsWith('.embedded_matched.vtt')).length, 64);
  assert.equal(await fs.readFile(path.join(dir, 'en.vtt'), 'utf8'), vtt);
  const unavailable = createMovieWebVttCache(path.join(dir, 'en.vtt', 'cache'));
  const service = createAutomaticSubtitles({ webVttCache: unavailable, extractEmbedded: async () => vtt });
  assert.equal((await poll(service, url, { embeddedSourceKey: key(1) })).status, 'embedded_matched');
});
