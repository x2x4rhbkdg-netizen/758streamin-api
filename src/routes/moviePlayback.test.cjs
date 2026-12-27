const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createSourceCapabilities } = require('../utils/movieSourceSessions.cjs');
const { createPlaybackTickets } = require('../utils/moviePlaybackTickets.cjs');
const { subtitleSourceKey } = require('../utils/movieSubtitles.cjs');

function fixture(settings, automatic, readSidecars, env = {}) {
  let handler, subtitles, resolutions = 0;
  const capabilities = createSourceCapabilities('test-secret');
  const context = { module: { exports: {} }, URL, process: { env: { JWT_SECRET: 'test-secret', MOVIE_WEBVTT_DIR: readSidecars ? '/fixtures' : undefined, ...env } }, require(name) {
    if (name === 'express') return { Router: () => ({ post(path, _auth, callback) { if (path === "/movies/resolve") handler = callback; else subtitles = callback; } }) };
    if (name.includes('authJwt')) return { authJwt() {} };
    if (name.includes('movieSettings')) return { readMovieSettings: async () => settings };
    if (name.includes('movieResolver')) return { resolveMovieSource: async () => {
      resolutions++; return { provider: 'Premiumize', protectedPlaybackUrl: 'https://cdn.example/anime.mp4' };
    } };
    if (name.includes('movieSourceSessions')) return capabilities;
    if (readSidecars && name.includes('movieSubtitles')) return { readMovieSubtitles: readSidecars, subtitleSourceKey };
    if (name.includes('moviePlaybackTickets')) return { createPlaybackTickets };
    if (automatic && name.includes('automaticMovieSubtitles')) return { createAutomaticSubtitles: () => automatic };
    return require(name);
  } };
  vm.runInNewContext(fs.readFileSync(require.resolve('./moviePlayback.routes.cjs'), 'utf8'), context);
  return { capabilities, async run(body, route = handler, device = 1) {
    const res = { code: 200, set() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await route({ device: { device_id: device }, body }, res);
    return { code: res.code, body: res.body, resolutions };
  }, getSubtitle(body, device) { return this.run(body, subtitles, device); } };
}

test('playback access comes from signed Anime scope, not editable request fields', async () => {
  const hash = 'a'.repeat(40);
  const allowed = fixture({ enabled: false, anime_enabled: true });
  const source_token = allowed.capabilities.issueSource(1, hash, { type: 'movie', section: 'anime', tmdb_id: 10 });
  const result = await allowed.run({ type: 'movie', hash, source_token, provider: 'Premiumize', section: 'movies' });
  assert.equal(result.code, 200); assert.equal(result.resolutions, 1);
  const ticket = new URL(result.body.playbackUrl).pathname.split('/').pop();
  assert.equal(createPlaybackTickets('test-secret').read(ticket).section, 'anime');
  const denied = fixture({ enabled: true, anime_enabled: false });
  assert.equal((await denied.run({ type: 'movie', hash, source_token })).code, 403);
  const ordinary = allowed.capabilities.issueSource(1, hash, { type: 'movie' });
  const bypass = await allowed.run({ type: 'movie', hash, source_token: ordinary, section: 'anime' });
  assert.equal(bypass.code, 403); assert.equal(bypass.resolutions, 1);
});

test('subtitle lookup is separate from opening the protected video and rechecks signed section and device access', async () => {
  const settings = { enabled: true, anime_enabled: true };
  let calls = 0;
  const automatic = {
    issue(url, device, section) { return "fixture"; },
    readTicket(ticket, device) { return ticket === "fixture" && device === 1 ? { url: "https://cdn.example/anime.mp4", section: "anime" } : null; },
    async find() { calls++; return { status: 'matched', subtitleTracks: [{ language: "en", label: "English", vtt: "WEBVTT\n" }] }; },
  };
  const api = fixture(settings, automatic);
  const hash = "a".repeat(40);
  const source_token = api.capabilities.issueSource(1, hash, {type:"series", section:"anime", season_int:1, episode_int:2});
  const resolved = await api.run({type:"series", hash, source_token, season_int:1, episode_int:2, provider:"Premiumize"});
  assert.equal(resolved.code, 200);
  assert.equal(resolved.body.subtitleLookupTicket, "fixture");
  assert.equal(calls, 0);
  const ticket = new URL(resolved.body.playbackUrl).pathname.split("/").pop();
  assert.equal(createPlaybackTickets("test-secret").read(ticket).url, "https://cdn.example/anime.mp4");
  assert.equal((await api.getSubtitle({ticket:"fixture"}, 2)).code, 404);
  settings.anime_enabled = false;
  assert.equal((await api.getSubtitle({ticket:"fixture"}, 1)).code, 403);
  assert.equal(calls, 0);
  settings.anime_enabled = true;
  const result = await api.getSubtitle({ticket:"fixture"}, 1);
  assert.equal(result.code, 200);
  assert.equal(result.body.subtitleTracks[0].language, "en");
  assert.equal(result.body.subtitleLookupStatus, 'matched');
  assert.equal(calls, 1);
});

test('a newly registered English sidecar is delivered using the existing exact-source ticket', async () => {
  const hash = 'a'.repeat(40);
  let ready = false;
  const url = 'https://cdn.example/anime.mp4';
  const api = fixture({ enabled: true, anime_enabled: true }, undefined, async (_root, input, playbackUrl) => {
    assert.equal(input.hash, hash);
    assert.equal(input.type, 'series');
    assert.equal(input.episode_int, 2);
    assert.equal(input.season_int, 1);
    assert.equal(playbackUrl, url);
    return ready ? [
      { language: 'en', vtt: 'WEBVTT\n' }, { language: 'fr', vtt: 'WEBVTT\n' },
    ] : [];
  });
  const source_token = api.capabilities.issueSource(1, hash, { type: 'series', section: 'anime', season_int: 1, episode_int: 2 });
  const { body } = await api.run({ type: 'series', hash, source_token, season_int: 1, episode_int: 2 });
  assert.ok(body.subtitleLookupTicket);
  const req = { ticket: body.subtitleLookupTicket, hash: 'b'.repeat(40), episode_int: 1 };
  ready = true;
  assert.equal((await api.getSubtitle(req, 2)).code, 404);
  const res = await api.getSubtitle(req, 1);
  assert.equal(res.code, 200);
  assert.equal(res.resolutions, 1);
  assert.equal(res.body.subtitleLookupStatus, 'sidecar_matched');
  assert.deepEqual(res.body.subtitleTracks.map(t => t.language), ['en']);
});

test('subtitle media budget is bound to the resolved source, not a client-supplied override key', async () => {
  const hash = 'a'.repeat(40);
  const input = { type: 'series', section: 'anime', season_int: 1, episode_int: 18 };
  const url = 'https://cdn.example/anime.mp4';
  const key = subtitleSourceKey({ ...input, hash }, url);
  const unrelated = 'f'.repeat(64);
  let ticket;
  const automatic = {
    issue(resolvedUrl, _device, section, _sidecar, _release, embeddedSourceKey) {
      assert.equal(embeddedSourceKey, key);
      ticket = { url: resolvedUrl, section, embeddedSourceKey };
      return 'fixture';
    },
    readTicket(value, device) { return value === 'fixture' && device === 1 ? ticket : null; },
    async find(resolvedUrl, options) {
      assert.equal(resolvedUrl, url);
      assert.equal(options.embeddedSourceKey, key);
      return { subtitleTracks: [], status: 'embedded_pending' };
    },
  };
  const api = fixture({ enabled: true, anime_enabled: true }, automatic, undefined, {
    MOVIE_EMBEDDED_SUBTITLES: '1', MOVIE_EMBEDDED_SOURCE_LIMITS: JSON.stringify({ [key]: 1600, [unrelated]: 2000 }),
  });
  const source_token = api.capabilities.issueSource(1, hash, input);
  assert.equal((await api.run({ ...input, hash, source_token })).body.subtitleLookupTicket, 'fixture');
  const reply = await api.getSubtitle({ ticket: 'fixture', embeddedSourceKey: unrelated, pollEmbedded: true }, 1);
  assert.equal(reply.code, 200);
  assert.equal(reply.resolutions, 1);
  assert.equal(reply.body.subtitleEmbeddedMediaLimitBytes, 1600 * 1024 * 1024);
});
