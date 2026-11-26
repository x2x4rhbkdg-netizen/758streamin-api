const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { createPlaybackLogging } = require('./playbackLogging.cjs');
const { createHlsUpstreamDiagnostics } = require('./hlsUpstreamDiagnostics.cjs');

function fixture() {
  let time = 0;
  const logs = [];
  const logger = { log: (tag, value) => logs.push({ tag, ...JSON.parse(value) }),
    warn: (tag, value) => logs.push({ tag, ...JSON.parse(value) }) };
  const logging = createPlaybackLogging({ secret: 'test-only-log-key', logger, now: () => time });
  const diagnostics = createHlsUpstreamDiagnostics({ logging, logger, now: () => time });
  function request(path, fn) {
    const res = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false });
    let result;
    logging.middleware({ path, headers: { 'x-request-id': 'untrusted-secret' } }, res, () => { result = fn(res); });
    return Promise.resolve(result);
  }
  function finish(res, status = 200) { res.statusCode = status; res.writableFinished = true; res.emit('finish'); res.emit('close'); }
  return { logs, logging, diagnostics, request, finish, advance: value => { time = value; } };
}

test('authorization reasons are allowlisted, credential-free and emitted once with the outcome', async () => {
  const f = fixture();
  for (const reason of ['PLAYBACK_TOKEN_EXPIRED', 'PLAYBACK_TOKEN_INVALID', 'PLAYBACK_TOKEN_NOT_ACTIVE', 'PLAYBACK_DEVICE_NOT_FOUND']) {
    await f.request('/playback/embedded-hls', res => {
      f.logging.authorizationFailure(reason);
      f.logging.authorizationFailure('PRIVATE-TOKEN https://user:password@example.test');
      f.finish(res, 401);
    });
    const record = f.logs.at(-1);
    assert.equal(record.authorization_reason, reason);
    assert.equal(record.stage, 'authorization');
    assert.equal(record.session_ref, undefined);
    assert.equal(record.stream_id, undefined);
  }
  assert.equal(f.logs.length, 4);
  await f.request('/adult/resolve', res => {
    f.logging.authorizationFailure('PLAYBACK_TOKEN_INVALID');
    f.finish(res, 401);
  });
  assert.equal(f.logs.at(-1).authorization_reason, undefined);
  await f.request('/playback/hls', res => f.finish(res));
  assert.equal(f.logs.at(-1).authorization_reason, undefined);
  assert.doesNotMatch(JSON.stringify(f.logs), /PRIVATE|password|example\.test|untrusted/);
  assert.doesNotThrow(() => f.logging.authorizationFailure('PLAYBACK_TOKEN_INVALID'));
});

test('authorization reasons retain the existing failure budget and request isolation', async () => {
  const f = fixture();
  await Promise.all(['PLAYBACK_TOKEN_EXPIRED', 'PLAYBACK_DEVICE_NOT_FOUND'].map(reason =>
    f.request('/playback/hls', async res => {
      f.logging.authorizationFailure(reason);
      await new Promise(resolve => setImmediate(resolve));
      f.finish(res, 401);
    })));
  assert.deepEqual(f.logs.map(row => row.authorization_reason).sort(), ['PLAYBACK_DEVICE_NOT_FOUND', 'PLAYBACK_TOKEN_EXPIRED']);
  for (let i = 0; i < 63; i++) await f.request('/playback/hls', res => {
    f.logging.authorizationFailure('PLAYBACK_TOKEN_INVALID');
    f.finish(res, 401);
  });
  assert.equal(f.logs.length, 60);
  f.advance(60000);
  await f.request('/playback/hls', res => {
    f.logging.authorizationFailure('PLAYBACK_TOKEN_EXPIRED');
    f.finish(res, 401);
  });
  assert.equal(f.logs.at(-1).suppressed_since_last_log, 5);
});

test('stream lifecycle logs accept only bounded event names, counters and flags', async () => {
  const f = fixture();
  await f.request('/movies/stream/PRIVATE-TICKET', res => {
    f.logging.debug('stream_lifecycle', { events: [
      { event: 'socket_timeout', elapsed_ms: 30001, message: 'PRIVATE-URL' },
      { event: 'PRIVATE-URL', elapsed_ms: 1 },
      { event: 'upstream_error', elapsed_ms: -1 },
      { event: 'upstream_error', elapsed_ms: 'PRIVATE' },
    ], bytes: 123, upstreamComplete: false, downstreamFinished: false,
    url: 'PRIVATE', headers: { Cookie: 'PRIVATE' } });
    f.finish(res);
  });
  const record = f.logs.find(row => row.event === 'stream_lifecycle');
  assert.deepEqual(record.events, [{ event: 'socket_timeout', elapsed_ms: 30001 }]);
  assert.equal(record.upstream_bytes_consumed, 123);
  assert.equal(record.outcome, 'aborted');
  assert.doesNotMatch(JSON.stringify(f.logs), /PRIVATE|Cookie/);
  await f.request('/movies/stream/PRIVATE', res => {
    f.logging.debug('stream_lifecycle', { events: Array(40).fill({ event: 'request_error', elapsed_ms: 2 }), bytes: Infinity });
    f.finish(res);
  });
  const bounded = f.logs.filter(row => row.event === 'stream_lifecycle').at(-1);
  assert.equal(bounded.events.length, 16);
  assert.equal(bounded.upstream_bytes_consumed, undefined);
});

test('stream lifecycle logging failures never throw and observers remove their listeners', async () => {
  const { createMovieStreamLifecycle } = require('./movieStreamLifecycle.cjs');
  const stream = new EventEmitter();
  const observer = createMovieStreamLifecycle();
  observer.request(stream); observer.upstream(stream); observer.downstream(stream); observer.body(stream);
  stream.emit('data', Buffer.from('PRIVATE'));
  stream.emit('aborted'); stream.emit('aborted');
  assert.equal(observer.snapshot().bytes, 7);
  assert.equal(observer.snapshot().events.filter(item => item.event === 'upstream_aborted').length, 1);
  observer.dispose();
  assert.equal(stream.eventNames().length, 0);
  const logging = createPlaybackLogging({ logger: { log() { throw new Error('failed'); } } });
  const res = new EventEmitter();
  assert.doesNotThrow(() => logging.middleware({ path: '/movies/stream/PRIVATE' }, res,
    () => logging.debug('stream_lifecycle', observer.snapshot())));
});

test('references are credential-free, stable with a key and separated by origin and key', () => {
  const f = fixture();
  const first = f.logging.source('https://USER:PASS@provider.example/live/USER/PASS/12.m3u8?token=SECRET');
  assert.deepEqual(first, f.logging.source('https://provider.example/another?password=OTHER'));
  assert.notEqual(first.source_ref, f.logging.source('http://provider.example/path').source_ref);
  assert.notEqual(first.source_ref, createPlaybackLogging({ secret: 'different' }).source('https://provider.example').source_ref);
  assert.deepEqual(f.logging.source('malformed SECRET'), {});
  assert.doesNotMatch(JSON.stringify(first), /USER|PASS|SECRET|provider|live/);
});

test('concurrent requests retain independent stream, request and session correlation', async () => {
  const f = fixture();
  const run = id => f.request('/playback/embedded-hls', async res => {
    f.logging.identify({ stream_id: id, type: 'live' }, { platform: 'android_tv' }, `JWT-SECRET-${id}`);
    f.logging.stage('manifest');
    f.logging.target(`https://provider.example/live/user/password/${id}.m3u8`);
    await new Promise(resolve => setImmediate(resolve));
    f.diagnostics.failure({ status: 503, message: 'SECRET', body: 'SECRET' },
      { startedAt: 0, targetUrl: 'https://provider.example/user/password', candidate: 1, totalCandidates: 2 });
    f.finish(res, 503);
  });
  await Promise.all([run('12'), run('13')]);
  const attempts = f.logs.filter(log => log.tag === '[hls-upstream-failure]');
  const outcomes = f.logs.filter(log => log.event === 'request_complete');
  assert.equal(attempts.length, 2); assert.equal(outcomes.length, 2);
  assert.notEqual(attempts[0].request_id, attempts[1].request_id);
  for (const attempt of attempts) {
    const outcome = outcomes.find(log => log.request_id === attempt.request_id);
    assert.equal(outcome.stream_id, attempt.stream_id);
    assert.equal(outcome.session_ref, attempt.session_ref);
    assert.equal(outcome.outcome, 'failed'); assert.equal(outcome.stage, 'manifest');
    assert.equal(outcome.failed_attempts, 1);
  }
  assert.doesNotMatch(JSON.stringify(f.logs), /SECRET|password|provider\.example|untrusted/);
});

test('recovered fallback and nested playlist failure are distinct from terminal failures', async () => {
  const f = fixture();
  await f.request('/playback/embedded-hls', res => {
    f.logging.stage('nested_manifest');
    f.diagnostics.failure({ status: 503 }, { startedAt: 0, targetUrl: 'https://first.example' });
    f.logging.target('https://second.example');
    f.finish(res);
  });
  const outcome = f.logs.at(-1);
  assert.equal(outcome.outcome, 'recovered'); assert.equal(outcome.failed_attempts, 1);
  assert.equal(outcome.stage, 'nested_manifest');
  assert.notEqual(outcome.source_ref, outcome.last_failed_source_ref);
});

test('segments and keys stay quiet on success but emit failures and aborted requests once', async () => {
  const f = fixture();
  await f.request('/playback/embedded-hls-asset', res => f.finish(res));
  assert.equal(f.logs.length, 0);
  await f.request('/playback/hls-asset', res => {
    f.logging.stage('key'); f.finish(res, 503);
  });
  assert.equal(f.logs.at(-1).stage, 'key'); assert.equal(f.logs.at(-1).outcome, 'failed');
  await f.request('/playback/hls-asset', res => { res.emit('close'); res.emit('close'); });
  assert.equal(f.logs.filter(log => log.outcome === 'aborted').length, 1);
});

test('debug logs discard arbitrary fields and use the same non-token session reference', async () => {
  const f = fixture();
  const token = 'PRIVATE-JWT';
  const fingerprint = createHash('sha256').update(token).digest().subarray(0, 16).toString('base64url');
  f.logging.debug('playback_token_issued', { token: fingerprint, deviceId: 999, streamId: '12', message: 'PRIVATE', url: 'PRIVATE' });
  await f.request('/playback/hls', res => {
    f.logging.identify({ stream_id: '12', type: 'live' }, { platform: 'android_tv' }, token);
    f.finish(res);
  });
  assert.equal(f.logs[0].session_ref, f.logs[1].session_ref);
  assert.doesNotMatch(JSON.stringify(f.logs), /PRIVATE|deviceId|999|message|"url"|"token"/);
  assert.ok(!JSON.stringify(f.logs).includes(fingerprint));
});

test('rate limits keep failure outcomes independent of routine noise and report suppressed events', async () => {
  const f = fixture();
  for (let i = 0; i < 65; i++) f.logging.debug('playback_token_cached');
  assert.equal(f.logs.length, 60);
  await f.request('/playback/hls', res => f.finish(res, 503));
  assert.equal(f.logs.at(-1).outcome, 'failed');
  f.advance(60000); f.logging.debug('playback_token_cached');
  assert.equal(f.logs.at(-1).suppressed_since_last_log, 5);
});

test('logger exceptions never change request execution', async () => {
  const logging = createPlaybackLogging({ logger: { log() { throw new Error('broken'); } } });
  const res = Object.assign(new EventEmitter(), { statusCode: 503, writableFinished: true });
  assert.doesNotThrow(() => logging.middleware({ path: '/playback/hls' }, res, () => res.emit('finish')));
});

test('Live TV failure traffic cannot exhaust Adult resolve diagnostic budgets', async () => {
  const f = fixture();
  for (let i = 0; i < 65; i++) await f.request('/playback/embedded-hls', res => f.finish(res, 401));
  const before = f.logs.length;
  await f.request('/adult/resolve', res => f.finish(res, 403));
  assert.deepEqual(f.logs.slice(before).map(log => log.event), ['adult_resolve_started', 'request_complete']);
  assert.equal(f.logs.at(-1).status, 403);
});
