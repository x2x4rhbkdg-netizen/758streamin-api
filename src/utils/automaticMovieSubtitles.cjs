const { createHash, randomBytes } = require('node:crypto');
const dns = require('node:dns/promises');
const https = require('node:https');
const { publicAddress } = require('./scraperHttp.cjs');
const { createPinnedLookup } = require('./pinnedLookup.cjs');

const SAMPLE = 64 * 1024;
const MAX_TEXT = 256 * 1024;
const FINGERPRINT_MS = 14_000;
const SAMPLE_ATTEMPT_MS = 5_000;
const PROVIDER_MS = 7_000;
const API = 'https://api.opensubtitles.com/api/v1';
const redirectCodes = new Set([301, 302, 303, 307, 308]);
const result = (status, subtitleTracks = []) => ({ status, subtitleTracks });

async function readHttps(value, { signal, max, range, allowHost = () => true, method = 'GET', headers = {}, body, redirects = 0 }) {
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
          // Redirects are used only for unauthenticated media samples and downloads.
          resolve(readHttps(new URL(response.headers.location, url).href, { signal, max, range, allowHost, redirects: redirects - 1 }));
        } catch (error) { reject(error); }
        return;
      }
      const encoding = response.headers['content-encoding'];
      if (response.statusCode !== (range ? 206 : 200) || (encoding && encoding !== 'identity') ||
          Number(response.headers['content-length']) > max) {
        response.destroy();
        reject(Object.assign(new Error('Subtitle lookup response unavailable'), { httpStatus: response.statusCode }));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > max) {
          response.destroy(new Error('Subtitle lookup response exceeds its limit'));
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

function toWebVtt(value) {
  const input = value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (Buffer.byteLength(input) > MAX_TEXT || /\u0000/.test(input)) return null;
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

function createAutomaticSubtitles({ apiKey, agent = 'StreamIN v3.4.0', read = readHttps, now = Date.now, sampleAttemptMs = SAMPLE_ATTEMPT_MS, extractEmbedded } = {}) {
  const tickets = new Map(), cached = new Map(), byFileHash = new Map(), inFlight = new Map(), hashJobs = new Map();
  const embeddedCache = new Map(), embeddedJobs = new Map();
  let providerCooldown = 0;
  const prune = (map, max) => {
    for (const [key, item] of map) if (item.expires <= now()) map.delete(key);
    while (map.size >= max) map.delete(map.keys().next().value);
  };
  const remember = (map, key, value, ttl) => {
    prune(map, 64);
    map.set(key, { value, expires: now() + ttl });
  };
  const cacheHit = (map, key) => {
    const entry = map.get(key);
    return entry && entry.expires > now() ? entry.value : null;
  };
  function embeddedResult(key, url) {
    const hit = cacheHit(embeddedCache, key);
    if (hit) return hit;
    if (embeddedJobs.has(key) || embeddedJobs.size >= 1) return result('embedded_pending');
    const job = Promise.resolve().then(() => extractEmbedded(url)).then(value => {
      const vtt = typeof value === 'string' && toWebVtt(value);
      const outcome = vtt && Buffer.byteLength(vtt) <= MAX_TEXT
        ? result('embedded_matched', [{ language: 'en', label: 'English (Embedded)', vtt }])
        : result('embedded_unavailable');
      remember(embeddedCache, key, outcome, vtt ? 6 * 60 * 60_000 : 5 * 60_000);
    }).catch(error => {
      const status = ['embedded_timeout', 'embedded_limit', 'embedded_no_english', 'embedded_dependency_unavailable',
        'embedded_loopback_failed', 'embedded_probe_failed', 'embedded_conversion_failed', 'embedded_range_rejected',
        'embedded_upstream_timeout', 'embedded_upstream_unavailable', 'embedded_upstream_denied',
        'embedded_upstream_interrupted'].includes(error?.code)
        ? error.code : 'embedded_unavailable';
      remember(embeddedCache, key, result(status), 5 * 60_000);
    })
      .finally(() => embeddedJobs.delete(key));
    embeddedJobs.set(key, job);
    return result('embedded_pending');
  }
  async function lookup(hash, signal) {
    const hit = cacheHit(byFileHash, hash);
    if (hit) return hit;
    if (hashJobs.has(hash)) return hashJobs.get(hash);
    if (providerCooldown > now()) return result('provider_limited');
    const job = (async () => {
      const headers = { 'Api-Key': apiKey, 'User-Agent': agent, Accept: 'application/json' };
      const query = new URLSearchParams({ foreign_parts_only: 'exclude', languages: 'en', moviehash: hash, moviehash_match: 'only' });
      const search = await read(`${API}/subtitles?${query}`, { signal, max: 512 * 1024, headers });
      const entries = JSON.parse(search.buffer.toString('utf8')).data;
      if (!Array.isArray(entries)) throw new Error('Invalid subtitle search response');
      const match = entries.find(({ attributes: a }) =>
        a?.moviehash_match === true && /^en(?:[-_]|$)/i.test(a.language || '') &&
        a.foreign_parts_only !== true && a.files?.length === 1 &&
        Number.isSafeInteger(a.files[0].file_id) && a.files[0].file_id > 0);
      if (!match) {
        const miss = result('no_exact_english_match');
        remember(byFileHash, hash, miss, 10 * 60_000);
        return miss;
      }
      const download = await read(`${API}/download`, {
        signal, max: 16 * 1024, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_id: match.attributes.files[0].file_id }),
      });
      const info = JSON.parse(download.buffer.toString('utf8'));
      if (info.remaining === 0) providerCooldown = now() + 60 * 60_000;
      const file = await read(info.link, { signal, max: MAX_TEXT, allowHost: openSubtitlesHost, redirects: 2 });
      const vtt = toWebVtt(file.buffer.toString('utf8'));
      const tracks = vtt && Buffer.byteLength(vtt) <= MAX_TEXT ? [{ language: 'en', label: 'English (OpenSubtitles)', vtt }] : [];
      const outcome = result(tracks.length ? 'matched' : 'unsupported_subtitle_format', tracks);
      remember(byFileHash, hash, outcome, tracks.length ? 6 * 60 * 60_000 : 10 * 60_000);
      return outcome;
    })().catch((error) => {
      if (error.httpStatus === 429) {
        providerCooldown = now() + 60_000;
        return result('provider_limited');
      }
      if ([401, 403].includes(error.httpStatus)) return result('provider_access_denied');
      return result(signal.aborted ? 'provider_timeout' : 'provider_unavailable');
    }).finally(() => hashJobs.delete(hash));
    hashJobs.set(hash, job);
    return job;
  }
  return {
    issue(url, device, section) {
      if ((!apiKey && !extractEmbedded) || !url || section === 'adult') return null;
      prune(tickets, 512);
      const id = randomBytes(18).toString('base64url');
      tickets.set(id, { url, device: String(device), section, expires: now() + (extractEmbedded ? 240_000 : 120_000) });
      return id;
    },
    readTicket(id, device) {
      const record = /^[a-zA-Z0-9_-]{24}$/.test(id || '') && tickets.get(id);
      return record && record.expires > now() && record.device === String(device) ? record : null;
    },
    async find(url, { pollEmbedded = false } = {}) {
      const key = createHash('sha256').update(url).digest('hex');
      let embeddedStatus;
      if (extractEmbedded) {
        const embedded = embeddedResult(key, url);
        if (embedded.status === 'embedded_matched' || (pollEmbedded && embedded.status === 'embedded_pending')) return embedded;
        embeddedStatus = embedded.status;
      }
      const annotate = outcome => embeddedStatus ? { ...outcome, embeddedStatus } : outcome;
      if (!apiKey) return annotate(result('embedded_unavailable'));
      const hit = cacheHit(cached, key);
      if (hit) return annotate(hit);
      if (inFlight.has(key)) return annotate(await inFlight.get(key));
      if (inFlight.size >= 2) return annotate(result('busy'));
      const fingerprintSignal = AbortSignal.timeout(FINGERPRINT_MS);
      let fingerprintRange;
      const work = (async () => {
        let hash, timedOut = false;
        try { hash = await fingerprint(url, fingerprintSignal, read, sampleAttemptMs, (range) => { fingerprintRange = range; }); }
        catch (error) { timedOut = ['AbortError', 'TimeoutError'].includes(error.name) || error.code === 'ETIMEDOUT' || error.httpStatus === 408; }
        if (hash) fingerprintRange = undefined;
        const outcome = hash ? await lookup(hash, AbortSignal.timeout(PROVIDER_MS)) : {
          ...result(timedOut || fingerprintSignal.aborted ? 'fingerprint_timeout' : 'fingerprint_unavailable'),
          ...(fingerprintRange ? { fingerprintRange } : {}),
        };
        const ttl = outcome.status === 'matched' ? 6 * 60 * 60_000 : outcome.status === 'no_exact_english_match' ? 10 * 60_000 : 30_000;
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
