const { publicMusicCatalogUrl } = require('./starterMusicCatalog.cjs');

const jamendoCatalogPath = '/v1/music/catalog/jamendo.json';
const SUCCESS_TTL_MS = 300000;
const ERROR_TTL_MS = 30000;
const MAX_BYTES = 1024 * 1024;
const MAX_TRACKS = 200;

function jamendoClientId() {
  const id = process.env.JAMENDO_CLIENT_ID?.trim() || '';
  return /^[a-z0-9_-]{1,128}$/i.test(id) ? id : '';
}

const jamendoMusicCatalogUrl = () => publicMusicCatalogUrl(jamendoCatalogPath);
const label = value => typeof value === 'string' ? value.trim().slice(0, 300) : '';
const number = value => /^(?:[1-9]\d{0,14})$/.test(String(value)) ? Number(value) : undefined;

function mediaUrl(value, clientId) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return '';
  let url;
  let decoded;
  try { url = new URL(value); decoded = decodeURIComponent(url.href); } catch { return ''; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !/(?:^|\.)jamendo\.com$/.test(url.hostname) || url.searchParams.has('client_id') ||
      (clientId && decoded.includes(clientId))) return '';
  return url.href;
}

function mapJamendoCatalog(payload, clientId) {
  if (payload?.headers?.status !== 'success' || !Array.isArray(payload.results)) {
    throw new Error('Invalid Jamendo catalog');
  }
  const tracks = [];
  const seen = new Set();
  for (const album of payload.results) {
    const albumId = number(album?.id);
    const albumTitle = label(album?.name);
    const artist = label(album?.artist_name);
    if (!albumId || !albumTitle || !artist || !Array.isArray(album.tracks)) continue;
    const artwork = mediaUrl(album.image, clientId);
    for (const track of album.tracks) {
      const id = number(track?.id);
      const title = label(track?.name);
      const url = mediaUrl(track?.audio, clientId);
      if (!id || !title || !url || seen.has(id)) continue;
      seen.add(id);
      tracks.push({
        id: `jamendo-${id}`,
        title,
        artist,
        album: albumTitle,
        album_id: `jamendo-album-${albumId}`,
        album_artist: artist,
        ...(artwork ? { album_artwork_url: artwork } : {}),
        track_number: number(track.position),
        duration_seconds: number(track.duration),
        audio_url: url,
        source: 'jamendo',
        source_url: `https://www.jamendo.com/track/${id}`,
        license: label(track.license_ccurl),
      });
      if (tracks.length === MAX_TRACKS) return { version: 1, tracks };
    }
  }
  if (!tracks.length) throw new Error('No playable Jamendo tracks');
  return { version: 1, tracks };
}

async function fetchJamendoCatalog(clientId, fetcher) {
  const url = new URL('https://api.jamendo.com/v3.0/albums/tracks/');
  url.search = new URLSearchParams({
    client_id: clientId, format: 'json', type: 'album', limit: '8',
    order: 'popularity_week', audioformat: 'mp32', imagesize: '300',
  });
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error('Jamendo catalog unavailable');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error('Jamendo catalog too large');
    chunks.push(chunk);
  }
  return mapJamendoCatalog(JSON.parse(Buffer.concat(chunks, size)), clientId);
}

function createJamendoCatalogHandler({ getClientId = jamendoClientId, fetcher = fetch, now = Date.now } = {}) {
  let state;
  return async (_req, res) => {
    const key = getClientId();
    if (!key) return res.set('Cache-Control', 'no-store').status(404).json({ error: 'Jamendo is not configured' });
    if (!state || state.key !== key || (!state.pending && state.expires <= now())) {
      const entry = { key, pending: true, expires: 0 };
      entry.result = fetchJamendoCatalog(key, fetcher).then(
        data => { entry.expires = now() + SUCCESS_TTL_MS; return data; },
        () => { entry.expires = now() + ERROR_TTL_MS; return null; },
      ).finally(() => { entry.pending = false; });
      state = entry;
    }
    const data = await state.result;
    if (!data) return res.set('Cache-Control', 'no-store').status(502).json({ error: 'Jamendo catalog unavailable' });
    return res.set('Cache-Control', 'public, max-age=60').json(data);
  };
}

module.exports = { jamendoClientId, jamendoMusicCatalogUrl, jamendoCatalogPath, createJamendoCatalogHandler };
