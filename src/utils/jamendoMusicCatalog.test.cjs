const assert = require('node:assert/strict');
const test = require('node:test');
const { createJamendoCatalogHandler, jamendoCatalogPath, jamendoMusicCatalogUrl } = require('./jamendoMusicCatalog.cjs');

const key = 'test-only-client';
const audio = 'https://prod-1.storage.jamendo.com/?trackid=42&format=mp32';
const success = () => Response.json({ headers: { status: 'success' }, results: [{
  id: '10', name: 'Album', artist_name: 'Artist',
  image: 'https://usercontent.jamendo.com/?type=album&id=10', tracks: [
    { id: '42', name: 'Song', audio, position: '1', duration: '95' },
    { id: '42', name: 'Duplicate', audio },
    { id: '43', name: 'Unsafe', audio: 'http://prod-1.storage.jamendo.com/track' },
    { id: '44', name: 'Third party', audio: 'https://jamendo.com.example.org/track' },
    { id: '45', name: 'Embedded credential', audio: `${audio}&private=${key}` },
    { id: '46', name: 'No stream', audiodownload: audio },
  ],
}] });

const response = () => ({
  statusCode: 200,
  set(name, value) { this[name] = value; return this; },
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('uses the official album API and only returns native play URLs and credits', async () => {
  let calls = 0;
  const handler = createJamendoCatalogHandler({ getClientId: () => key, fetcher: async (url, init) => {
    calls++;
    assert.equal(url.origin, 'https://api.jamendo.com');
    assert.equal(url.searchParams.get('client_id'), key);
    assert.equal(init.redirect, 'error');
    if (url.pathname === '/v3.0/albums/') return Response.json({ headers: { status: 'success' }, results: [{ id: '10' }] });
    assert.equal(url.pathname, '/v3.0/albums/tracks/');
    assert.equal(url.searchParams.get('id'), '10');
    return success();
  } });
  const [output] = await Promise.all([handler({}, response()), handler({}, response())]);
  assert.equal(calls, 2);
  assert.equal(output.statusCode, 200);
  assert.equal(output.body.version, 1);
  assert.equal(output.body.tracks.length, 1);
  assert.equal(output.body.tracks[0].audio_url, audio);
  assert.equal(output.body.tracks[0].source_url, 'https://www.jamendo.com/track/42');
  assert.equal(output.body.tracks[0].album_id, 'jamendo-album-10');
  assert.equal(output.body.tracks[0].duration_seconds, 95);
  assert.equal(JSON.stringify(output.body).includes(key), false);
  assert.equal(new URL(jamendoMusicCatalogUrl()).pathname, jamendoCatalogPath);
});

test('missing and rejected credentials fail without exposing upstream details', async () => {
  let currentKey = '';
  let clock = 0;
  let calls = 0;
  const handler = createJamendoCatalogHandler({ getClientId: () => currentKey, now: () => clock,
    fetcher: async () => {
      calls++;
      return calls === 1 ? Response.json({ headers: { status: 'failed', error_message: key } }) : success();
    } });
  assert.equal((await handler({}, response())).statusCode, 404);
  assert.equal(calls, 0);
  currentKey = key;
  const failed = await handler({}, response());
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.body.error, 'Jamendo catalog unavailable');
  assert.equal((await handler({}, response())).statusCode, 502);
  assert.equal(calls, 1);
  clock = 31000;
  assert.equal((await handler({}, response())).statusCode, 200);
});

test('pages on upstream album IDs, preserving ranking, and caches queries separately', async () => {
  const calls = [];
  const handler = createJamendoCatalogHandler({ getClientId: () => key, fetcher: async url => {
    const offset = Number(url.searchParams.get('offset'));
    calls.push(url.pathname);
    if (url.pathname === '/v3.0/albums/') {
      assert.equal(url.searchParams.get('limit'), '18');
      return Response.json({ headers: { status: 'success' }, results: Array.from({ length: offset ? 1 : 18 }, (_, i) => ({ id: 100 + offset + i })) });
    }
    const ids = url.searchParams.get('id').split('+').reverse();
    return Response.json({ headers: { status: 'success' }, results: ids.map(id => ({
      id, name: `Album ${id}`, artist_name: 'Artist', tracks: [{ id, name: 'Track', audio }],
    })) });
  } });
  const first = await handler({}, response());
  const second = await handler({ query: { offset: '18' } }, response());
  assert.equal(first.body.next_offset, 18);
  assert.equal(first.body.tracks.length, 18);
  assert.equal(first.body.tracks[0].album, 'Album 100');
  assert.equal(second.body.next_offset, null);
  assert.equal(second.body.tracks[0].album, 'Album 118');
  await handler({}, response());
  assert.equal(calls.length, 4);
});

test('searches by relevance, hydrates album matches, and returns singles and empty results', async () => {
  const handler = createJamendoCatalogHandler({ getClientId: () => key, fetcher: async url => {
    if (url.pathname === '/v3.0/albums/tracks/') {
      assert.equal(url.searchParams.get('id'), '10');
      return success();
    }
    assert.equal(url.pathname, '/v3.0/tracks/');
    assert.equal(url.searchParams.get('order'), 'relevance');
    const term = url.searchParams.get('search');
    const results = term === 'no match' ? [] : url.searchParams.has('groupby')
      ? [{ album_id: '10' }]
      : [{ id: '54', name: 'Single', artist_name: 'Artist', audio }];
    return Response.json({ headers: { status: 'success' }, results });
  } });
  assert.equal((await handler({ query: { q: ' jazz ' } }, response())).body.tracks[0].album, 'Album');
  const songs = await handler({ query: { q: 'jazz', view: 'songs' } }, response());
  assert.equal(songs.body.tracks[0].title, 'Single');
  assert.equal(songs.body.tracks[0].album_id, undefined);
  assert.deepEqual((await handler({ query: { q: 'no match' } }, response())).body, { version: 1, tracks: [], next_offset: null });
  assert.equal((await handler({ query: { q: ['jazz'] } }, response())).statusCode, 400);
  assert.equal((await handler({ query: { offset: '9007199254740992' } }, response())).statusCode, 400);
  assert.equal((await handler({ query: { view: 'songs', offset: '2424' } }, response())).statusCode, 400);
});

test('continues album browsing past the old cap and accepts five-digit offsets', async () => {
  const offsets = [];
  const handler = createJamendoCatalogHandler({ getClientId: () => key, fetcher: async url => {
    if (url.pathname === '/v3.0/albums/') {
      const offset = Number(url.searchParams.get('offset'));
      offsets.push(offset);
      const results = offset === 10018 ? [] : Array.from({ length: 18 }, (_, i) => ({ id: i + 10 }));
      return Response.json({ headers: { status: 'success' }, results });
    }
    return success();
  } });
  for (const offset of [2400, 2418, 10000]) {
    const output = await handler({ query: { offset: String(offset) } }, response());
    assert.equal(output.statusCode, 200);
    assert.equal(output.body.next_offset, offset + 18);
  }
  const end = await handler({ query: { offset: '10018' } }, response());
  assert.deepEqual(end.body, { version: 1, tracks: [], next_offset: null });
  assert.deepEqual(offsets, [2400, 2418, 10000, 10018]);
});
