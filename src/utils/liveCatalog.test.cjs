'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveCatalog } = require('./liveCatalog.cjs');

const account = { upstream_base_url:'https://private-provider.example', username:'private-user', password:'private-pass' };
const rows = [
  {stream_id:1, category_id:4}, {stream_id:2, category_id:'40'},
  {stream_id:3, category_id:'4', category_ids:[4, 5]}, {stream_id:4, category_id:5},
];
const groups = [{category_id:4, category_name:'Local TV'}];
const failure = status => Object.assign(new Error('private-failure'), {status, url:'private-url', body:'private-body'});
function fixture(options = {}) {
  const state = { time:0, calls:[], logs:[], delays:[], streams:rows, groups };
  const catalog = createLiveCatalog({
    now: () => state.time,
    warn: (...args) => state.logs.push(args),
    delay: async ms => state.delays.push(ms),
    async fetchXuiJson(upstream, action, params) {
      state.calls.push([action, params]);
      const data = action === 'get_live_categories' ? state.groups : state.streams;
      if (data instanceof Error) throw data;
      return data;
    },
    ...options,
  });
  return { state, catalog, categories: () => catalog.optional(account, 'get_live_categories') };
}

test('concurrent categories, live details and streams share one complete listing in provider order', async () => {
  const {catalog, state} = fixture();
  const result = await Promise.all([catalog.category(account,'4'), catalog.category({...account},'5'),
    catalog.streams(account), catalog.category(account,'40')]);
  assert.deepEqual(result, [[rows[0],rows[2]], [rows[2],rows[3]], rows, [rows[1]]]);
  state.time = 89999;
  assert.deepEqual(await catalog.streams(account),rows);
  assert.equal(state.calls.length,1);
  state.time++;
  state.streams = [rows[1]];
  assert.deepEqual(await catalog.streams(account),state.streams);
  assert.equal(state.calls.length,2);
});

test('host, login and password each isolate both pending and cached results', async () => {
  const {catalog} = fixture({fetchXuiJson: async u => [{stream_id:u.marker}]});
  const accounts = [account,{...account,username:'other'},{...account,password:'new'},
    {...account,upstream_base_url:'https://other.example'}].map((u,marker) => ({...u,marker}));
  const expected = accounts.map(u => [{stream_id:u.marker}]);
  assert.deepEqual(await Promise.all(accounts.map(u => catalog.streams(u))), expected);
  assert.deepEqual(await Promise.all(accounts.map(u => catalog.streams({...u,marker:999}))), expected);
});

test('503s reuse listings briefly without extending hard expiry or logging provider data', async () => {
  const {catalog, state, categories} = fixture();
  await catalog.streams(account);
  await categories();
  state.time = 91000;
  state.streams = state.groups = failure(503);
  assert.deepEqual(await categories(), groups);
  assert.deepEqual(await catalog.category(account,'4'),[rows[0],rows[2]]);
  state.time += 9000;
  assert.deepEqual(await catalog.streams(account), rows);
  assert.equal(state.calls.length,4);
  assert.equal(state.logs.length,2);
  assert.equal(state.logs[0][1].status,503);
  assert.equal(state.logs[1][1].result,'stale');
  assert.doesNotMatch(JSON.stringify(state.logs),/private|Local TV/);
  state.time = 299999;
  assert.deepEqual(await catalog.streams(account), rows);
  state.time++;
  await assert.rejects(catalog.streams(account),{status:503});
  assert.deepEqual(await categories(),[]);
  state.streams = [rows[1]];
  assert.deepEqual(await catalog.streams(account),state.streams);
});

test('temporary network failure falls back but invalid or denied access cannot revive saved lists', async () => {
  for (const response of [failure(401), failure(403), failure(404), [], {user_info:{auth:0}}, [null]]) {
    const {catalog, state} = fixture();
    await catalog.streams(account);
    state.time = 90000;
    state.streams = Object.assign(new Error(), {cause:{code:'ECONNRESET'}});
    assert.deepEqual(await catalog.streams(account),rows);
    state.time += 10000;
    state.streams = response;
    if (response instanceof Error) await assert.rejects(catalog.streams(account),{status:response.status});
    else assert.deepEqual(await catalog.streams(account),[]);
    state.streams = failure(503);
    await assert.rejects(catalog.streams(account),{status:503});
  }
});

test('cold optional category failure retries once across concurrent Home requests', async () => {
  let attempts = 0;
  const {categories, state} = fixture({fetchXuiJson: async () => {
    if (++attempts === 1) throw failure(503);
    return groups;
  }});
  assert.deepEqual(await Promise.all([categories(),categories()]),[groups,groups]);
  assert.deepEqual(state.delays,[500]);
  assert.equal(attempts,2);
  const denied = fixture();
  denied.state.groups = failure(403);
  assert.deepEqual(await denied.categories(),[]);
  assert.equal(denied.state.calls.length,1);
});

test('missing membership uses a coalesced provider lookup, without poisoning full data', async () => {
  const calls = [];
  const {catalog} = fixture({fetchXuiJson: async (u,a,p) => {
    calls.push(p);
    return p ? [{stream_id:p.category_id}] : [{stream_id:7}];
  }});
  const get = () => catalog.category(account, '8');
  assert.deepEqual(await Promise.all([get(),get()]),[[{stream_id:'8'}],[{stream_id:'8'}]]);
  assert.deepEqual(calls,[undefined,{category_id:'8'}]);
  assert.deepEqual(await catalog.streams(account),[{stream_id:7}]);
});

test('entries evict by usage and oversized results pass through without being retained', async () => {
  const {catalog, state} = fixture({maxEntries:2});
  const a = {...account,username:'a'}, b = {...account,username:'b'};
  for (const u of [account,a,account,b,account,a]) await catalog.streams(u);
  assert.equal(state.calls.length,4);
  const tiny = fixture({maxBytes:10});
  assert.deepEqual(await tiny.catalog.streams(account),rows);
  await tiny.catalog.streams(account);
  assert.equal(tiny.state.calls.length,2);
});

test('providers requiring a category still work, while denials and outages do not fan out', async () => {
  for (const status of [400, 401, 403, 503]) {
    let calls = 0;
    const {catalog} = fixture({fetchXuiJson: async (u,a,p) => {
      calls++;
      if (!p) throw failure(status);
      return [rows[0]];
    }});
    if (status === 400) {
      assert.deepEqual(await catalog.category(account,'4'),[rows[0]]);
      assert.equal(calls,2);
    } else {
      await assert.rejects(catalog.category(account,'4'),{status});
      assert.equal(calls,1);
    }
  }
});

test('a provider denial on category lookup invalidates the saved lineup', async () => {
  let denied = false;
  const {catalog} = fixture({fetchXuiJson: async () => {
    if (denied) throw failure(403);
    return rows;
  }});
  await catalog.streams(account);
  denied = true;
  await assert.rejects(catalog.category(account,'99'),{status:403});
  await assert.rejects(catalog.streams(account),{status:403});
});

test('live membership duplicates keep the direct row in first position and distinct same-name feeds', async () => {
  const shared = {stream_id:254, name:'BBC Earth', category_id:'14', category_ids:[3,14], epg_channel_id:'other'};
  const variant = {...shared, stream_id:255};
  const direct = {...shared, stream_id:'254', category_id:'3', epg_channel_id:'local'};
  const {catalog,state} = fixture();
  state.streams = [shared, variant, direct, direct];
  assert.deepEqual(await catalog.category(account,'3'),[direct,variant]);
  assert.deepEqual(await catalog.category(account,'14'),[shared,variant]);
  assert.deepEqual(await catalog.category(account,'3'),[direct,variant]);
  assert.equal((await catalog.streams(account)).length,4);
  assert.equal(state.calls.length,1);
});

test('provider category fallback also removes repeated stream IDs', async () => {
  const {catalog} = fixture({fetchXuiJson:async (_,action,params) => params ? [rows[0],rows[0],rows[2]] : []});
  assert.deepEqual(await catalog.category(account,'4'),[rows[0],rows[2]]);
});
