const test = require('node:test');
const assert = require('node:assert/strict');
const { createAutomaticSubtitles, movieHash, toWebVtt } = require('./automaticMovieSubtitles.cjs');

const start = Buffer.alloc(65536), end = Buffer.alloc(65536);
start.writeBigUInt64LE(1n);
end.writeBigUInt64LE(2n);
const english = (overrides = {}) => ({ attributes: {
  language: 'en', moviehash_match: true, files: [{ file_id: 42 }], ...overrides,
} });
const url = 'https://media.example/selected.mkv';
const srt = '1\r\n00:00:01,000 --> 00:00:02,500\r\nA fixture cue.\r\n';

function fixture(entries, badRange = false) {
  const calls = [];
  let time = 1000;
  const provider = createAutomaticSubtitles({ apiKey: 'test-key', now: () => time, async read(value, options) {
    calls.push({ value, options });
    if (options.range === 'bytes=0-65535') return { buffer: start, headers: { 'content-range': 'bytes 0-65535/131072' } };
    if (options.range === 'bytes=65536-131071') return { buffer: end, headers: { 'content-range': badRange ? 'bytes 65535-131070/131072' : 'bytes 65536-131071/131072' } };
    if (value.includes('/subtitles?')) return { buffer: Buffer.from(JSON.stringify({ data: entries })) };
    if (value.endsWith('/download')) return { buffer: Buffer.from(JSON.stringify({ link: 'https://www.opensubtitles.com/download/example', remaining: 1 })) };
    return { buffer: Buffer.from(srt) };
  } });
  return { provider, calls, expire: () => { time += 121_000; } };
}

test('only a confirmed full English match is fetched and converted without sending the stream URL to the provider', async () => {
  const { provider, calls } = fixture([english({ language: 'fr' }), english({ moviehash_match: false }), english({ foreign_parts_only: true }), english()]);
  assert.equal(movieHash(131072, start, end), '0000000000020003');
  const [a, b] = await Promise.all([provider.find(url), provider.find(url)]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { status: 'matched', subtitleTracks: [{ language: 'en', label: 'English (OpenSubtitles)', vtt: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nA fixture cue.\n' }] });
  assert.equal(calls.length, 5);
  const query = new URL(calls[2].value);
  assert.equal(query.searchParams.get('moviehash'), '0000000000020003');
  assert.equal(query.searchParams.get('moviehash_match'), 'only');
  assert.equal(calls[3].options.body, '{"file_id":42}');
  assert.equal(calls[4].options.headers, undefined);
  assert.equal(calls[4].options.allowHost('opensubtitles.com.example'), false);
  await provider.find(url);
  assert.equal(calls.length, 5);
});

test('no compatible range or exact match leaves playback without an automatic track', async () => {
  for (const badRange of [false, true]) {
    const { provider, calls } = fixture([english({ moviehash_match: false })], badRange);
    assert.deepEqual(await provider.find(url), { status: badRange ? 'fingerprint_unavailable' : 'no_exact_english_match', subtitleTracks: [],
      ...(badRange ? { fingerprintRange: 'last_64k' } : {}) });
    assert.equal(calls.length, badRange ? 2 : 3);
  }
  assert.equal(toWebVtt('WEBVTT\n\nno cues'), null);
  assert.equal(toWebVtt('not a subtitle'), null);
});

test('short-lived lookup tickets are device-bound and exclude Adult', () => {
  const { provider, expire } = fixture([]);
  const id = provider.issue(url, 'device-a', 'anime');
  assert.equal(provider.readTicket(id, 'device-b'), null);
  assert.equal(provider.readTicket(id, 'device-a').section, 'anime');
  assert.equal(provider.issue(url, 'device-a', 'adult'), null);
  expire();
  assert.equal(provider.readTicket(id, 'device-a'), null);
  assert.equal(createAutomaticSubtitles().issue(url, 'device-a'), null);
});

test('provider errors are distinct from a successful search with no match', async () => {
  for (const [httpStatus, expected] of [[401, 'provider_access_denied'], [429, 'provider_limited'], [503, 'provider_unavailable']]) {
    const client = createAutomaticSubtitles({ apiKey: 'fixture', async read(_value, options) {
      if (options.range === 'bytes=0-65535') return { buffer: start, headers: { 'content-range': 'bytes 0-65535/131072' } };
      if (options.range === 'bytes=65536-131071') return { buffer: end, headers: { 'content-range': 'bytes 65536-131071/131072' } };
      throw Object.assign(new Error('private upstream details'), { httpStatus });
    } });
    assert.deepEqual(await client.find(url), { status: expected, subtitleTracks: [] });
  }
});

test('a transient tail timeout retries only the tail with explicit offsets and a new request signal', async () => {
  const calls = [];
  let previousSignal;
  const client = createAutomaticSubtitles({ apiKey: 'fixture', async read(value, options) {
    calls.push(options.range || new URL(value).pathname);
    if (options.range === 'bytes=0-65535') return { buffer: start, headers: { 'content-range': 'bytes 0-65535/131072' } };
    if (options.range === 'bytes=65536-131071') {
      if (!previousSignal) { previousSignal = options.signal; throw new DOMException('sample timeout','AbortError'); }
      assert.notEqual(options.signal, previousSignal);
      return { buffer: end, headers: { 'content-range': 'bytes 65536-131071/131072' } };
    }
    return { buffer: Buffer.from('{"data":[]}') };
  } });
  const result = await client.find(url);
  assert.equal(result.status, 'no_exact_english_match');
  assert.deepEqual(calls, ['bytes=0-65535', 'bytes=65536-131071', 'bytes=65536-131071', '/api/v1/subtitles']);
});

test('an exhausted media timeout stays distinct from a provider timeout', async () => {
  for (const providerTimeout of [false, true]) {
    const client = createAutomaticSubtitles({ apiKey: 'fixture', async read(_value, options) {
      if (providerTimeout && options.range === 'bytes=0-65535') return { buffer: start, headers: { 'content-range': 'bytes 0-65535/131072' } };
      if (providerTimeout && options.range === 'bytes=65536-131071') return { buffer: end, headers: { 'content-range': 'bytes 65536-131071/131072' } };
      throw new DOMException('fixture timeout','TimeoutError');
    } });
    const result = await client.find(url);
    assert.equal(result.status, providerTimeout ? 'provider_unavailable' : 'fingerprint_timeout');
    assert.equal(result.fingerprintRange, providerTimeout ? undefined : 'first_64k');
  }
});

test('a timeout on the explicit tail range is reported separately and survives the cache', async () => {
  let calls = 0;
  const client = createAutomaticSubtitles({ apiKey: 'fixture', async read(_value, options) {
    calls++;
    if (options.range === 'bytes=0-65535') return { buffer: start, headers: { 'content-range': 'bytes 0-65535/131072' } };
    assert.equal(options.range, 'bytes=65536-131071');
    throw new DOMException('private upstream details', 'TimeoutError');
  } });
  const expected = { status: 'fingerprint_timeout', subtitleTracks: [], fingerprintRange: 'last_64k' };
  assert.deepEqual(await client.find(url), expected);
  assert.deepEqual(await client.find(url), expected);
  assert.equal(calls, 3);
});
