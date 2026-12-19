const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('profile adds a canonical billing date without changing legacy aliases or trial data', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'device.routes.cjs'), 'utf8');
  const start = source.indexOf('router.get("/device/profile",');
  assert.ok(start > 0);
  let handler;
  const legacy = new Date('2026-12-20T04:00:00Z');
  const trial = '2027-01-01T10:00:00Z';
  vm.runInNewContext(source.slice(start, source.indexOf('\nmodule.exports', start)), {
    router: { get(_path, _auth, callback) { handler = callback; } }, authJwt() {},
    pool: { async execute(sql) {
      assert.match(sql, /DATE_FORMAT\(d.whmcs_next_due_date, '%Y-%m-%d'\) AS billing_due_date/);
      return [[{ device_code: 'FIXTURE', status: 'active', whmcs_next_due_date: legacy, billing_due_date: '2026-12-20' }]];
    } },
    normalizeTrialStatus: async () => ({ status: 'active', trial_expires_at: trial, trial_expired: false }),
    sendInternalError(_req, _res, _scope, error) { throw error; },
  });
  const headers = {};
  const res = { set(name, value) { headers[name] = value; }, json(body) { return body; } };
  const result = await handler({ device: { device_id: 1 } }, res);
  assert.equal(result.billing_due_date, '2026-12-20');
  assert.equal(result.whmcs_next_due_date, legacy);
  assert.equal(result.whmcs.next_due_date, legacy);
  assert.equal(result.trial_expires_at, trial);
  assert.match(headers['Cache-Control'], /no-store/);
});
