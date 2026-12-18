const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_TRACK_BYTES = 256 * 1024;
const TRACK_FILE = /^([a-z]{2,3}(?:-[a-z0-9]{2,8})*)\.vtt$/i;

function subtitleSourceKey(input, playbackUrl) {
  if (!/^[a-f0-9]{40}$/i.test(input?.hash || '') || !['movie', 'series'].includes(input.type)) return null;
  if (input.type === 'series' && (!Number.isInteger(input.season_int) || !Number.isInteger(input.episode_int))) return null;
  let url;
  try { url = new URL(playbackUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  // Signed provider query strings rotate; the authorized source and resolved file path must both match.
  return createHash('sha256').update(JSON.stringify([
    input.hash.toLowerCase(), input.type, input.season_int ?? null, input.episode_int ?? null, url.origin, url.pathname
  ])).digest('hex');
}

async function readMovieSubtitles(root, input, playbackUrl) {
  if (!root) return [];
  const key = subtitleSourceKey(input, playbackUrl);
  if (!key) return [];
  const directory = path.join(root, key);
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const files = entries.filter(entry => entry.isFile() && TRACK_FILE.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 4);
    const tracks = await Promise.all(files.map(async ({ name }) => {
      const filename = path.join(directory, name);
      try {
        const info = await fs.stat(filename);
        if (info.size > MAX_TRACK_BYTES) return null;
        const vtt = await fs.readFile(filename, 'utf8');
        if (Buffer.byteLength(vtt) > MAX_TRACK_BYTES || !/^\uFEFF?WEBVTT(?:[ \t]|\r?\n)/.test(vtt)) return null;
        const language = name.match(TRACK_FILE)[1];
        const label = new Intl.DisplayNames(['en'], { type: 'language' }).of(language) || language;
        return { language, label, vtt };
      } catch { return null; }
    }));
    return tracks.filter(Boolean);
  } catch {
    // Missing or unusable optional captions must never stop video playback.
    return [];
  }
}

module.exports = { readMovieSubtitles, subtitleSourceKey };
