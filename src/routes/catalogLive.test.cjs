'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('Home, 21 live categories, content and /live share one upstream list and reauthorize every request', async t => {
  const calls = [];
  const streams = Array.from({length:42}, (_, i) => ({stream_id:i + 1, category_id:String(i % 21 + 1)}));
  const categories = streams.slice(0,21).map(({category_id}) => ({
    category_id, category_name:category_id === '21' ? 'Local Radio' : 'TV ' + category_id,
  }));
  const provider = await listen(t, (req,res) => {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const action = params.get('action');
    calls.push(action);
    const replies = {
      get_live_streams:params.has('category_id') ? [] : streams,
      get_live_categories:categories,
      get_vod_categories:[{category_id:80,category_name:'Films'}],
      get_series_categories:[{category_id:81,category_name:'Shows'}],
      get_vod_streams:[{stream_id:100,added:1},{stream_id:101,added:2}],
      get_series:[{series_id:102}],
    };
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(replies[action]));
  });

  // Each test file has its own Node process. Only the configuration and database
  // lookups are fixtures. Exercise real JWT, Express, XUI HTTP and response code.
  const secret = 'local-catalog-test-only';
  const device = {status:'active',device_code:'TV01'};
  let upstream = {upstream_base_url:provider,username:'fixture',password:'fixture'};
  let checks = 0, lookups = 0;
  function stub(name, value) {
    const id = require.resolve(name);
    require.cache[id] = {id,loaded:true,exports:value};
    t.after(() => { delete require.cache[id]; });
  }
  stub('../config/env.cjs', {env:{JWT_SECRET:secret,XUI_REQUEST_TIMEOUT_MS:2000,XUI_HTTP_FALLBACK:false}});
  stub('../db/pool.cjs', {pool:{async execute(sql) {
    if (sql.trim().startsWith('UPDATE')) return [{}];
    checks++;
    return [[device]];
  }}});
  stub('../utils/upstreamAuth.cjs', {async getDeviceUpstream() { lookups++; return upstream; }});
  const app = express();
  app.use('/v1', require('./catalog.routes.cjs'));
  const base = await listen(t, app);
  const token = jwt.sign({device_id:1,device_code:'TV01'},secret);
  const get = async path => {
    const response = await fetch(base + '/v1/' + path, {headers:{Authorization:'Bearer ' + token}});
    return {status:response.status, body:await response.json()};
  };
  const home = await get('catalog/home?limit=1');
  assert.equal(home.status,200);
  const rails = home.body.rails;
  assert.deepEqual(rails.map(r=>r.key),['trending','new','live_now','categories']);
  assert.equal(rails[0].items[0].stream_id,100);
  assert.equal(rails[1].items[0].stream_id,101);
  assert.deepEqual(rails[2].items,[streams[0]]);
  assert.deepEqual(rails[3].items.slice(-3).map(r=>r.type),['radio','vod','series']);
  const lists = await Promise.all(categories.map(c=>get('catalog/category/' + c.category_id + '?type=live')));
  lists.forEach(({body,status}, i) => {
    assert.equal(status,200);
    assert.deepEqual(body,{category_id:String(i+1),type:'live',items:[streams[i],streams[i+21]]});
  });
  assert.deepEqual((await get('catalog/category/1?type=live&limit=1')).body.items,[streams[0]]);
  assert.deepEqual((await get('content/22?type=live')).body,
    {id:'22',type:'live',info:streams[21],related:[streams[0]]});
  assert.deepEqual((await get('live?limit=2')).body,{live:streams.slice(0,2)});
  assert.equal(calls.filter(x=>x==='get_live_streams').length,1);
  assert.equal(calls.filter(x=>x==='get_live_categories').length,1);
  assert.equal(checks,25);
  assert.equal(lookups,25);
  assert.equal((await get('catalog/category/80')).body.type,'vod');
  assert.equal((await get('catalog/category/81?type=series')).body.items[0].series_id,102);

  const before = calls.length;
  device.status = 'suspended';
  assert.equal((await get('live')).status,403);
  device.status = 'active';
  device.expires_at = '2000-01-01';
  assert.equal((await get('catalog/category/1?type=live')).status,403);
  device.expires_at = null;
  device.activation_mode = 'playlist';
  assert.equal((await get('catalog/home')).status,403);
  device.activation_mode = null;
  device.device_code = 'changed';
  assert.equal((await get('live')).status,401);
  device.device_code = 'TV01';
  upstream = null;
  assert.equal((await get('live')).status,404);
  assert.equal(calls.length,before);
});
