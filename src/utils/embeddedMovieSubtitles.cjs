const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const dns = require('node:dns/promises');
const http = require('node:http');
const https = require('node:https');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createPinnedLookup } = require('./pinnedLookup.cjs');
const { publicAddress } = require('./scraperHttp.cjs');

const MAX_VTT = 256 * 1024;
const TEXT = new Set(['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const extractionError = code => Object.assign(new Error('Embedded caption extraction stopped'), { code });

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
    req.setTimeout(8000, () => req.destroy(new Error('Caption media read timeout')));
  });
}

function collect(binary, args, signal, max) {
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
      if (overflow) return reject(extractionError('embedded_limit'));
      if (code !== 0 || error) return reject(new Error('Caption process failed'));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

function createEmbeddedExtractor({
  ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', maxBytes = 1024 ** 3, timeoutMs = 90_000,
  open = openMedia, run = collect,
} = {}) {
  return async function extract(url) {
    const source = new URL(url);
    if (source.protocol !== 'https:' || source.username || source.password || source.port ||
        /\.(?:m3u8|mpd)(?:$|\/)/i.test(source.pathname)) return null;
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = setTimeout(() => controller.abort(), timeoutMs);
    const path = '/' + randomBytes(18).toString('hex');
    let bytes = 0, requests = 0, fileSize, etag, invalid = false, limitReached = false;
    // The media tools only see this loopback URL. Node validates and pins all upstream requests.
    const relay = http.createServer(async (req, res) => {
      if (req.method !== 'GET' || req.url !== path) { res.writeHead(404).end(); return; }
      const range = req.headers.range || 'bytes=0-';
      const offset = /^bytes=(\d+)-$/.exec(range);
      if (!offset || ++requests > 64) {
        limitReached ||= requests > 64;
        invalid = true;
        res.writeHead(416).end();
        return;
      }
      const transfer = new AbortController();
      res.once('close', () => transfer.abort());
      let upstream;
      try {
        upstream = await open(url, range, AbortSignal.any([signal, transfer.signal]));
        upstream.once('aborted', () => { if (!transfer.signal.aborted) invalid = true; });
        const { headers, statusCode } = upstream;
        const partial = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] || '');
        const size = Number(partial ? partial[3] : headers['content-length']);
        const wanted = Number(offset[1]);
        if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(wanted) ||
            (statusCode === 206 ? !partial || Number(partial[1]) !== wanted || Number(partial[2]) !== size - 1 ||
              Number(headers['content-length']) !== size - wanted || wanted >= size : statusCode !== 200 || wanted !== 0) ||
            (headers['content-encoding'] && headers['content-encoding'] !== 'identity') ||
            (fileSize !== undefined && size !== fileSize) || (etag && etag !== headers.etag)) {
          invalid = true;
          throw new Error('Invalid caption media response');
        }
        fileSize = size;
        etag ||= headers.etag;
        const headersOut = { 'Content-Length': size - wanted, 'Accept-Ranges': 'bytes' };
        if (partial) headersOut['Content-Range'] = partial[0];
        res.writeHead(statusCode, headersOut);
        const limit = new Transform({ transform(chunk, _encoding, next) {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            invalid = true;
            limitReached = true;
            next(new Error('Caption media budget reached'));
          } else next(null, chunk);
        } });
        await pipeline(upstream, limit, res);
      } catch {
        upstream?.destroy();
        if (!transfer.signal.aborted) invalid = true;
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
      const info = await run(ffprobe, ['-v', 'error', ...input, '-select_streams', 's', '-show_streams', '-of', 'json', local], signal, 512 * 1024);
      const track = englishTextTrack(JSON.parse(info).streams);
      if (invalid) throw extractionError('embedded_unavailable');
      if (!track) throw extractionError('embedded_no_english');
      const vtt = await run(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', ...input, '-i', local,
        '-map', `0:${track.index}`, '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1'], signal, MAX_VTT);
      if (invalid) throw extractionError('embedded_unavailable');
      return vtt;
    } catch (error) {
      if (signal.aborted) throw extractionError('embedded_timeout');
      if (limitReached) throw extractionError('embedded_limit');
      throw error;
    } finally {
      clearTimeout(deadline);
      controller.abort();
      relay.close();
      relay.closeAllConnections();
    }
  };
}

module.exports = { createEmbeddedExtractor, englishTextTrack };
