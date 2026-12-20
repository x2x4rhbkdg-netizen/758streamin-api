const assert = require('node:assert/strict');
const test = require('node:test');
const { catalogPath, sendStarterMusicCatalog, starterMusicCatalogUrl } = require('./starterMusicCatalog.cjs');

test('starter endpoint returns the complete CC0 album with direct HTTPS audio', () => {
  const response = {
    set(name, value) { assert.equal(name, 'Cache-Control'); assert.match(value, /public/); return this; },
    json(body) { return body; },
  };
  const catalog = sendStarterMusicCatalog({}, response);
  assert.equal(catalog.version, 1);
  assert.equal(catalog.tracks.length, 32);
  assert.equal(new Set(catalog.tracks.map(track => track.id)).size, 32);
  catalog.tracks.forEach((track, index) => {
    assert.equal(track.track_number, index + 1);
    assert.equal(track.license, 'CC0-1.0');
    assert.equal(new URL(track.audio_url).origin, 'https://upload.wikimedia.org');
    assert.equal(new URL(track.audio_url).search, '');
  });
  assert.equal(new URL(starterMusicCatalogUrl()).pathname, catalogPath);
});
