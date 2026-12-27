const path = require('node:path');
const { Router } = require('express');
const { authJwt } = require('../middleware/authJwt.cjs');
const { readMovieSettings } = require('../utils/movieSettings.cjs');
const { resolveMovieSource } = require('../utils/movieResolver.cjs');
const { requireDiscoveredSource } = require('../utils/movieSourceSessions.cjs');
const { createPlaybackTickets } = require('../utils/moviePlaybackTickets.cjs');
const { requireCatalogAccess } = require('../utils/animeCatalog.cjs');
const { readMovieSubtitles, subtitleSourceKey } = require('../utils/movieSubtitles.cjs');
const { createAutomaticSubtitles } = require('../utils/automaticMovieSubtitles.cjs');
const { createEmbeddedExtractor, embeddedMediaBudget, embeddedAdaptiveMediaCeiling, MAX_EMBEDDED_VTT_BYTES } = require('../utils/embeddedMovieSubtitles.cjs');
const { episodeReleaseFromSource } = require('../utils/openSubtitlesEpisodeRelease.cjs');
const { createMovieWebVttCache } = require('../utils/movieWebVttCache.cjs');
const cacheDir = process.env.MOVIE_WEBVTT_CACHE_DIR ||
  (process.env.MOVIE_WEBVTT_DIR && path.join(process.env.MOVIE_WEBVTT_DIR, '.automatic-v1'));
const mediaBudget = embeddedMediaBudget(Number(process.env.MOVIE_EMBEDDED_SUBTITLES_MAX_MIB || 1024),
  process.env.MOVIE_EMBEDDED_SOURCE_LIMITS);
const adaptiveMaxBytes = embeddedAdaptiveMediaCeiling(Number(process.env.MOVIE_EMBEDDED_ADAPTIVE_MAX_MIB ?? 2048));
const automaticSubtitles = createAutomaticSubtitles({
  webVttCache: createMovieWebVttCache(cacheDir),
  extractEmbedded: process.env.MOVIE_EMBEDDED_SUBTITLES === '1' ? createEmbeddedExtractor({
    ffmpeg: process.env.MOVIE_EMBEDDED_FFMPEG || undefined,
    ffprobe: process.env.MOVIE_EMBEDDED_FFPROBE || undefined,
    mediaBudget,
    adaptiveMaxBytes,
  }) : undefined,
  apiKey: process.env.OPENSUBTITLES_API_KEY,
  agent: process.env.OPENSUBTITLES_USER_AGENT,
});
const isEnglish = ({ language }) => /^(en|eng)(?:-|$)/i.test(language);
const router = Router();
const active = new Set();
router.post('/movies/resolve', authJwt, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const device = String(req.device.device_id);
  if (active.has(device) || active.size >= 4) return res.status(429).json({ error: 'Playback preparation is busy. Try again shortly.' });
  active.add(device);
  try {
    const settings = await readMovieSettings(req.device.device_id);
    const input = requireDiscoveredSource(req.device.device_id, req.body);
    // The signed source capability, not a client-supplied section, determines access.
    requireCatalogAccess(settings, input.section);
    const result = await resolveMovieSource(settings, input);
    const mediaUrl = result.protectedPlaybackUrl || result.playbackUrl;
    const tracks = await readMovieSubtitles(process.env.MOVIE_WEBVTT_DIR, input, mediaUrl);
    const captions = tracks.length ? { subtitleTracks: tracks } : {};
    if (!tracks.some(isEnglish)) {
      const sidecarSource = process.env.MOVIE_WEBVTT_DIR ? {
        hash: input.hash, type: input.type, season_int: input.season_int, episode_int: input.episode_int,
      } : undefined;
      const ticket = automaticSubtitles.issue(mediaUrl, device, input.section, sidecarSource,
        episodeReleaseFromSource(input, mediaUrl), subtitleSourceKey(input, mediaUrl));
      if (ticket) captions.subtitleLookupTicket = ticket;
    }
    if (result.protectedPlaybackUrl) {
      const base = new URL(process.env.MOVIE_PLAYBACK_BASE_URL || 'https://api.758streamin.com');
      if (base.protocol !== 'https:' || base.username || base.password) throw new Error('Invalid movie playback base URL');
      const ticket = createPlaybackTickets(process.env.JWT_SECRET).issue(result.protectedPlaybackUrl, req.device.device_id, input.section);
      return res.json({ provider: result.provider, playbackUrl: new URL(`/v1/movies/stream/${ticket}`, base).href, ...captions });
    }
    return res.json({ ...result, ...captions });
  } catch (error) {
    return res.status(error.status || 502).json({ error: error.status ? error.message : 'Movie playback temporarily unavailable' });
  } finally { active.delete(device); }
});
router.post('/movies/subtitles', authJwt, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const record = automaticSubtitles.readTicket(req.body?.ticket, req.device.device_id);
  if (!record) return res.status(404).json({ error: 'Subtitle lookup unavailable' });
  try {
    const settings = await readMovieSettings(req.device.device_id);
    requireCatalogAccess(settings, record.section);
    if (record.sidecarSource) {
      const tracks = await readMovieSubtitles(process.env.MOVIE_WEBVTT_DIR, record.sidecarSource, record.url);
      const english = tracks.filter(isEnglish);
      if (english.length) return res.json({ subtitleTracks: english, subtitleLookupStatus: 'sidecar_matched' });
    }
    const lookup = await automaticSubtitles.find(record.url, {
      pollEmbedded: req.body?.pollEmbedded === true, episodeRelease: record.episodeRelease,
      largeEmbeddedVtt: req.body?.largeEmbeddedVtt === true, maxEmbeddedVttBytes: req.body?.maxEmbeddedVttBytes,
      embeddedSourceKey: record.embeddedSourceKey,
    });
    return res.json({ subtitleTracks: lookup.subtitleTracks, subtitleLookupStatus: lookup.status,
      ...(lookup.diskCacheHit ? { subtitleCacheHit: true } : {}),
      ...(process.env.MOVIE_EMBEDDED_SUBTITLES === '1' ? { subtitleEmbeddedOutputLimitBytes: MAX_EMBEDDED_VTT_BYTES,
        subtitleEmbeddedMediaLimitBytes: mediaBudget(record.embeddedSourceKey),
        subtitleEmbeddedAdaptiveMaxBytes: adaptiveMaxBytes } : {}),
      ...(lookup.embeddedStatus ? { subtitleEmbeddedStatus: lookup.embeddedStatus } : {}),
      ...(lookup.embeddedLimit ? { subtitleEmbeddedLimit: lookup.embeddedLimit } : {}),
      ...(lookup.embeddedPhase ? { subtitleEmbeddedPhase: lookup.embeddedPhase } : {}),
      ...(lookup.embeddedEffectiveMediaLimitBytes
        ? { subtitleEmbeddedEffectiveMediaLimitBytes: lookup.embeddedEffectiveMediaLimitBytes } : {}),
      ...(lookup.releaseStatus ? { subtitleReleaseStatus: lookup.releaseStatus } : {}),
      ...(lookup.releaseFailure ? { subtitleReleaseFailure: lookup.releaseFailure } : {}),
      ...(lookup.fingerprintRange ? { subtitleFingerprintRange: lookup.fingerprintRange } : {}) });
  } catch (error) {
    return res.status(error.status || 502).json({ error: 'Subtitle lookup unavailable' });
  }
});
module.exports = router;
