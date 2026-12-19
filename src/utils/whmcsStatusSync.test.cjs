const test = require('node:test');
const assert = require('node:assert/strict');
const { createWhmcsStatusSync, fetchServiceStatuses, matchingDeviceStatus } = require('./whmcsStatusSync.cjs');
const env = { WHMCS_API_URL: 'https://billing.example/api', WHMCS_API_IDENTIFIER: 'test', WHMCS_API_SECRET: 'fixture' };
const response = data => ({ ok: true, json: async () => ({ result: 'success', ...data }) });

test('only authoritative Active and Suspended map to device status', () => {
  for (const value of ['Active', ' ACTIVE ']) assert.equal(matchingDeviceStatus(value), 'active');
  assert.equal(matchingDeviceStatus('Suspended'), 'suspended');
  for (const value of [null, '', 'Pending', 'Terminated', 'Cancelled', 'error']) assert.equal(matchingDeviceStatus(value), null);
});

test('WHMCS paginates once per page and ignores unrelated service IDs and credentials', async () => {
  const requests = [];
  const statuses = await fetchServiceStatuses(env, [2, 3], async (_url, options) => {
    const query = new URLSearchParams(options.body); requests.push(query);
    return response({ totalresults: '3', products: { product: query.get('limitstart') === '0'
      ? [{ id: 1, status: 'Active', password: 'private' }, { id: 2, status: 'Suspended' }]
      : { id: 3, status: 'Active' } } });
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].get('limitstart'), '2');
  assert.equal(requests[0].get('serviceid'), null);
  assert.deepEqual([...statuses], [['2', 'suspended'], ['3', 'active']]);
});

function fixture(serviceIds = [10, 20]) {
  const state = { locked: false, due: true, reads: 0, writes: [], releases: 0, fetches: 0, fail: false, lease: '2030-01-01 00:00:00', products: null };
  const execute = async (sql, params) => {
      if (sql.includes('GET_LOCK')) {
        if (state.locked) return [[{ acquired: 0 }]];
        state.locked = true; return [[{ acquired: 1 }]];
      }
      if (sql.includes('RELEASE_LOCK')) { state.locked = false; return [[{ released: 1 }]]; }
      if (sql.includes('WHERE job_name=? AND next_run_at<=UTC_TIMESTAMP()')) {
        const affectedRows = state.due ? 1 : 0; state.due = false; return [{ affectedRows }];
      }
      if (sql.includes('DATE_FORMAT')) return [[{ lease: state.lease }]];
      if (sql.includes('SELECT DISTINCT')) { state.reads++; return [serviceIds.map(whmcs_service_id => ({ whmcs_service_id }))]; }
      if (sql.startsWith('UPDATE devices')) {
        if (params.at(-1) !== state.lease) return [{ affectedRows: 0 }];
        state.writes.push({ sql, params }); return [{ affectedRows: 1 }];
      }
      return [{ affectedRows: 1 }];
    };
  const pool = { execute, async getConnection() { return { execute, release() { state.releases++; } }; } };
  const options = { pool, env, logger: { warn() {} }, fetcher: async () => {
    assert.equal(state.locked, false, 'HTTP must not hold the advisory lock');
    assert.ok(state.releases > 0, 'HTTP must not retain its checked-out connection');
    state.fetches++; if (state.fail) throw new Error('Transport failed');
    return response({ totalresults: serviceIds.length, products: { product: state.products || serviceIds.map((id, i) => ({ id, status: i % 2 ? 'Suspended' : 'Active' })) } });
  } };
  return { state, options };
}

test('workers share a durable due slot; verified services clear local trials but preserve other access', async () => {
  const { state, options } = fixture();
  const a = createWhmcsStatusSync(options), b = createWhmcsStatusSync(options);
  await Promise.all([a.run(), a.run(), b.run()]);
  await b.run();
  assert.equal(state.reads, 1); assert.equal(state.fetches, 1);
  assert.equal(state.writes.length, 2); assert.equal(state.locked, false);
  for (const { sql, params } of state.writes) {
    assert.match(sql, /whmcs_service_id IN \(\?\)/);
    assert.match(sql, /status IN \('active', 'suspended'\)/);
    assert.match(sql, /whmcs_billing_status <=>/);
    assert.match(sql, /trial_expires_at=CASE WHEN whmcs_service_id IN \(3974, 3975\) THEN COALESCE\(trial_expires_at, DATE_ADD\(COALESCE\(original_activated_at, created_at\), INTERVAL 30 DAY\)\) ELSE NULL END/);
    assert.match(sql, /whmcs_service_id NOT IN \(3974, 3975\) AND trial_expires_at IS NOT NULL/);
    assert.match(sql, /whmcs_service_id IN \(3974, 3975\) AND trial_expires_at IS NULL AND COALESCE\(original_activated_at, created_at\) IS NOT NULL/);
    assert.doesNotMatch(sql.replaceAll('trial_expires_at', ''), /plan_name|device_access|expires_at|upstream|DELETE|device_code/);
    assert.equal(params[0], params.at(-4));
    assert.match(sql, /next_run_at=\? AND next_run_at>UTC_TIMESTAMP/);
  }
});

test('failed WHMCS responses never change device states and release the worker lock', async () => {
  const { state, options } = fixture(); state.fail = true;
  await assert.rejects(createWhmcsStatusSync(options).run());
  assert.equal(state.writes.length, 0); assert.equal(state.locked, false); assert.equal(state.releases, 1);
});

test('background sync includes trial services in both billing states with blank-expiry repair and no sync-time renewal', async () => {
  const { state, options } = fixture([3974, 3975]);
  const result = await createWhmcsStatusSync(options).run();
  assert.equal(result.checked, 2);
  assert.equal(result.found, 2);
  assert.deepEqual(state.writes.map(({ params }) => params[2]), ['3974', '3975']);
  for (const { sql } of state.writes) {
    assert.match(sql, /COALESCE\(trial_expires_at, DATE_ADD\(COALESCE\(original_activated_at, created_at\), INTERVAL 30 DAY\)\)/);
    assert.match(sql, /whmcs_service_id IN \(3974, 3975\) AND trial_expires_at IS NULL AND COALESCE\(original_activated_at, created_at\) IS NOT NULL/);
    assert.doesNotMatch(sql, /DATE_ADD\((?:NOW\(\)|UTC_TIMESTAMP\(\))/);
  }
});

test('no configured WHMCS means no database connection or status change', async () => {
  const { state, options } = fixture();
  assert.deepEqual(await createWhmcsStatusSync({ ...options, env: {} }).run(), { skipped: true });
  assert.equal(state.releases, 0); assert.equal(state.fetches, 0);
});

test('a superseded WHMCS worker cannot write device states after its HTTP response', async () => {
  const { state, options } = fixture();
  const fetcher = options.fetcher;
  options.fetcher = async (...args) => {
    const response = await fetcher(...args);
    state.lease = '2030-01-01 00:05:00';
    return response;
  };
  const result = await createWhmcsStatusSync(options).run();
  assert.equal(result.changed, 0); assert.equal(state.writes.length, 0);
});

test('automatic sync updates billing dates for all linked service rows without changing trial expiry', async () => {
  const { state, options } = fixture();
  state.products = [{ id: 10, status: 'Active', nextduedate: '2026-12-20' },
    { id: 20, status: 'Suspended', nextduedate: '2027-01-15' }];
  await createWhmcsStatusSync(options).run();
  const dates = state.writes.filter(write => write.sql.includes('SET whmcs_next_due_date='));
  assert.equal(dates.length, 2);
  assert.equal(dates[0].params[0], '2026-12-20 00:00:00');
  assert.equal(dates[1].params[0], '2027-01-15 00:00:00');
  for (const { sql } of dates) {
    assert.match(sql, /NOT \(DATE\(whmcs_next_due_date\) <=> \?\)/);
    assert.match(sql, /next_run_at=\? AND next_run_at>UTC_TIMESTAMP/);
    assert.doesNotMatch(sql, /trial_expires_at|expires_at|plan_name|device_access/);
  }
  assert.equal(state.fetches, 1);
});

test('malformed or missing dates do not overwrite known billing dates', async () => {
  const { state, options } = fixture();
  state.products = [{ id: 10, status: 'Active', nextduedate: '2026-02-31' }, { id: 20, status: 'Suspended' }];
  await createWhmcsStatusSync(options).run();
  assert.equal(state.writes.filter(write => write.sql.includes('SET whmcs_next_due_date=')).length, 0);
});
