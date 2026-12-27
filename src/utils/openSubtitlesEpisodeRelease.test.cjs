const assert = require('node:assert/strict');
const test = require('node:test');
const { createAutomaticSubtitles } = require('./automaticMovieSubtitles.cjs');
const { episodeReleaseFromSource, findEpisodeRelease } = require('./openSubtitlesEpisodeRelease.cjs');

const series = { type: 'series', tmdb_id: 123, imdb_id: 'tt456', season_int: 2, episode_int: 5 };
const releaseName = 'Example.Show.S02E05.Halls.of.Stone.2160p.AMZN.WEB-DL.DDP5.1.H.265-SceneGrp';
const url = 'https://cdn.example/opaque/' + releaseName + '.mkv?private=not-sent';
const source = episodeReleaseFromSource(series, url);
const detail = { feature_type: 'Episode', parent_tmdb_id: 123, parent_imdb_id: 456, season_number: 2, episode_number: 5 };
function row(file_id, overrides = {}) {
  return { attributes: { language: 'en', release: releaseName, feature_details: detail,
    files: [{ file_id, file_name: releaseName + '.eng.srt', cd_number: 1 }], ...overrides } };
}
const page = (n, total_pages, data) => ({ page: n, total_pages, data });

test('only an identifiable release from an authorized episode can drive fallback', () => {
  assert.ok(source);
  assert.deepEqual(source, { tmdb: 123, imdb: 456, season: 2, episode: 5,
    release: 'example show s2e5 halls of stone 2160p amzn web dl ddp5 1 h 265 scenegrp' });
  for (const name of ['Halls.of.Stone', releaseName.replace('-SceneGrp', ''), releaseName.replace('E05', 'E05E06'),
    releaseName.replace('E05', 'E05-E06'), releaseName.replace('E05', 'E06')]) {
    assert.equal(episodeReleaseFromSource(series, 'https://cdn.example/' + name + '.mkv'), null);
  }
  assert.equal(episodeReleaseFromSource({ ...series, type: 'movie' }, url), null);
  assert.equal(episodeReleaseFromSource(series, 'https://cdn.example/path%2F' + releaseName + '.mkv'), null);
});

test('wrong episode, conflicting series identity, wrong release, forced and multi-file tracks are rejected', async () => {
  const rows = [
    row(1, { feature_details: { ...detail, episode_number: 4 } }),
    row(2, { feature_details: { ...detail, parent_imdb_id: 999 } }),
    row(3, { release: releaseName.replace('SceneGrp', 'WrongGrp') }),
    row(4, { foreign_parts_only: true }),
    row(5, { nb_cd: 2 }), row(6, { language: 'es' }),
    row(7, { files: [{ file_id: 7, cd_number: 2 }] }),
    row(8, { files: [{ file_id: 8 }, { file_id: 9 }] }),
    row(10, { feature_details: { ...detail, feature_type: 'Movie' } }),
  ];
  assert.deepEqual(await findEpisodeRelease(source, async () => page(1, 1, rows)), { status: 'no_english_release_match' });
});

test('a duplicate ID is safe, distinct matches on later pages are ambiguous, and truncated listings are skipped', async () => {
  const search = async q => {
    assert.equal(q.get('parent_tmdb_id'), '123');
    assert.equal(q.get('season_number'), '2');
    assert.equal(q.get('episode_number'), '5');
    assert.equal(q.has('query'), false);
    return page(Number(q.get('page')), 2, [row(10)]);
  };
  assert.deepEqual(await findEpisodeRelease(source, search), { fileId: 10 });
  assert.deepEqual(await findEpisodeRelease(source, async q => page(Number(q.get('page')), 2,
    [row(10 + Number(q.get('page')))])), { status: 'ambiguous_english_release' });
  assert.deepEqual(await findEpisodeRelease(source, async () => page(1, 4, [row(10)])), { status: 'release_search_incomplete' });
});

test('the exact match wins; an exact miss or fingerprint failure tries release without leaking the source URL', async () => {
  for (const scenario of ['exact', 'no-hash-match', 'sample-timeout', 'ambiguous']) {
    let releaseSearch = 0, downloads = 0;
    const read = async (value, options) => {
      if (options.range) {
        if (scenario === 'sample-timeout') throw Object.assign(new Error('sample timed out'), { code: 'ETIMEDOUT' });
        return { headers: { 'content-range': options.range.replace('=', ' ') + '/131072' }, buffer: Buffer.alloc(65536) };
      }
      const dest = new URL(value);
      assert.equal(value.includes('not-sent'), false);
      assert.equal(value.includes('cdn.example'), false);
      let response;
      if (dest.pathname.endsWith('/subtitles')) {
        if (dest.searchParams.has('moviehash')) {
          assert.equal(dest.searchParams.get('moviehash_match'), 'only');
          response = { data: scenario === 'exact' ? [row(10, { moviehash_match: true })] : [] };
        } else {
          releaseSearch++;
          response = page(1, 1, scenario === 'ambiguous' ? [row(12), row(13)] : [row(12)]);
        }
      } else if (dest.pathname.endsWith('/download')) {
        downloads++;
        assert.equal(JSON.parse(options.body).file_id, scenario === 'exact' ? 10 : 12);
        response = { link: 'https://opensubtitles.com/download/test' };
      } else return { buffer: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nFixture\n') };
      return { buffer: Buffer.from(JSON.stringify(response)) };
    };
    const svc = createAutomaticSubtitles({ apiKey: 'test', read });
    const out = await svc.find(url, { episodeRelease: source });
    assert.equal(releaseSearch, scenario === 'exact' ? 0 : 1);
    assert.equal(downloads, scenario === 'ambiguous' ? 0 : 1);
    if (scenario === 'exact') assert.equal(out.status, 'matched');
    else if (scenario === 'ambiguous') {
      assert.equal(out.status, 'no_exact_english_match');
      assert.equal(out.releaseStatus, 'ambiguous_english_release');
    } else {
      assert.equal(out.status, 'release_matched');
      assert.match(out.subtitleTracks[0].vtt, /^WEBVTT/);
    }
  }
});

test('a signed season pack can match only the resolved single episode and exact pack', async () => {
  const pack = 'Example.Show.S02.Hybrid.MULTI.2160p.WEB-DL.DV.HDR.H265-SceneGrp';
  const generic = 'https://cdn.example/opaque/S02E05.mkv?private=not-sent';
  const fromPack = episodeReleaseFromSource({ ...series, subtitle_release: pack }, generic);
  assert.ok(fromPack?.packRelease);
  assert.equal(episodeReleaseFromSource(series, generic), null);
  assert.equal(episodeReleaseFromSource({ ...series, subtitle_release: pack }, generic.replace('E05', 'E06')), null);
  assert.equal(episodeReleaseFromSource({ ...series, subtitle_release: pack.replace('S02', 'S02-S03') }, generic), null);
  const options = [
    row(21, { release: pack, files: [{ file_id: 21, file_name: 'S02E06.en.srt' }] }),
    row(22, { release: pack.replace('SceneGrp', 'WrongGrp'), files: [{ file_id: 22, file_name: 'S02E05.srt' }] }),
    row(23, { release: pack, files: [{ file_id: 23, file_name: 'S02E05.eng.srt' }] }),
  ];
  assert.deepEqual(await findEpisodeRelease(fromPack, async () => page(1, 1, options)), { fileId: 23 });
});

test('an explicitly complete first page may omit the page echo, but incomplete results never select a match', async () => {
  assert.deepEqual(await findEpisodeRelease(source, async () =>
    ({ total_pages: 0, total_count: 0, data: [] })), { status: 'no_english_release_match' });
  assert.deepEqual(await findEpisodeRelease(source, async () =>
    ({ total_pages: 1, total_count: 1, data: [row(12)] })), { fileId: 12 });
  for (const value of [
    { total_pages: 1, total_count: 2, data: [row(12)] },
    { total_pages: 2, total_count: 1, data: [row(12)] },
    { page: 2, total_pages: 1, total_count: 1, data: [row(12)] },
  ]) {
    assert.deepEqual(await findEpisodeRelease(source, async () => value), { status: 'release_search_incomplete' });
  }
});

test('follows a same-endpoint provider redirect without losing the key or allowing a changed search', async () => {
  const { readFileSync } = require('node:fs');
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const { runInNewContext } = require('node:vm');
  const file = require.resolve('./automaticMovieSubtitles.cjs');
  for (const target of ['same', 'external', 'changed-query']) {
    const observed = [];
    const module = { exports: {} };
    const stubHttps = { request(dest, options, deliver) {
      const req = new EventEmitter();
      req.end = () => queueMicrotask(() => {
        observed.push({ host: dest.host, path: dest.pathname, key: options.headers['Api-Key'] });
        let status = 200, headers = {}, content;
        if (options.headers.Range) {
          status = 206;
          headers = { 'content-range': options.headers.Range.replace('=', ' ') + '/131072' };
          content = Buffer.alloc(65536);
        } else if (dest.searchParams.has('moviehash')) content = Buffer.from('{"data":[]}');
        else if (!dest.pathname.endsWith('/')) {
          const next = new URL(dest.href);
          next.pathname += '/';
          if (target === 'external') next.hostname = 'other.example';
          if (target === 'changed-query') next.searchParams.set('query', 'other release');
          status = 302;
          headers = { location: next.href };
          content = Buffer.alloc(0);
        } else content = Buffer.from('{"total_count":0,"total_pages":0,"page":1,"data":[]}');
        deliver(Object.assign(Readable.from([content]), { statusCode: status, headers }));
      });
      return req;
    } };
    runInNewContext(readFileSync(file, 'utf8'), {
      module, URL, URLSearchParams, Buffer, AbortSignal, setTimeout, clearTimeout,
      require(name) {
        if (name === 'node:https') return stubHttps;
        if (name === 'node:dns/promises') return { lookup: async () => [{ address: '8.8.8.8', family: 4 }] };
        return require(name);
      },
    });
    const result = await module.exports.createAutomaticSubtitles({apiKey:'test-key'}).find(url, {episodeRelease:source});
    assert.equal(result.releaseStatus, target === 'same' ? 'no_english_release_match' : 'provider_unavailable');
    if (target === 'same') assert.ok(observed.some(r => r.path.endsWith('/subtitles/') && r.key === 'test-key'));
    else {
      assert.equal(result.releaseFailure.reason, 'provider_redirect_rejected');
      assert.equal(result.releaseFailure.httpStatus, 302);
      assert.equal(observed.some(r => r.path.endsWith('/subtitles/')), false);
    }
    assert.ok(observed.every(r => r.host !== 'other.example'));
  }
});

test('release errors identify the failed step without leaking the provider response', async () => {
  for (const scenario of ['invalid_json', 'download_http']) {
    const svc = createAutomaticSubtitles({
      apiKey: 'test',
      async read(value, opts) {
        if (opts.range) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
        const path = new URL(value).pathname;
        if (path.endsWith('/download')) throw Object.assign(new Error('credential and signed link not for clients'), { httpStatus: 503 });
        return { buffer: Buffer.from(scenario === 'invalid_json' ? '<html>bad gateway</html>' :
          JSON.stringify(page(1, 1, [row(12)]))) };
      },
    });
    const result = await svc.find(url, { episodeRelease: source });
    assert.equal(result.releaseStatus, 'provider_unavailable');
    assert.deepEqual(result.releaseFailure, scenario === 'invalid_json'
      ? { stage: 'search', reason: 'invalid_provider_json' }
      : { stage: 'download_link', reason: 'provider_http_error', httpStatus: 503 });
  }
});

test('verified Kitsu parent mapping uses the signed IMDb season rather than the local episode group', async () => {
  const kitsu = { type: 'series', section: 'anime', kitsu_id: 'kitsu:45857', video_id: 'kitsu:45857:1',
    season_int: 1, episode_int: 1, mapped_season: 2, mapped_episode: 1 };
  const file = 'Jujutsu.Kaisen.S02E01.Hidden.Inventory.1080p.WEB-DL-Fixture';
  const sourceUrl = 'https://cdn.example/' + file + '.mkv';
  const mapped = episodeReleaseFromSource(kitsu, sourceUrl);
  assert.equal(mapped.imdb, 12343534);
  assert.equal(mapped.tmdb, null);
  assert.equal(mapped.season, 2);
  assert.equal(mapped.episode, 1);
  assert.equal(kitsu.season_int, 1);
  for (const overrides of [{ mapped_season: 1 }, { mapped_episode: 2 }, { video_id: 'kitsu:45857:2' },
    { episode_int: 24, mapped_episode: 24, video_id: 'kitsu:45857:24' },
    { kitsu_id: 'kitsu:999', video_id: 'kitsu:999:1', imdb_id: 'tt12343534' }, { section: 'series' }]) {
    assert.equal(episodeReleaseFromSource({ ...kitsu, ...overrides }, sourceUrl), null);
  }
  assert.equal(episodeReleaseFromSource(kitsu, sourceUrl.replace('S02E01', 'S01E01')), null);
  const match = row(42, { release: file, files: [{ file_id: 42, file_name: file + '.en.srt' }],
    feature_details: { feature_type: 'Episode', parent_imdb_id: 12343534, season_number: 2, episode_number: 1 } });
  assert.deepEqual(await findEpisodeRelease(mapped, async query => {
    assert.equal(query.get('parent_imdb_id'), '12343534');
    assert.equal(query.get('season_number'), '2');
    assert.equal(query.get('episode_number'), '1');
    return page(1, 1, [match]);
  }), { fileId: 42 });
});

test('bracketed Anime release fingerprints require the same group, CRC and episode', async () => {
  const kitsu = { type: 'series', section: 'anime', kitsu_id: 'kitsu:45857', video_id: 'kitsu:45857:1',
    season_int: 1, episode_int: 1, mapped_season: 2, mapped_episode: 1 };
  const name = '[Fixture] Jujutsu Kaisen - S02E01 [English Dub] [CR WEB-DL 1080p] [102AE8C4]';
  const makeSource = (value) => episodeReleaseFromSource(kitsu, 'https://cdn.example/' + encodeURIComponent(value + '.mkv'));
  const mapped = makeSource(name);
  assert.ok(mapped);
  assert.equal(makeSource(name.replace(' [102AE8C4]', '')), null);
  const asRow = (release) => row(42, { release, files: [{ file_id: 42, file_name: release + '.en.srt' }],
    feature_details: { feature_type: 'Episode', parent_imdb_id: 12343534, season_number: 2, episode_number: 1 } });
  assert.deepEqual(await findEpisodeRelease(mapped, async () => page(1, 1, [asRow(name)])), { fileId: 42 });
  for (const variant of [name.replace('102AE8C4', '102AE8C5'),
    name.replace('Fixture', 'AnotherGroup'), name.replace('S02E01', 'S02E02')]) {
    assert.deepEqual(await findEpisodeRelease(mapped, async () => page(1, 1, [asRow(variant)])),
      { status: 'no_english_release_match' });
  }
});
