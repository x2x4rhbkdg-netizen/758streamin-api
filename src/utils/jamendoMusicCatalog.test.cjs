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
    assert.equal(url.origin + url.pathname, 'https://api.jamendo.com/v3.0/albums/tracks/');
    assert.equal(url.searchParams.get('client_id'), key);
    assert.equal(init.redirect, 'error');
    return success();
  } });
  const [output] = await Promise.all([handler({}, response()), handler({}, response())]);
  assert.equal(calls, 1);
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
