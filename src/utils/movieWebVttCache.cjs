const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { MAX_EMBEDDED_VTT_BYTES } = require('./embeddedMovieSubtitles.cjs');

const DAY = 24 * 60 * 60 * 1000;
const TTL = { embedded_matched: 30 * DAY, matched: 7 * DAY, release_matched: 7 * DAY };
const FILENAME = /^([a-f0-9]{64})\.(embedded_matched|matched|release_matched)\.vtt$/;
const KEY = /^[a-f0-9]{64}$/;
const MAX_FILES = 64;
const MAX_BYTES = 128 * 1024 ** 2;

function createMovieWebVttCache(root, { now = Date.now } = {}) {
  if (!root) return undefined;
  let pendingWrite = Promise.resolve();

  async function read(key, status) {
    if (!KEY.test(key || '') || !Object.hasOwn(TTL, status)) return null;
    const filename = path.join(root, `${key}.${status}.vtt`);
    try {
      const info = await fs.lstat(filename);
      if (!info.isFile() || info.size > MAX_EMBEDDED_VTT_BYTES || info.mtimeMs + TTL[status] <= now()) return null;
      const vtt = await fs.readFile(filename, 'utf8');
      return Buffer.byteLength(vtt) <= MAX_EMBEDDED_VTT_BYTES && vtt.startsWith('WEBVTT\n\n') ? vtt : null;
    } catch { return null; }
  }

  async function prune() {
    const files = await Promise.all((await fs.readdir(root, { withFileTypes: true })).map(async entry => {
      const match = FILENAME.exec(entry.name);
      if (!match || !entry.isFile()) return null;
      const filename = path.join(root, entry.name);
      const info = await fs.lstat(filename).catch(() => null);
      return info?.isFile() ? { filename, info, status: match[2] } : null;
    }));
    files.sort((a, b) => (b?.info.mtimeMs || 0) - (a?.info.mtimeMs || 0));
    let count = 0, bytes = 0;
    const time = now();
    for (const file of files) {
      if (!file) continue;
      const { filename, info, status } = file;
      if (info.mtimeMs + TTL[status] <= time || info.size > MAX_EMBEDDED_VTT_BYTES ||
          count >= MAX_FILES || bytes + info.size > MAX_BYTES) {
        await fs.unlink(filename).catch(() => {});
      } else {
        count++;
        bytes += info.size;
      }
    }
  }

  function write(key, status, vtt) {
    if (!KEY.test(key || '') || !Object.hasOwn(TTL, status) || typeof vtt !== 'string' ||
        !vtt.startsWith('WEBVTT\n\n') || Buffer.byteLength(vtt) > MAX_EMBEDDED_VTT_BYTES) return Promise.resolve();
    pendingWrite = pendingWrite.then(async () => {
      const filename = path.join(root, `${key}.${status}.vtt`);
      const temp = path.join(root, `.webvtt-${randomUUID()}.tmp`);
      try {
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        await fs.writeFile(temp, vtt, { mode: 0o600, flag: 'wx' });
        await fs.rename(temp, filename);
        await prune();
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
    }).catch(() => {}); // An unavailable optional cache must not prevent caption delivery.
    return pendingWrite;
  }

  return { read, write };
}

module.exports = { createMovieWebVttCache };
