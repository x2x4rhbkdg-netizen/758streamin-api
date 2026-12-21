const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('analytics ingestion stores no Adult title, id, timing or metadata; public activity is retained', async () => {
  let handler;
  const writes = [];
  const router = { post(path, auth, fn) { handler = fn; } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('./analytics.routes.cjs'), 'utf8'), { module, require(name) {
    if (name === 'express') return { Router: () => router };
    if (name === '../middleware/authJwt.cjs') return { authJwt() {} };
    if (name === '../db/pool.cjs') return { pool: { execute: async (sql, params) => { writes.push(Array.from(params)); return [{ insertId: 1 }]; } } };
    if (name === '../utils/currentActivity.cjs') return require(name);
    if (name === '../utils/errorResponse.cjs') return { sendInternalError(req, res, scope, error) { throw error; } };
    throw new Error(name);
  } });
  const res = { json() {}, status() { return this; } };
  await handler({ device: { device_id: 7 }, body: { event_type: 'play', content_type: 'vod', content_id: 'private-id',
    position_seconds: 40, duration_seconds: 100, meta: { section: 'adult', content_name: 'Private title' } } }, res);
  assert.deepEqual(writes[0], [7, 'activity_clear', null, null, null, null, null, null]);
  await handler({ device: { device_id: 7 }, body: { event_type: 'play', content_type: 'music', content_id: 'track-1', meta: { content_name: 'Public track' } } }, res);
  assert.equal(writes[1][2], 'track-1');
  assert.match(writes[1][7], /Public track/);
});
