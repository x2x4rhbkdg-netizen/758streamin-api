const { publicMusicCatalogUrl } = require('./starterMusicCatalog.cjs');

const jamendoCatalogPath = '/v1/music/catalog/jamendo.json';
const SUCCESS_TTL_MS = 300000;
const ERROR_TTL_MS = 30000;
const MAX_BYTES = 1024 * 1024;
const MAX_TRACKS = 200;
const ALBUM_PAGE_SIZE = 18;
const MAX_SONG_OFFSET = 2400;
const MAX_CACHE = 128;
const MAX_PENDING = 8;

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

function mapJamendoCatalog(albums, clientId, allowSingles) {
  const tracks = [];
  const seen = new Set();
  for (const album of albums) {
    const albumId = number(album?.id);
    const albumTitle = label(album?.name);
    const artist = label(album?.artist_name);
    if ((!allowSingles && (!albumId || !albumTitle)) || !artist || !Array.isArray(album.tracks)) continue;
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
        ...(albumId ? { album_id: `jamendo-album-${albumId}` } : {}),
        album_artist: artist,
        ...(artwork ? { [albumId ? 'album_artwork_url' : 'artwork_url']: artwork } : {}),
        track_number: number(track.position),
        duration_seconds: number(track.duration),
        audio_url: url,
        source: 'jamendo',
        source_url: `https://www.jamendo.com/track/${id}`,
        license: label(track.license_ccurl),
      });
      if (tracks.length === MAX_TRACKS) return tracks;
    }
  }
  return tracks;
}

async function fetchResults(path, clientId, params, fetcher, signal) {
  const url = new URL(path, 'https://api.jamendo.com/v3.0/');
  url.search = new URLSearchParams({
    client_id: clientId, format: 'json', audioformat: 'mp32', imagesize: '300', ...params,
  });
  const response = await fetcher(url, { redirect: 'error', signal });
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
  const payload = JSON.parse(Buffer.concat(chunks, size));
  if (payload?.headers?.status !== 'success' || !Array.isArray(payload.results)) {
    throw new Error('Invalid Jamendo catalog');
  }
  return payload.results;
}

async function fetchJamendoCatalog(clientId, { query, view, offset }, fetcher) {
  const signal = AbortSignal.timeout(8000);
  const songs = view === 'songs';
  const limit = songs ? 24 : ALBUM_PAGE_SIZE;
  const page = { limit, offset };
  const search = { search: query, order: 'relevance' };
  const ranked = { order: 'popularity_week' };
  let results;
  let albums;
  if (songs) {
    results = await fetchResults('tracks/', clientId, { ...page, ...(query ? search : ranked), type: 'single albumtrack' }, fetcher, signal);
    albums = results.map(track => ({
      id: track?.album_id, name: track?.album_name, artist_name: track?.artist_name,
      image: track?.album_image || track?.image, tracks: [track],
    }));
  } else {
    results = query
      ? await fetchResults('tracks/', clientId, { ...page, ...search, groupby: 'album_id', type: 'albumtrack' }, fetcher, signal)
      : await fetchResults('albums/', clientId, { ...page, ...ranked }, fetcher, signal);
    const ids = [...new Set(results.map(item => number(query ? item?.album_id : item?.id)).filter(Boolean))];
    // The combined endpoint's limit can count tracks, not just albums.
    const details = ids.length
      ? await fetchResults('albums/tracks/', clientId, { id: ids.join('+'), limit: MAX_TRACKS }, fetcher, signal)
      : [];
    const byId = new Map(details.map(album => [number(album?.id), album]));
    albums = ids.map(id => byId.get(id));
  }
  const next = offset + limit;
  return {
    version: 1, tracks: mapJamendoCatalog(albums, clientId, songs),
    next_offset: results.length >= limit && Number.isSafeInteger(next) &&
      (!songs || next <= MAX_SONG_OFFSET) ? next : null,
  };
}

function createJamendoCatalogHandler({ getClientId = jamendoClientId, fetcher = fetch, now = Date.now } = {}) {
  const cache = new Map();
  let currentKey;
  let pending = 0;
  return async (req, res) => {
    const key = getClientId();
    if (!key) return res.set('Cache-Control', 'no-store').status(404).json({ error: 'Jamendo is not configured' });
    const { q = '', view = 'albums', offset = '0' } = req.query || {};
    const start = typeof offset === 'string' && /^\d{1,16}$/.test(offset) ? Number(offset) : NaN;
    if (typeof q !== 'string' || q.length > 100 || /[\u0000-\u001f\u007f]/.test(q) ||
        !['albums', 'songs'].includes(view) || !Number.isSafeInteger(start) ||
        (view === 'songs' && start > MAX_SONG_OFFSET)) {
      return res.set('Cache-Control', 'no-store').status(400).json({ error: 'Invalid catalog query' });
    }
    if (key !== currentKey) { cache.clear(); currentKey = key; }
    const options = { query: q.trim().replace(/\s+/g, ' '), view, offset: start };
    const cacheKey = JSON.stringify(options);
    let entry = cache.get(cacheKey);
    if (!entry || (!entry.pending && entry.expires <= now())) {
      if (pending >= MAX_PENDING) return res.set('Cache-Control', 'no-store').status(503).json({ error: 'Jamendo catalog busy' });
      cache.delete(cacheKey);
      if (cache.size >= MAX_CACHE) {
        for (const [oldKey, oldEntry] of cache) {
          if (!oldEntry.pending) { cache.delete(oldKey); break; }
        }
      }
      const request = { pending: true, expires: 0 };
      pending++;
      request.result = fetchJamendoCatalog(key, options, fetcher).then(
        data => { request.expires = now() + SUCCESS_TTL_MS; return data; },
        () => { request.expires = now() + ERROR_TTL_MS; return null; },
      ).finally(() => { request.pending = false; pending--; });
      entry = request;
      cache.set(cacheKey, entry);
    }
    const data = await entry.result;
    if (!data) return res.set('Cache-Control', 'no-store').status(502).json({ error: 'Jamendo catalog unavailable' });
    return res.set('Cache-Control', 'public, max-age=60').json(data);
  };
}

module.exports = { jamendoClientId, jamendoMusicCatalogUrl, jamendoCatalogPath, createJamendoCatalogHandler };
