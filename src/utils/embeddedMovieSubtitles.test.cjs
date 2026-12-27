const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');
const { setImmediate: tick } = require('node:timers/promises');
const test = require('node:test');
const { createEmbeddedExtractor, embeddedMediaBudget, embeddedAdaptiveMediaCeiling, englishTextTrack, MAX_EMBEDDED_VTT_BYTES } = require('./embeddedMovieSubtitles.cjs');
const { createAutomaticSubtitles } = require('./automaticMovieSubtitles.cjs');

const sample = 'WEBVTT\n\n00:00:00.500 --> 00:00:01.500\nCaption fixture\n';
test('prefers default English text and rejects forced, commentary and image tracks', () => {
  const track = (index, language, codec_name, disposition = {}) => ({ index, codec_name, tags: { language }, disposition });
  assert.equal(englishTextTrack([
    track(1, 'spa', 'subrip', { default: 1 }), track(2, 'eng', 'hdmv_pgs_subtitle', { default: 1 }),
    track(3, 'eng', 'subrip', { forced: 1 }), track(4, 'eng', 'ass', { comment: 1 }),
    track(5, 'en', 'mov_text'), track(27, 'eng', 'subrip', { default: 1 }),
  ]).index, 27);
});

test('queues once for an exact source and never calls the provider after extraction', async () => {
  let resolve, calls = 0;
  const extractor = createAutomaticSubtitles({
    apiKey: 'test', read: async () => assert.fail('provider must not run'),
    extractEmbedded() { calls++; return new Promise(done => { resolve = done; }); },
  });
  const url = 'https://example.com/one.mkv', mode = { pollEmbedded: true };
  assert.ok(extractor.issue(url, 'device', 'series'));
  assert.equal(extractor.issue(url, 'device', 'adult'), null);
  assert.equal((await extractor.find(url, mode)).status, 'embedded_pending');
  assert.equal((await extractor.find(url, mode)).status, 'embedded_pending');
  assert.equal(calls, 1);
  resolve(sample);
  await tick();
  const result = await extractor.find(url, mode);
  assert.equal(result.status, 'embedded_matched');
  assert.equal(result.subtitleTracks[0].vtt, sample);
  assert.equal((await extractor.find('https://example.com/two.mkv', mode)).status, 'embedded_pending');
});

test('an extraction failure still runs the existing exact-match fallback', async () => {
  let samples = 0, searched = false;
  const size = 131072;
  const extractor = createAutomaticSubtitles({
    apiKey: 'test',
    async extractEmbedded() { throw Object.assign(new Error('media budget reached'), { code: 'embedded_limit', limit: 'media_bytes', phase: 'extraction', mediaLimitBytes: 1024 ** 3 }); },
    async read(url, { range }) {
      if (range) {
        samples++;
        return { buffer: Buffer.alloc(65536), headers: { 'content-range': `${range.replace('=', ' ')}/${size}` } };
      }
      searched = new URL(url).searchParams.get('moviehash_match') === 'only';
      return { buffer: Buffer.from('{"data":[]}'), headers: {} };
    },
  });
  const url = 'https://example.com/one.mkv', mode = { pollEmbedded: true };
  assert.equal((await extractor.find(url, mode)).status, 'embedded_pending');
  await tick();
  const fallback = await extractor.find(url, mode);
  assert.equal(fallback.status, 'no_exact_english_match');
  assert.equal(fallback.embeddedStatus, 'embedded_limit');
  assert.equal(fallback.embeddedLimit, 'media_bytes');
  assert.equal(fallback.embeddedPhase, 'extraction');
  assert.equal(fallback.embeddedEffectiveMediaLimitBytes, 1024 ** 3);
  assert.equal(samples, 2);
  assert.ok(searched);
});

test('extracts real Matroska captions through the range relay and enforces its byte cap', async t => {
  if (['ffmpeg', 'ffprobe'].some(binary => spawnSync(binary, ['-version']).status !== 0)) {
    return t.skip('ffmpeg and ffprobe are required for the media fixture');
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'embedded-captions-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const captions = path.join(dir, 'sample.srt'), movie = path.join(dir, 'sample.mkv');
  await fs.writeFile(captions, '1\n00:00:00,500 --> 00:00:01,500\nCaption fixture\n');
  const fixture = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:rate=10:duration=2',
    '-i', captions, '-c:v', 'ffv1', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng',
    '-disposition:s:0', 'default', movie], { encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);
  const data = await fs.readFile(movie);
  const open = async (_url, range) => {
    const start = Number(/^bytes=(\d+)-$/.exec(range)[1]);
    const body = Readable.from([data.subarray(start)]);
    body.statusCode = 206;
    body.headers = { 'content-range': `bytes ${start}-${data.length - 1}/${data.length}`,
      'content-length': String(data.length - start), etag: '"fixture"' };
    return body;
  };
  const url = 'https://example.com/movie.mkv';
  let attempts = 0;
  const transientThenChunked = async (...args) => {
    if (++attempts === 1) throw Object.assign(new Error('temporary upstream failure'), { code: 'ETIMEDOUT' });
    const response = await open(...args);
    delete response.headers['content-length'];
    return response;
  };
  assert.match(await createEmbeddedExtractor({ open: transientThenChunked })(url), /Caption fixture/);
  assert.ok(attempts >= 3);
  await assert.rejects(createEmbeddedExtractor({ open, ffprobe: path.join(dir, 'missing-ffprobe') })(url),
    { code: 'embedded_dependency_unavailable' });
  let retries = 0;
  await assert.rejects(createEmbeddedExtractor({ open: async () => {
    retries++;
    return Object.assign(Readable.from([]), { statusCode: 504, headers: {} });
  } })(url), { code: 'embedded_upstream_timeout' });
  assert.equal(retries, 2);
  await assert.rejects(createEmbeddedExtractor({ open, maxBytes: 32 })(url), { code: 'embedded_limit', limit: 'media_bytes' });
  assert.equal(await createEmbeddedExtractor({ open })('https://example.com/feed.m3u8'), null);
});

test('can deliver a large complete embedded WebVTT while older clients retain provider fallback', async () => {
  const vtt = sample + ('\n00:00:02.000 --> 00:00:03.000\nLong caption fixture\n').repeat(6000);
  assert.ok(Buffer.byteLength(vtt) > 256 * 1024);
  const svc = createAutomaticSubtitles({ extractEmbedded: async () => vtt, apiKey: 'fixture',
    async read(_url, request) {
      if (request.range) return { headers: { 'content-range': request.range.replace('=', ' ') + '/131072' }, buffer: Buffer.alloc(65536) };
      return { buffer: Buffer.from('{"data":[]}') };
    },
  });
  const url = 'https://example.com/embed.mkv', mode = { pollEmbedded: true, largeEmbeddedVtt: true };
  assert.equal((await svc.find(url, mode)).status, 'embedded_pending');
  await tick();
  const supported = await svc.find(url, mode);
  assert.equal(supported.status, 'embedded_matched');
  assert.equal(supported.subtitleTracks[0].vtt, vtt);
  const legacy = await svc.find(url, { pollEmbedded: true });
  assert.equal(legacy.status, 'no_exact_english_match');
  assert.equal(legacy.embeddedLimit, 'webvtt_output');
  assert.equal(legacy.subtitleTracks.length, 0);
});

test('does not publish embedded subtitle output over the extractor ceiling', async () => {
  const svc = createAutomaticSubtitles({ extractEmbedded: async () => sample + 'x'.repeat(MAX_EMBEDDED_VTT_BYTES) });
  const url = 'https://example.com/over-limit.mkv', mode = { pollEmbedded: true, largeEmbeddedVtt: true };
  assert.equal((await svc.find(url, mode)).status, 'embedded_pending');
  await tick();
  const outcome = await svc.find(url, mode);
  assert.equal(outcome.embeddedStatus, 'embedded_limit');
  assert.equal(outcome.embeddedLimit, 'webvtt_output');
  assert.equal(outcome.subtitleTracks.length, 0);
});

test('tracks larger than 1 MiB require an explicit larger client budget', async () => {
  const vtt = sample + ('\n00:00:02.000 --> 00:00:03.000\nCaption fixture\n').repeat(90000);
  assert.ok(Buffer.byteLength(vtt) > 3 * 1024 * 1024);
  assert.ok(Buffer.byteLength(vtt) < MAX_EMBEDDED_VTT_BYTES);
  const svc = createAutomaticSubtitles({ extractEmbedded: async () => vtt });
  const url = 'https://example.com/long-embedded.mkv';
  assert.equal((await svc.find(url, { pollEmbedded: true })).status, 'embedded_pending');
  await tick();
  const legacy = await svc.find(url, { pollEmbedded: true, largeEmbeddedVtt: true });
  assert.equal(legacy.embeddedLimit, 'webvtt_output');
  assert.equal(legacy.subtitleTracks.length, 0);
  const current = await svc.find(url, { pollEmbedded: true, maxEmbeddedVttBytes: MAX_EMBEDDED_VTT_BYTES });
  assert.equal(current.status, 'embedded_matched');
  assert.equal(current.subtitleTracks[0].vtt, vtt);
});

test('a media budget override applies only to the allowlisted source and remains bounded', () => {
  const selected = 'a'.repeat(64), other = 'b'.repeat(64), over = 'c'.repeat(64);
  const limits = embeddedMediaBudget(1024, JSON.stringify({ [selected]: 1600, [other]: 512, [over]: 4096 }));
  const mib = 1024 * 1024;
  assert.equal(limits(selected), 1600 * mib);
  assert.equal(limits(other), 1024 * mib);
  assert.equal(limits(over), 1024 * mib);
  assert.equal(limits(undefined), 1024 * mib);
  assert.equal(embeddedMediaBudget(1024, 'bad value')(selected), 1024 * mib);
});

test('adaptive media ceiling defaults to 2 GiB and can be disabled or configured', () => {
  const mib = 1024 * 1024;
  assert.equal(embeddedAdaptiveMediaCeiling(undefined), 2048 * mib);
  assert.equal(embeddedAdaptiveMediaCeiling(0), 0);
  assert.equal(embeddedAdaptiveMediaCeiling(3072), 3072 * mib);
  assert.equal(embeddedAdaptiveMediaCeiling(8193), 2048 * mib);
});

test('validated source size raises the budget only after a successful English probe', async () => {
  const source = 'https://example.com/arbitrary.mkv';
  const size = 120;
  const read = (local, start) => new Promise((resolve, reject) => {
    const req = http.get(local, { headers: { Range: `bytes=${start}-` } }, async res => {
      try { for await (const chunk of res) { /* Drain the relay to emulate FFmpeg. */ } resolve(); }
      catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
  const open = async (_url, range) => {
    const start = Number(/^bytes=(\d+)-$/.exec(range)[1]);
    return Object.assign(Readable.from([Buffer.alloc(size - start)]), { statusCode: 206, headers: {
      'content-range': `bytes ${start}-${size - 1}/${size}`, 'content-length': String(size - start),
    } });
  };
  const fixture = ({ adaptiveMaxBytes, language = 'eng', extraRead = false, swallowLimit = false, probeOffset = 104, seekAllowanceBytes = 0 }) => {
    let conversions = 0;
    return { conversions: () => conversions, extract: createEmbeddedExtractor({
      maxBytes: 64, adaptiveMaxBytes, seekAllowanceBytes, open, async run(binary, args) {
        if (binary === 'ffprobe') {
          await read(args.at(-1), probeOffset);
          return JSON.stringify({ streams: [{ index: 27, codec_name: 'subrip', tags: { language } }] });
        }
        conversions++;
        assert.ok(args.includes('-nofind_stream_info'));
        const local = args[args.indexOf('-i') + 1];
        try {
          await read(local, 0);
          if (extraRead) await read(local, 104);
        } catch (error) { if (!swallowLimit) throw error; }
        return sample;
      },
    }) };
  };
  const adaptive = fixture({ adaptiveMaxBytes: 160 });
  assert.equal(await adaptive.extract(source), sample);
  const cap = { code: 'embedded_limit', limit: 'media_bytes' };
  await assert.rejects(fixture({ adaptiveMaxBytes: 0 }).extract(source), cap);
  await assert.rejects(fixture({ adaptiveMaxBytes: 128, seekAllowanceBytes: 100 }).extract(source),
    { ...cap, phase: 'extraction', mediaLimitBytes: 128 });
  assert.equal(await fixture({ adaptiveMaxBytes: 160, extraRead: true, seekAllowanceBytes: 16 }).extract(source), sample);
  await assert.rejects(fixture({ adaptiveMaxBytes: 160, extraRead: true, swallowLimit: true }).extract(source), cap);
  const noEnglish = fixture({ adaptiveMaxBytes: 160, language: 'jpn' });
  await assert.rejects(noEnglish.extract(source), { code: 'embedded_no_english' });
  assert.equal(noEnglish.conversions(), 0);
  const oversizedProbe = fixture({ adaptiveMaxBytes: 160, probeOffset: 0 });
  await assert.rejects(oversizedProbe.extract(source), { ...cap, phase: 'probe', mediaLimitBytes: 64 });
  assert.equal(oversizedProbe.conversions(), 0);
});
