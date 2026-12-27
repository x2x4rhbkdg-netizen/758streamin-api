const { createHash, randomBytes } = require('node:crypto');
const dns = require('node:dns/promises');
const https = require('node:https');
const { publicAddress } = require('./scraperHttp.cjs');
const { createPinnedLookup } = require('./pinnedLookup.cjs');
const { englishSingleFile, findEpisodeRelease } = require('./openSubtitlesEpisodeRelease.cjs');
const { MAX_EMBEDDED_VTT_BYTES } = require('./embeddedMovieSubtitles.cjs');

const SAMPLE = 64 * 1024;
const MAX_TEXT = 256 * 1024;
const LEGACY_LARGE_VTT_BYTES = 1024 * 1024;
const EMBEDDED_CACHE_ENTRIES = 16;
const EMBEDDED_CACHE_BYTES = 16 * 1024 * 1024;
const FINGERPRINT_MS = 14_000;
const SAMPLE_ATTEMPT_MS = 5_000;
const PROVIDER_MS = 7_000;
const API = 'https://api.opensubtitles.com/api/v1';
const redirectCodes = new Set([301, 302, 303, 307, 308]);
const result = (status, subtitleTracks = []) => ({ status, subtitleTracks });
const labelFor = status => status === 'embedded_matched' ? 'English (Embedded)' :
  status === 'release_matched' ? 'English (OpenSubtitles release match)' : 'English (OpenSubtitles)';
const englishTrack = (status, vtt) => ({ language: 'en', label: labelFor(status), vtt });
const providerError = (code, httpStatus) => Object.assign(new Error(code), { code, httpStatus });

function allowSearchRedirect(from, to) {
  if (from.origin !== to.origin || to.origin !== new URL(API).origin ||
      to.pathname.replace(/\/$/, '') !== '/api/v1/subtitles' || to.username || to.password) return false;
  // The credential may follow this endpoint only, not a CDN, and the search must retain its scope.
  const ordered = params => JSON.stringify([...params.entries()].filter(([key]) => key !== 'page').sort());
  return ordered(from.searchParams) === ordered(to.searchParams) &&
    (from.searchParams.get('page') || '1') === (to.searchParams.get('page') || '1') &&
    to.searchParams.getAll('page').length <= 1;
}

function providerJson(reply) {
  try { return JSON.parse(reply.buffer.toString('utf8')); }
  catch { throw providerError('invalid_provider_json'); }
}

async function readHttps(value, { signal, max, range, allowHost = () => true, method = 'GET', headers = {}, body, redirects = 0, allowAuthenticatedRedirect }) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 12000 || !allowHost(url.hostname)) {
    throw new Error('Unsupported subtitle lookup destination');
  }
  const addresses = await dns.lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true });
  if (signal.aborted || !addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
    throw new Error('Unsupported subtitle lookup destination');
  }
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method, signal, lookup: createPinnedLookup(addresses), autoSelectFamily: true,
      headers: { ...headers, 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) },
    }, (response) => {
      if (redirectCodes.has(response.statusCode) && redirects > 0 && response.headers.location) {
        response.destroy();
        try {
          const next = new URL(response.headers.location, url);
          if (allowAuthenticatedRedirect && (method !== 'GET' || !allowAuthenticatedRedirect(url, next))) {
            return reject(providerError('provider_redirect_rejected', response.statusCode));
          }
          resolve(readHttps(next.href, {
            signal, max, range, allowHost, redirects: redirects - 1, allowAuthenticatedRedirect,
            headers: allowAuthenticatedRedirect ? headers : {},
          }));
        } catch (error) { reject(error); }
        return;
      }
      const encoding = response.headers['content-encoding'];
      if (response.statusCode !== (range ? 206 : 200) || (encoding && encoding !== 'identity') ||
          Number(response.headers['content-length']) > max) {
        response.destroy();
        const reason = response.statusCode !== (range ? 206 : 200) ? 'provider_http_error' :
          (encoding && encoding !== 'identity') ? 'provider_response_encoding' : 'provider_response_limit';
        reject(providerError(reason, response.statusCode));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > max) {
          response.destroy(providerError('provider_response_limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ buffer: Buffer.concat(chunks), headers: response.headers }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

function movieHash(size, first, last) {
  if (size < SAMPLE * 2 || first.length !== SAMPLE || last.length !== SAMPLE) return null;
  let sum = BigInt(size);
  for (const bytes of [first, last]) {
    for (let i = 0; i < SAMPLE; i += 8) sum += bytes.readBigUInt64LE(i);
  }
  return BigInt.asUintN(64, sum).toString(16).padStart(16, '0');
}

async function readSample(url, range, signal, read, attemptMs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(attemptMs)]);
    try {
      return await read(url, { signal: attemptSignal, max: SAMPLE, range, redirects: 2 });
    } catch (error) {
      const transient = error.name === 'AbortError' || error.name === 'TimeoutError' ||
        ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code) || [408, 502, 503, 504].includes(error.httpStatus);
      if (attempt || signal.aborted || !transient) throw error;
    }
  }
}

async function fingerprint(url, signal, read, attemptMs, onRange) {
  if (/\.m3u8$/i.test(new URL(url).pathname)) return null;
  onRange('first_64k');
  const first = await readSample(url, `bytes=0-${SAMPLE - 1}`, signal, read, attemptMs);
  const initial = /^bytes 0-65535\/(\d+)$/.exec(first.headers['content-range']);
  const size = Number(initial?.[1]);
  if (!Number.isSafeInteger(size) || size < SAMPLE * 2 || first.buffer.length !== SAMPLE) return null;
  // Some origins accept explicit offsets even when suffix ranges stall or are unsupported.
  const tailStart = size - SAMPLE;
  const tailEnd = size - 1;
  onRange('last_64k');
  const last = await readSample(url, `bytes=${tailStart}-${tailEnd}`, signal, read, attemptMs);
  if (last.headers['content-range'] !== `bytes ${tailStart}-${tailEnd}/${size}`) return null;
  if (first.headers.etag && last.headers.etag && first.headers.etag !== last.headers.etag) return null;
  return movieHash(size, first.buffer, last.buffer);
}

function toWebVtt(value, maxBytes = MAX_TEXT) {
  const input = value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (Buffer.byteLength(input) > maxBytes || /\u0000/.test(input)) return null;
  if (/^WEBVTT(?:[ \t]|\n)/.test(input)) {
    return /(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->[ \t]+(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}/.test(input) ? input + '\n' : null;
  }
  const cues = [];
  for (const block of input.split(/\n[ \t]*\n/)) {
    const lines = block.split('\n');
    if (/^\d+$/.test(lines[0]?.trim())) lines.shift();
    const timing = /^(\d{2,}:\d{2}:\d{2})[,.](\d{3})[ \t]+-->[ \t]+(\d{2,}:\d{2}:\d{2})[,.](\d{3})$/.exec(lines.shift()?.trim());
    if (timing && lines.some(line => line.trim())) {
      cues.push(`${timing[1]}.${timing[2]} --> ${timing[3]}.${timing[4]}\n${lines.join('\n')}`);
    }
  }
  return cues.length ? `WEBVTT\n\n${cues.join('\n\n')}\n` : null;
}

const openSubtitlesHost = host => host === 'opensubtitles.com' || host.endsWith('.opensubtitles.com');

function createAutomaticSubtitles({ apiKey, agent = 'StreamIN v3.4.0', read = readHttps, now = Date.now, sampleAttemptMs = SAMPLE_ATTEMPT_MS, extractEmbedded, webVttCache } = {}) {
  const tickets = new Map(), cached = new Map(), providerCache = new Map(), inFlight = new Map(), providerJobs = new Map();
  const embeddedCache = new Map(), embeddedJobs = new Map();
  let providerCooldown = 0;
  const prune = (map, max) => {
    for (const [key, item] of map) if (item.expires <= now()) map.delete(key);
    while (map.size >= max) map.delete(map.keys().next().value);
  };
  const remember = (map, key, value, ttl, maxEntries = 64) => {
    prune(map, maxEntries);
    map.set(key, { value, expires: now() + ttl, bytes: value.subtitleTracks.reduce((size, t) => size + Buffer.byteLength(t.vtt), 0) });
  };
  const cacheHit = (map, key) => {
    const entry = map.get(key);
    return entry && entry.expires > now() ? entry.value : null;
  };
  function rememberEmbedded(key, value, ttl) {
    remember(embeddedCache, key, value, ttl, EMBEDDED_CACHE_ENTRIES);
    let bytes = 0;
    for (const entry of embeddedCache.values()) bytes += entry.bytes;
    while (bytes > EMBEDDED_CACHE_BYTES) {
      const first = embeddedCache.keys().next().value;
      bytes -= embeddedCache.get(first).bytes;
      embeddedCache.delete(first);
    }
  }
  async function diskResult(key, status) {
    const vtt = key && webVttCache && await webVttCache.read(key, status);
    if (!vtt) return null;
    return { ...result(status, [englishTrack(status, vtt)]), diskCacheHit: true,
      ...(status === 'release_matched' ? { releaseStatus: status } : {}) };
  }
  async function embeddedResult(key, url, sourceKey) {
    const hit = cacheHit(embeddedCache, key);
    if (hit) return hit;
    const stored = await diskResult(sourceKey, 'embedded_matched');
    if (stored) {
      rememberEmbedded(key, stored, 6 * 60 * 60_000);
      return stored;
    }
    if (!extractEmbedded) return result('embedded_unavailable');
    if (embeddedJobs.has(key) || embeddedJobs.size >= 1) return result('embedded_pending');
    const job = Promise.resolve().then(() => extractEmbedded(url, { sourceKey })).then(async value => {
      const oversized = typeof value === 'string' && Buffer.byteLength(value) > MAX_EMBEDDED_VTT_BYTES;
      const vtt = typeof value === 'string' && !oversized && toWebVtt(value, MAX_EMBEDDED_VTT_BYTES);
      const outcome = oversized || (vtt && Buffer.byteLength(vtt) > MAX_EMBEDDED_VTT_BYTES)
        ? { ...result('embedded_limit'), embeddedLimit: 'webvtt_output' }
        : vtt ? result('embedded_matched', [englishTrack('embedded_matched', vtt)])
          : result('embedded_unavailable');
      if (outcome.subtitleTracks.length && sourceKey && webVttCache) {
        await webVttCache.write(sourceKey, outcome.status, vtt);
      }
      rememberEmbedded(key, outcome, outcome.subtitleTracks.length ? 6 * 60 * 60_000 : 5 * 60_000);
    }).catch(error => {
      const status = ['embedded_timeout', 'embedded_limit', 'embedded_no_english', 'embedded_dependency_unavailable',
        'embedded_loopback_failed', 'embedded_probe_failed', 'embedded_conversion_failed', 'embedded_range_rejected',
        'embedded_upstream_timeout', 'embedded_upstream_unavailable', 'embedded_upstream_denied',
        'embedded_upstream_interrupted'].includes(error?.code)
        ? error.code : 'embedded_unavailable';
      const embeddedLimit = status === 'embedded_limit' &&
        ['media_bytes', 'media_requests', 'probe_output', 'webvtt_output'].includes(error?.limit) ? error.limit : undefined;
      const details = {};
      if (embeddedLimit) details.embeddedLimit = embeddedLimit;
      if (embeddedLimit && ['probe', 'extraction'].includes(error?.phase)) details.embeddedPhase = error.phase;
      if (embeddedLimit === 'media_bytes' && Number.isSafeInteger(error?.mediaLimitBytes) &&
          error.mediaLimitBytes > 0 && error.mediaLimitBytes <= 8192 * 1024 ** 2) {
        details.embeddedEffectiveMediaLimitBytes = error.mediaLimitBytes;
      }
      rememberEmbedded(key, { ...result(status), ...details }, 5 * 60_000);
    })
      .finally(() => embeddedJobs.delete(key));
    embeddedJobs.set(key, job);
    return result('embedded_pending');
  }
  async function providerLookup(key, signal, choose, matchStatus) {
    const hit = cacheHit(providerCache, key);
    if (hit) return hit;
    if (providerJobs.has(key)) return providerJobs.get(key);
    if (providerCooldown > now()) return result('provider_limited');
    let stage = 'search';
    const job = (async () => {
      const headers = { 'Api-Key': apiKey, 'User-Agent': agent, Accept: 'application/json' };
      const search = async query => {
        const reply = await read(`${API}/subtitles?${query}`, {
          signal, max: 512 * 1024, headers, redirects: 2, allowAuthenticatedRedirect: allowSearchRedirect,
        });
        return providerJson(reply);
      };
      const { fileId, status } = await choose(search);
      if (!fileId) {
        const miss = result(status);
        remember(providerCache, key, miss, 10 * 60_000);
        return miss;
      }
      stage = 'download_link';
      const download = await read(`${API}/download`, {
        signal, max: 16 * 1024, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_id: fileId }),
      });
      const info = providerJson(download);
      if (typeof info?.link !== 'string') throw providerError('invalid_provider_response');
      if (info.remaining === 0) providerCooldown = now() + 60 * 60_000;
      stage = 'subtitle_file';
      const file = await read(info.link, { signal, max: MAX_TEXT, allowHost: openSubtitlesHost, redirects: 2 });
      const vtt = toWebVtt(file.buffer.toString('utf8'));
      const tracks = vtt && Buffer.byteLength(vtt) <= MAX_TEXT ? [englishTrack(matchStatus, vtt)] : [];
      const outcome = result(tracks.length ? matchStatus : 'unsupported_subtitle_format', tracks);
      remember(providerCache, key, outcome, tracks.length ? 6 * 60 * 60_000 : 10 * 60_000);
      return outcome;
    })().catch((error) => {
      if (error.httpStatus === 429) providerCooldown = now() + 60_000;
      const status = error.httpStatus === 429 ? 'provider_limited' :
        [401, 403].includes(error.httpStatus) && stage !== 'subtitle_file' ? 'provider_access_denied' :
        signal.aborted ? 'provider_timeout' : 'provider_unavailable';
      if (matchStatus !== 'release_matched') return result(status);
      const reason = ['invalid_provider_json', 'invalid_provider_response', 'provider_http_error',
        'provider_redirect_rejected', 'provider_response_encoding', 'provider_response_limit'].includes(error.code)
        ? error.code : signal.aborted ? 'timeout' : error.httpStatus ? 'provider_http_error' : 'transport_error';
      const httpStatus = Number.isInteger(error.httpStatus) && error.httpStatus >= 300 && error.httpStatus <= 599
        ? error.httpStatus : undefined;
      return { ...result(status), failure: { stage, reason, ...(httpStatus ? { httpStatus } : {}) } };
    }).finally(() => providerJobs.delete(key));
    providerJobs.set(key, job);
    return job;
  }
  function lookup(hash, signal) {
    return providerLookup(`hash:${hash}`, signal, async search => {
      const query = new URLSearchParams({ foreign_parts_only: 'exclude', languages: 'en', moviehash: hash, moviehash_match: 'only' });
      const { data } = await search(query);
      if (!Array.isArray(data)) throw new Error('Invalid subtitle search response');
      for (const entry of data) {
        const file = entry?.attributes?.moviehash_match === true && englishSingleFile(entry.attributes);
        if (file) return { fileId: file.file_id };
      }
      return { status: 'no_exact_english_match' };
    }, 'matched');
  }
  return {
    issue(url, device, section, sidecarSource, episodeRelease, embeddedSourceKey) {
      if ((!apiKey && !extractEmbedded && !sidecarSource && !(webVttCache && embeddedSourceKey)) || !url || section === 'adult') return null;
      prune(tickets, 512);
      const id = randomBytes(18).toString('base64url');
      tickets.set(id, { url, device: String(device), section, sidecarSource, episodeRelease, embeddedSourceKey, expires: now() + (extractEmbedded ? 240_000 : 120_000) });
      return id;
    },
    readTicket(id, device) {
      const record = /^[a-zA-Z0-9_-]{24}$/.test(id || '') && tickets.get(id);
      return record && record.expires > now() && record.device === String(device) ? record : null;
    },
    async find(url, { pollEmbedded = false, episodeRelease, largeEmbeddedVtt = false, maxEmbeddedVttBytes, embeddedSourceKey } = {}) {
      const sourceKey = createHash('sha256').update(url).digest('hex');
      const releaseKey = episodeRelease ? JSON.stringify(episodeRelease) : '';
      const durableReleaseKey = embeddedSourceKey && releaseKey && createHash('sha256')
        .update(JSON.stringify([embeddedSourceKey, releaseKey])).digest('hex');
      const key = releaseKey ? `${sourceKey}:${releaseKey}` : sourceKey;
      let embeddedStatus, embeddedLimit, embeddedPhase, embeddedEffectiveMediaLimitBytes;
      if (extractEmbedded || (webVttCache && embeddedSourceKey)) {
        const embedded = await embeddedResult(embeddedSourceKey ? `${sourceKey}:${embeddedSourceKey}` : sourceKey, url, embeddedSourceKey);
        const matched = embedded.status === 'embedded_matched';
        const clientLimit = Number.isSafeInteger(maxEmbeddedVttBytes) && maxEmbeddedVttBytes >= MAX_TEXT
          ? Math.min(maxEmbeddedVttBytes, MAX_EMBEDDED_VTT_BYTES)
          : largeEmbeddedVtt ? LEGACY_LARGE_VTT_BYTES : MAX_TEXT;
        if ((matched && Buffer.byteLength(embedded.subtitleTracks[0].vtt) <= clientLimit) ||
            (pollEmbedded && embedded.status === 'embedded_pending')) return embedded;
        embeddedStatus = matched ? 'embedded_limit' : embedded.status;
        embeddedLimit = matched ? 'webvtt_output' : embedded.embeddedLimit;
        embeddedPhase = embedded.embeddedPhase;
        embeddedEffectiveMediaLimitBytes = embedded.embeddedEffectiveMediaLimitBytes;
      }
      const annotate = outcome => embeddedStatus ? {
        ...outcome, embeddedStatus, ...(embeddedLimit ? { embeddedLimit } : {}),
        ...(embeddedPhase ? { embeddedPhase } : {}),
        ...(embeddedEffectiveMediaLimitBytes ? { embeddedEffectiveMediaLimitBytes } : {}),
      } : outcome;
      const hit = cacheHit(cached, key);
      if (hit) return annotate(hit);
      if (inFlight.has(key)) return annotate(await inFlight.get(key));
      if (inFlight.size >= 2) return annotate(result('busy'));
      const fingerprintSignal = AbortSignal.timeout(FINGERPRINT_MS);
      let fingerprintRange;
      const work = (async () => {
        const stored = await diskResult(embeddedSourceKey, 'matched') || await diskResult(durableReleaseKey, 'release_matched');
        if (stored) {
          remember(cached, key, stored, 6 * 60 * 60_000);
          return stored;
        }
        if (!apiKey) return result('embedded_unavailable');
        let hash, timedOut = false;
        try { hash = await fingerprint(url, fingerprintSignal, read, sampleAttemptMs, (range) => { fingerprintRange = range; }); }
        catch (error) { timedOut = ['AbortError', 'TimeoutError'].includes(error.name) || error.code === 'ETIMEDOUT' || error.httpStatus === 408; }
        const providerSignal = AbortSignal.timeout(PROVIDER_MS);
        const failedRange = fingerprintRange;
        fingerprintRange = undefined;
        const exact = hash ? await lookup(hash, providerSignal) : {
          ...result(timedOut || fingerprintSignal.aborted ? 'fingerprint_timeout' : 'fingerprint_unavailable'),
          ...(failedRange ? { fingerprintRange: failedRange } : {}),
        };
        let outcome = exact;
        if (episodeRelease && !providerSignal.aborted &&
            ['no_exact_english_match', 'fingerprint_timeout', 'fingerprint_unavailable'].includes(exact.status)) {
          const fallback = await providerLookup(`release:${releaseKey}`, providerSignal,
            search => findEpisodeRelease(episodeRelease, search), 'release_matched');
          outcome = { ...(fallback.subtitleTracks.length ? fallback : exact), releaseStatus: fallback.status,
            ...(fallback.failure ? { releaseFailure: fallback.failure } : {}) };
        }
        const durableKey = outcome.status === 'release_matched' ? durableReleaseKey : embeddedSourceKey;
        if (outcome.subtitleTracks.length && durableKey && webVttCache) {
          await webVttCache.write(durableKey, outcome.status, outcome.subtitleTracks[0].vtt);
        }
        const ttl = outcome.subtitleTracks.length ? 6 * 60 * 60_000 : outcome.status === 'no_exact_english_match' && !outcome.releaseFailure ? 10 * 60_000 : 30_000;
        remember(cached, key, outcome, ttl);
        return outcome;
      })();
      let timeout;
      const deadline = new Promise(resolve => {
        timeout = setTimeout(() => resolve(fingerprintRange
          ? { ...result('fingerprint_timeout'), fingerprintRange } : result('lookup_timeout')), FINGERPRINT_MS + PROVIDER_MS + 500);
      });
      const job = Promise.race([work, deadline]).finally(() => { clearTimeout(timeout); inFlight.delete(key); });
      inFlight.set(key, job);
      return annotate(await job);
    },
  };
}

module.exports = { createAutomaticSubtitles, movieHash, toWebVtt };
