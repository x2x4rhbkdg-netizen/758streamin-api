const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const admin = fs.readFileSync(require.resolve('./admin.routes.cjs'), 'utf8');
const activation = "original_activated_at=CASE WHEN status='pending' THEN COALESCE(original_activated_at, NOW()) ELSE original_activated_at END";

test('manual activation records first activation atomically before setting status, without client supplied dates', async () => {
  const start = admin.indexOf('router.post("/devices/:code/activate",');
  const end = admin.indexOf('\n/**', start);
  let handler;
  const queries = [];
  vm.runInNewContext(admin.slice(start, end), {
    router: { post(_path, _auth, fn) { handler = fn; } }, adminAuth() {},
    pool: { async execute(sql, params) {
      queries.push({ sql, params });
      return [sql.trim().startsWith('SELECT') ? [{ id: 7, reseller_admin_id: 1 }] : { affectedRows: 1 }];
    } }, toMysqlDatetime: () => null,
    sendInternalError(_req, _res, _label, error) { throw error; }
  });
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ params: { code: 'TEST77' }, admin: { id: 1, role: 'super_admin' }, body: { original_activated_at: '2099-01-01' } }, res);
  const update = queries.find(({ sql }) => sql.includes('UPDATE devices'));
  assert.ok(update.sql.includes(activation));
  assert.ok(update.sql.indexOf('original_activated_at=') < update.sql.indexOf("status='active'"));
  assert.deepEqual(Array.from(update.params), [7]);
  assert.ok(!update.sql.includes('2099'));
});

test('device PATCH captures activation only for active status and never accepts a supplied activation date', () => {
  const start = admin.indexOf('      if (hasStatus) {', admin.indexOf('router.patch("/devices/:code"'));
  const end = admin.indexOf('\n      if (hasPlan)', start);
  for (const nextStatus of ['active', 'suspended', 'pending']) {
    const context = { hasStatus: true, nextStatus, updates: [], params: [] };
    vm.runInNewContext(admin.slice(start, end), context);
    assert.equal(context.updates.includes(activation), nextStatus === 'active');
    assert.equal(context.updates.at(-1), 'status=?');
    assert.deepEqual(context.params, [nextStatus]);
  }
});

test('activation migration is additive and idempotent and never fabricates historical timestamps', () => {
  const migration = fs.readFileSync(require.resolve('../db/migrate.original-activation.mysql.sql'), 'utf8');
  assert.match(migration, /information_schema.columns/);
  assert.match(migration, /ALTER TABLE devices ADD COLUMN original_activated_at DATETIME NULL/);
  assert.doesNotMatch(migration, /UPDATE devices|DEFAULT CURRENT_TIMESTAMP|DROP /);
  const schema = fs.readFileSync(require.resolve('../db/migrate.mysql.sql'), 'utf8');
  assert.match(schema, /original_activated_at DATETIME NULL/);
});

test('background sync never stamps legacy activation and code replacement keeps it on the account row', () => {
  const sync = fs.readFileSync(require.resolve('../utils/whmcsStatusSync.cjs'), 'utf8');
  assert.doesNotMatch(sync, /original_activated_at\s*=/);
  assert.match(sync, /DATE_ADD\(COALESCE\(original_activated_at, created_at\), INTERVAL 30 DAY\)/);
  const replacement = fs.readFileSync(require.resolve('../utils/replaceDeviceCode.cjs'), 'utf8');
  assert.match(replacement, /'original_activated_at'/);
  assert.doesNotMatch(replacement, /original_activated_at\s*=/);
});
