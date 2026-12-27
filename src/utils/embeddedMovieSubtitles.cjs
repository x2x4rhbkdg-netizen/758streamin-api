const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const dns = require('node:dns/promises');
const http = require('node:http');
const https = require('node:https');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createPinnedLookup } = require('./pinnedLookup.cjs');
const { publicAddress } = require('./scraperHttp.cjs');

const MAX_EMBEDDED_VTT_BYTES = 8 * 1024 * 1024;
const MIB = 1024 * 1024;
function embeddedAdaptiveMediaCeiling(configured) {
  if (configured === 0) return 0;
  return (Number.isSafeInteger(configured) && configured >= 64 && configured <= 8192 ? configured : 2048) * MIB;
}

const exactSourceKey = /^[a-f0-9]{64}$/;

function embeddedMediaBudget(defaultMiB, configured) {
  const base = Number.isSafeInteger(defaultMiB) && defaultMiB >= 64 && defaultMiB <= 8192 ? defaultMiB : 1024;
  const limits = new Map();
  let values;
  try { if (typeof configured === 'string' && configured.length <= 12000) values = JSON.parse(configured); }
  catch { /* An invalid optional override must leave the normal budget in place. */ }
  if (values && typeof values === 'object' && !Array.isArray(values)) {
    for (const [key, mib] of Object.entries(values).slice(0, 64)) {
      if (exactSourceKey.test(key) && Number.isSafeInteger(mib) && mib > base && mib <= 2048) limits.set(key, mib);
    }
  }
  return key => (limits.get(key) || base) * MIB;
}
const TEXT = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const RETRY_STATUS = new Set([408, 502, 503, 504]);
const RETRY_CODE = new Set(['EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT']);
const extractionError = code => Object.assign(new Error('Embedded caption extraction stopped'), { code });
const limitError = limit => Object.assign(extractionError('embedded_limit'), { limit });

function englishTextTrack(streams) {
  return (Array.isArray(streams) ? streams : []).filter(track =>
    Number.isSafeInteger(track.index) && track.index >= 0 && TEXT.has(track.codec_name) &&
    /^(en|eng)(?:[-_]|$)/i.test(track.tags?.language || '') &&
    !track.disposition?.forced && !track.disposition?.comment
  ).sort((a, b) => Number(!!b.disposition?.default) - Number(!!a.disposition?.default))[0];
}

async function openMedia(value, range, signal, redirects = 0) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.href.length > 12000) {
    throw new Error('Invalid caption media destination');
  }
  const addresses = await dns.lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new Error('Invalid caption media address');
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      signal, lookup: createPinnedLookup(addresses), autoSelectFamily: true,
      headers: { Range: range, 'Accept-Encoding': 'identity' },
    }, res => {
      if (!REDIRECT.has(res.statusCode)) return resolve(res);
      res.destroy();
      if (!res.headers.location || redirects >= 2) return reject(new Error('Invalid caption media redirect'));
      try { resolve(openMedia(new URL(res.headers.location, url).href, range, signal, redirects + 1)); }
      catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(extractionError('ETIMEDOUT')));
  });
}

function collect(binary, args, signal, max, outputLimit) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, LANG: 'C' },
    });
    const chunks = [];
    let size = 0, overflow = false, error;
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > max) {
        overflow = true;
        child.kill('SIGKILL');
      } else chunks.push(chunk);
    });
    child.on('error', cause => { error = cause; });
    child.on('close', code => {
      if (overflow) return reject(limitError(outputLimit));
      if (error?.code === 'ENOENT' || error?.code === 'EACCES') return reject(extractionError('embedded_dependency_unavailable'));
      if (code !== 0 || error) return reject(new Error('Caption process failed'));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

async function openWithRetry(open, url, range, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await open(url, range, signal);
      if (attempt || !RETRY_STATUS.has(response.statusCode)) return response;
      response.destroy();
    } catch (error) {
      if (attempt || signal.aborted || !RETRY_CODE.has(error.code)) throw error;
    }
  }
}

function createEmbeddedExtractor({
  ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', maxBytes = 1024 ** 3, timeoutMs = 90_000,
  open = openMedia, run = collect, mediaBudget = () => maxBytes, adaptiveMaxBytes = 0, seekAllowanceBytes = 64 * MIB,
} = {}) {
  return async function extract(url, { sourceKey } = {}) {
    let mediaLimit = mediaBudget(sourceKey);
    const source = new URL(url);
    if (source.protocol !== 'https:' || source.username || source.password || source.port ||
        /\.(?:m3u8|mpd)(?:$|\/)/i.test(source.pathname)) return null;
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = setTimeout(() => controller.abort(), timeoutMs);
    const path = '/' + randomBytes(18).toString('hex');
    let bytes = 0, requests = 0, fileSize, etag, upstreamFailure, limit;
    let phase = 'embedded_loopback_failed';
    // The media tools only see this loopback URL. Node validates and pins all upstream requests.
    const relay = http.createServer(async (req, res) => {
      if (req.method !== 'GET' || req.url !== path) { res.writeHead(404).end(); return; }
      const range = req.headers.range || 'bytes=0-';
      const offset = /^bytes=(\d+)-$/.exec(range);
      if (!offset || ++requests > 64) {
        if (requests > 64) limit ||= 'media_requests';
        upstreamFailure ||= 'embedded_range_rejected';
        res.writeHead(416).end();
        return;
      }
      const transfer = new AbortController();
      res.once('close', () => transfer.abort());
      let upstream;
      try {
        upstream = await openWithRetry(open, url, range, AbortSignal.any([signal, transfer.signal]));
        upstream.once('aborted', () => { if (!transfer.signal.aborted) upstreamFailure ||= 'embedded_upstream_interrupted'; });
        if ([401, 403].includes(upstream.statusCode)) throw extractionError('embedded_upstream_denied');
        if (upstream.statusCode === 404 || upstream.statusCode === 410) throw extractionError('embedded_upstream_unavailable');
        if (RETRY_STATUS.has(upstream.statusCode)) {
          throw extractionError(upstream.statusCode === 408 || upstream.statusCode === 504
            ? 'embedded_upstream_timeout' : 'embedded_upstream_unavailable');
        }
        const { headers, statusCode } = upstream;
        const partial = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] || '');
        const size = Number(partial ? partial[3] : headers['content-length']);
        const wanted = Number(offset[1]);
        if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(wanted) ||
            (statusCode === 206 ? !partial || Number(partial[1]) !== wanted || Number(partial[2]) !== size - 1 ||
              (headers['content-length'] !== undefined && Number(headers['content-length']) !== size - wanted) || wanted >= size : statusCode !== 200 || wanted !== 0) ||
            (headers['content-encoding'] && headers['content-encoding'] !== 'identity') ||
            (fileSize !== undefined && size !== fileSize) || (etag && etag !== headers.etag)) {
          throw extractionError('embedded_range_rejected');
        }
        fileSize = size;
        etag ||= headers.etag;
        const headersOut = { 'Content-Length': size - wanted, 'Accept-Ranges': 'bytes' };
        if (partial) headersOut['Content-Range'] = partial[0];
        res.writeHead(statusCode, headersOut);
        const limiter = new Transform({ transform(chunk, _encoding, next) {
          bytes += chunk.length;
          if (bytes > mediaLimit) {
            limit ||= 'media_bytes';
            next(new Error('Caption media budget reached'));
          } else next(null, chunk);
        } });
        await pipeline(upstream, limiter, res);
      } catch (error) {
        if (!transfer.signal.aborted) upstreamFailure ||= error.code === 'ETIMEDOUT' ? 'embedded_upstream_timeout'
          : ['embedded_upstream_timeout', 'embedded_upstream_unavailable', 'embedded_upstream_denied',
            'embedded_range_rejected'].includes(error.code)
            ? error.code : 'embedded_upstream_unavailable';
        upstream?.destroy();
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
      }
    });
    try {
      await new Promise((resolve, reject) => {
        relay.once('error', reject);
        relay.listen(0, '127.0.0.1', resolve);
      });
      const local = `http://127.0.0.1:${relay.address().port}${path}`;
      const input = ['-protocol_whitelist', 'http,tcp', '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2'];
      phase = 'embedded_probe_failed';
      const info = await run(ffprobe, ['-v', 'error', ...input, '-select_streams', 's', '-show_streams', '-of', 'json', local], signal, 512 * 1024, 'probe_output');
      if (limit) throw limitError(limit);
      const track = englishTextTrack(JSON.parse(info).streams);
      if (upstreamFailure) throw extractionError(upstreamFailure);
      if (!track) throw extractionError('embedded_no_english');
      if (fileSize !== undefined) {
        // Include bounded rereads for demuxer seeks without exceeding the configured ceiling.
        mediaLimit = Math.max(mediaLimit, Math.min(adaptiveMaxBytes, fileSize + bytes + seekAllowanceBytes));
      }
      phase = 'embedded_conversion_failed';
      const vtt = await run(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-nofind_stream_info', ...input, '-i', local,
        '-map', `0:${track.index}`, '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1'], signal, MAX_EMBEDDED_VTT_BYTES, 'webvtt_output');
      if (limit) throw limitError(limit);
      if (upstreamFailure) throw extractionError(upstreamFailure);
      return vtt;
    } catch (error) {
      if (limit) throw Object.assign(limitError(limit), {
        phase: phase === 'embedded_conversion_failed' ? 'extraction' : 'probe',
        ...(limit === 'media_bytes' ? { mediaLimitBytes: mediaLimit } : {}),
      });
      if (signal.aborted) throw extractionError('embedded_timeout');
      if (upstreamFailure) throw extractionError(upstreamFailure);
      if (['embedded_limit', 'embedded_dependency_unavailable', 'embedded_no_english'].includes(error.code)) throw error;
      throw extractionError(phase);
    } finally {
      clearTimeout(deadline);
      controller.abort();
      relay.close();
      relay.closeAllConnections();
    }
  };
}

module.exports = { createEmbeddedExtractor, embeddedMediaBudget, embeddedAdaptiveMediaCeiling, englishTextTrack, MAX_EMBEDDED_VTT_BYTES };
