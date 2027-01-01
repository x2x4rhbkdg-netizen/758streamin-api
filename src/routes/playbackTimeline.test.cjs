const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('./admin.routes.cjs'),'utf8');
const now = Date.now();
function request(query, rows) {
  const result = {status(n){this.code=n;return this},json(data){this.data=data}};
  let handler;
  const context = {
    ...require('../utils/currentActivity.cjs'), ...require('../utils/playbackTimeline.cjs'),
    ANALYTICS_QUERY_ROW_LIMIT:5000, ANALYTICS_LABEL_UPSTREAM_LIMIT:3,
    getAnalyticsUpstreams:async()=>[], adminAuth(){}, console,
    router:{get(path,auth,fn){handler=fn}},
    pool:{execute:async(sql,params)=>{ result.sql=sql;result.params=params;return [rows]; }},
    sendInternalError(req,res,scope,error){throw error}
  };
  const route=source.indexOf('router.get("/analytics/streams"');
  vm.runInNewContext(source.slice(source.indexOf('function clampAnalyticsInt'),source.indexOf('async function resolveAnalyticsContentNames'))+
    source.slice(source.indexOf('function buildAnalyticsWindow'),source.indexOf('/**',source.indexOf('function buildAnalyticsSummaryFromRows')))+
    source.slice(route,source.indexOf('\n});',route)+4),context);
  return handler({admin:{id:7,role:'reseller'},query},result).then(()=>result);
}
const abc={device_id:1,device_code:'TEST',platform:'vega_os',content_id:'42',content_type:'live',
  meta_json:'{"channel_name":"ABC"}',stamp:now/1000,created_ms:now};
test('event history scopes before paging and does not apply the confirmation threshold',async()=>{
  const rows=Array.from({length:51},(_,i)=>({...abc,event_id:String(100-i),event_type:i?'time_watched':'play'}));
  rows[2].meta_json='{"section":"adult","content_name":"private"}';
  rows[3].event_type='activity_clear';
  const r=await request({view:'events',before:'9007199254740993',device_code:'test'},rows);
  assert.match(r.sql,/reseller_admin_id=.*device_code.*ae.id < .*ORDER BY ae.id DESC/s);
  assert.doesNotMatch(r.sql,/duration_seconds >=/);
  assert.deepEqual(Array.from(r.params.slice(-3)),[7,'TEST','9007199254740993']);
  assert.equal(r.data.events.length,49);
  assert.equal(r.data.next_cursor,'51');
  assert.equal(r.data.events[0].content_name,'ABC');
  assert.equal(r.data.events[2].content_name,undefined);
  assert.doesNotMatch(JSON.stringify(r.data),/private|meta_json/);
  assert.equal((await request({view:'events',before:'bad'},[])).code,400);
});
test('90s and 120s progress still count as one confirmed ABC session',async()=>{
  const r=await request({},[90,120].map(n=>({...abc,id:n,duration_seconds:n,created_ms:now+n*1000})));
  assert.match(r.sql,/duration_seconds >= 60/);
  assert.equal(r.data.total_plays,1);
  assert.equal(r.data.plays[0].content_name,'ABC');
});
