const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function fixture({ owner = 2, status = 'active', claimRows = 1, serviceFound = true, billingStatus = 'Active', trialExpiry = '2026-01-01', activatedAt = null } = {}) {
  const source = fs.readFileSync(path.join(__dirname, 'admin.routes.cjs'), 'utf8');
  const start = source.indexOf('router.post("/devices/:code/whmcs-sync",');
  const end = source.indexOf('\n/**', start);
  const queries = [], fetched = [], access = [];
  const device = { id: 10, device_code: 'FIX123', reseller_admin_id: owner, status, whmcs_service_id: 100, trial_expires_at: trialExpiry, created_at: '2026-01-01 12:00:00', original_activated_at: activatedAt };
  let handler;
  vm.runInNewContext(source.slice(start, end), {
    adminAuth() {}, router: { post(_path, _auth, callback) { handler = callback; } },
    pool: { async execute(sql, params) {
      queries.push({ sql, params });
      if (sql.startsWith('UPDATE devices SET reseller_admin_id')) {
        if (claimRows) device.reseller_admin_id = params[0];
        return [{ affectedRows: claimRows }];
      }
      if (sql.trim().startsWith('SELECT')) return [[device]];
      if (sql.includes('status=CASE LOWER(TRIM(?))')) {
        assert.match(sql, /THEN COALESCE\(trial_expires_at, DATE_ADD\(COALESCE\(original_activated_at, created_at\), INTERVAL 30 DAY\)\) ELSE NULL END/);
        assert.match(sql, /original_activated_at=CASE WHEN status='pending' AND LOWER\(TRIM\(\?\)\)='active' THEN COALESCE\(original_activated_at, NOW\(\)\) ELSE original_activated_at END/);
        assert.equal(params.at(-4), params.at(-3));
        assert.ok(sql.indexOf('original_activated_at=') < sql.indexOf('status=CASE'));
        if (device.status === 'pending' && String(params.at(-4)).trim().toLowerCase() === 'active' && !device.original_activated_at) device.original_activated_at = '2026-11-01 12:00:00';
        if (!['3974', '3975'].includes(String(params.at(-2)))) device.trial_expires_at = null;
        else if (device.trial_expires_at == null) device.trial_expires_at = new Date(Date.parse((device.original_activated_at || device.created_at).replace(' ', 'T') + 'Z') + 30 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
        const value = String(params.at(-3)).trim().toLowerCase();
        if (['active', 'suspended'].includes(value)) device.status = value;
      }
      return [{ affectedRows: 1 }];
    } },
    fetchWhmcsServiceById: async id => { fetched.push(id); return serviceFound ? { raw: { productname: 'Premium no XXX' }, service_id: id, client_id: 50, status: billingStatus, next_due_date: '2026-11-01' } : null; },
    extractWhmcsPlanName: raw => raw.productname,
    syncWhmcsPlanAccess: async (...args) => access.push(args),
    extractWhmcsUpstreamCredentials: () => null,
    fetchWhmcsClientProfileById: async () => ({ name: 'Fixture Client', phone: '123', accountNumber: 'ACC-1' }),
    isSchemaMismatch: () => false,
    sendInternalError: (_req, res) => res.status(500).json({ error: 'Internal error' }),
  });
  return { queries, fetched, access, async sync(body = {}, actor = { id: 2, role: 'reseller' }) {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ params: { code: 'FIX123' }, body, admin: actor }, res); return res;
  } };
}
test('resellers can sync their own device and retain plan access updates', async () => {
  const { sync, fetched, access } = fixture();
  const result = await sync({ whmcs_service_id: 1965 });
  assert.equal(result.code, 200); assert.deepEqual(fetched, [1965]);
  assert.equal(result.body.whmcs.service_id, 1965);
  assert.deepEqual(access.map(value => Array.from(value)), [[10, 'Premium no XXX']]);
});
test('verified WHMCS sync clears the local trial and returns its explicit null value', async () => {
  const { sync, queries } = fixture();
  const result = await sync();
  assert.equal(result.code, 200);
  assert.equal(result.body.device.trial_expires_at, null);
  assert.ok(queries.some(({ sql }) => sql.includes('SELECT') && sql.includes('d.trial_expires_at')));
  const update = queries.find(({ sql }) => sql.includes('status=CASE'));
  assert.match(update.sql, /trial_expires_at=CASE WHEN \? IN \(3974, 3975\) THEN COALESCE/);
  assert.doesNotMatch(update.sql, /device_access|DELETE/);
});
test('manual sync preserves shared trial expiry for both trial service IDs and billing states', async () => {
  for (const id of [3974, 3975]) for (const billingStatus of ['Active', 'Suspended']) {
    const { sync, queries } = fixture({ billingStatus });
    const result = await sync({ whmcs_service_id: id });
    assert.equal(result.code, 200);
    assert.equal(result.body.device.trial_expires_at, '2026-01-01');
    assert.equal(result.body.device.status, billingStatus.toLowerCase());
    assert.equal(queries.find(({ sql }) => sql.includes('status=CASE')).params.at(-2), id);
  }
});

test('manual trial sync repairs blank expiry from creation even when that date is in the past, without renewal', async () => {
  for (const id of [3974, 3975]) {
    const { sync } = fixture({ trialExpiry: null });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await sync({ whmcs_service_id: id });
      assert.equal(result.code, 200);
      assert.equal(result.body.device.trial_expires_at, '2026-01-31 12:00:00');
    }
  }
});
test('Active WHMCS billing activates suspended/pending devices; Suspended suspends them', async () => {
  for (const status of ['pending', 'suspended']) {
    for (const billingStatus of ['Active', 'active', ' ACTIVE ']) {
      const { sync } = fixture({ status, billingStatus });
      const res = await sync();
      assert.equal(res.code, 200); assert.equal(res.body.device.status, 'active');
    }
  }
  const active = fixture({ status: 'active', billingStatus: 'Suspended' });
  assert.equal((await active.sync()).body.device.status, 'suspended');
  for (const billingStatus of ['Cancelled', 'Terminated', 'Pending', '']) {
    const { sync } = fixture({ status: 'suspended', billingStatus });
    assert.equal((await sync()).body.device.status, 'suspended');
  }
});

test('WHMCS first activation records one timestamp and uses it before creation for blank trial expiry', async () => {
  for (const id of [3974, 3975]) {
    const { sync } = fixture({ status: 'pending', trialExpiry: null });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await sync({ whmcs_service_id: id });
      assert.equal(result.body.device.original_activated_at, '2026-11-01 12:00:00');
      assert.equal(result.body.device.trial_expires_at, '2026-12-01 12:00:00');
    }
  }
});

test('WHMCS does not invent legacy activation dates or overwrite a stored original', async () => {
  for (const status of ['active', 'suspended', 'pending']) {
    const known = fixture({ status, activatedAt: '2026-02-01 12:00:00', trialExpiry: null });
    const result = await known.sync({ whmcs_service_id: 3974 });
    assert.equal(result.body.device.original_activated_at, '2026-02-01 12:00:00');
    assert.equal(result.body.device.trial_expires_at, '2026-03-03 12:00:00');
  }
  for (const status of ['active', 'suspended']) {
    const legacy = fixture({ status, trialExpiry: null });
    const result = await legacy.sync({ whmcs_service_id: 3975 });
    assert.equal(result.body.device.original_activated_at, null);
    assert.equal(result.body.device.trial_expires_at, '2026-01-31 12:00:00');
  }
  const pending = fixture({ status: 'pending', billingStatus: 'Suspended' });
  assert.equal((await pending.sync()).body.device.original_activated_at, null);
});
test('resellers can sync other owners and unassigned active devices without changing ownership', async () => {
  for (const owner of [3, null]) {
    const { sync, fetched, queries } = fixture({ owner });
    assert.equal((await sync({ whmcs_service_id: 1965, reseller_admin_id: 2 })).code, 200);
    assert.deepEqual(fetched, [1965]);
    assert.equal(queries.some(value => value.sql.startsWith('UPDATE devices SET reseller_admin_id')), false);
  }
});
test('pending devices are atomically assigned to the syncing reseller', async () => {
  const { sync, queries } = fixture({ owner: null, status: 'pending' });
  const result = await sync({ whmcs_service_id: 1965 });
  assert.equal(result.code, 200); assert.equal(result.body.device.reseller_admin_id, 2);
  const claim = queries.find(value => value.sql.startsWith('UPDATE devices SET reseller_admin_id'));
  assert.match(claim.sql, /reseller_admin_id IS NULL AND status='pending'/);
  assert.deepEqual(Array.from(claim.params), [2, 10]);
});
test('a lost pending-device claim does not sync metadata or plan access', async () => {
  const { sync, access, queries } = fixture({ owner: null, status: 'pending', claimRows: 0 });
  assert.equal((await sync({ whmcs_service_id: 1965 })).code, 409);
  assert.equal(access.length, 0);
  assert.equal(queries.filter(value => value.sql.trim().startsWith('UPDATE')).length, 1);
});
test('missing WHMCS service does not claim an unassigned device', async () => {
  const { sync, queries } = fixture({ owner: null, status: 'pending', serviceFound: false });
  assert.equal((await sync({ whmcs_service_id: 1965 })).code, 404);
  assert.equal(queries.some(value => value.sql.startsWith('UPDATE')), false);
});
test('invalid IDs and unauthorized roles cannot invoke WHMCS', async () => {
  for (const whmcs_service_id of [-1, 1.5, true, {}, [], 'bad', Number.MAX_SAFE_INTEGER + 1]) {
    const { sync, fetched } = fixture(); assert.equal((await sync({ whmcs_service_id })).code, 400); assert.deepEqual(fetched, []);
  }
  const { sync, fetched } = fixture();
  assert.equal((await sync({}, { id: 2, role: 'viewer' })).code, 403); assert.deepEqual(fetched, []);
});
test('super admins retain cross-device sync and stored service-ID fallback', async () => {
  const { sync, fetched } = fixture({ owner: 3 });
  assert.equal((await sync({}, { id: 1, role: 'super_admin' })).code, 200);
  assert.deepEqual(fetched, [100]);
});
