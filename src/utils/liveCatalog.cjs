'use strict';

const { createHmac, randomBytes } = require('node:crypto');

const FRESH_MS = 90_000;
const MAX_AGE_MS = 300_000;
const RETRY_MS = 10_000;
const LIVE = 'get_live_streams';
const GROUPS = 'get_live_categories';
const transientCodes = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND',
  'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

function transient(error) {
  if (error.status) return [408, 429, 500, 502, 503, 504].includes(error.status);
  return ['AbortError', 'TimeoutError'].includes(error.name) ||
    transientCodes.has(error.cause?.code || error.code);
}

function belongsTo(row, id) {
  if (String(row.category_id ?? '') === id) return true;
  return Array.isArray(row.category_ids) && row.category_ids.some(value => String(value) === id);
}

// Deduplicate only after membership filtering. One stream can legitimately
// appear in several categories. Preserve provider order and the matching EPG.
function categoryRows(rows, id) {
  if (!Array.isArray(rows)) return rows;
  const unique = new Map();
  for (const row of rows) {
    const key = String(row?.stream_id ?? '').trim();
    if (!key) continue;
    const prior = unique.get(key);
    if (!prior || (String(row.category_id) === id && String(prior.category_id) !== id)) {
      unique.set(key, row);
    }
  }
  return Array.from(unique.values());
}

// Called only after authJwt and a fresh device_upstream lookup. Never cache
// authorization decisions, playback tokens or a device's choice of provider.
function createLiveCatalog({ fetchXuiJson, now = Date.now, warn = console.warn,
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxBytes = 32 * 1024 * 1024, maxEntries = 200 } = {}) {
  const secret = randomBytes(32);
  const cache = new Map();
  const pending = new Map();
  let bytes = 0;

  function account(upstream) {
    return createHmac('sha256', secret).update(JSON.stringify([
      upstream.upstream_base_url, upstream.username, upstream.password,
    ])).digest('hex');
  }

  function remove(key) {
    const old = cache.get(key);
    if (old) bytes -= old.size;
    cache.delete(key);
  }

  function forgetLive(owner) {
    remove(owner + ':' + LIVE);
    remove(owner + ':' + GROUPS);
  }

  function remember(key, rows) {
    remove(key);
    if (!rows.length || rows.length > 50000) return;
    const size = Buffer.byteLength(JSON.stringify(rows));
    if (size > maxBytes / 2) return;
    const at = now();
    for (const [id, entry] of cache) if (at - entry.at >= MAX_AGE_MS) remove(id);
    while (cache.size >= maxEntries || bytes + size > maxBytes) remove(cache.keys().next().value);
    cache.set(key, { rows, at, size, retryAt: 0 });
    bytes += size;
  }

  function together(key, load) {
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 256) return load();
    const promise = Promise.resolve().then(load).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }

  function report(action, error, started, result) {
    // XUI errors can include URLs, credentials, channel names and raw HTML.
    warn('[catalog] upstream', {
      action, result, status: Number(error.status) || 0, elapsedMs: now() - started,
    });
  }

  function read(upstream, action) {
    const owner = account(upstream);
    const key = owner + ':' + action;
    const old = cache.get(key);
    const started = now();
    if (old && started - old.at < MAX_AGE_MS &&
        (started - old.at < FRESH_MS || started < old.retryAt)) {
      cache.delete(key);
      cache.set(key, old);
      return Promise.resolve(old.rows);
    }

    return together(key, async () => {
      for (let attempt = 0; ; attempt++) {
        let rows;
        try {
          rows = await fetchXuiJson(upstream, action);
        } catch (error) {
          if (transient(error) && old && cache.get(key) === old && now() - old.at < MAX_AGE_MS) {
            old.retryAt = now() + RETRY_MS;
            report(action, error, started, 'stale');
            return old.rows;
          }
          // A cold Home request otherwise loses every category on a single 503.
          if (action === GROUPS && !attempt && transient(error)) {
            report(action, error, started, 'retry');
            await delay(500);
            continue;
          }
          if (error.status === 401 || error.status === 403) forgetLive(owner);
          else if (cache.get(key) === old) remove(key);
          report(action, error, started, 'failed');
          throw error;
        }
        // An empty list or an account response may mean access was removed.
        // Never substitute the previous lineup for a successful empty response.
        if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
          if (rows?.user_info) forgetLive(owner);
          else remove(key);
          report(action, {}, started, 'invalid');
          return [];
        }
        remember(key, rows);
        return rows;
      }
    });
  }

  const streams = upstream => read(upstream, LIVE);
  async function category(upstream, id) {
    try {
      const rows = await streams(upstream);
      const matches = rows.filter(row => belongsTo(row, id));
      if (matches.length) return categoryRows(matches, id);
    } catch (error) {
      // A provider may require a category parameter. Never fan out on a
      // transient failure or try another endpoint after a denial.
      if (![400, 404, 405].includes(error.status)) throw error;
    }
    // Some providers omit category membership in their unfiltered listing.
    const owner = account(upstream);
    return together(JSON.stringify([owner, LIVE, id]), async () => {
      const started = now();
      try {
        return categoryRows(await fetchXuiJson(upstream, LIVE, { category_id: id }), id);
      } catch (error) {
        if (error.status === 401 || error.status === 403) forgetLive(owner);
        report(LIVE, error, started, 'category_failed');
        throw error;
      }
    });
  }

  // Only live data is retained. Concurrent Home requests can still share the
  // same optional VOD/series fetch while it is in progress.
  async function optional(upstream, action) {
    if (action === GROUPS) return read(upstream, action).catch(() => []);
    return together(account(upstream) + ':' + action, async () => {
      const started = now();
      try {
        return await fetchXuiJson(upstream, action);
      } catch (error) {
        report(action, error, started, 'optional_failed');
        return [];
      }
    });
  }

  return { streams, category, optional };
}

module.exports = { createLiveCatalog };
