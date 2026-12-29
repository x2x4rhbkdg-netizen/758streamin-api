/** =========================================
 *  ROUTES: Playback tokens (JWT required) (CommonJS)
 *  ========================================= */
const { Router } = require("express");
const { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } = require("crypto");
const jwt = require("jsonwebtoken");
const { authJwt } = require("../middleware/authJwt.cjs");
const { env } = require("../config/env.cjs");
const { resolveDeviceUpstreamRow } = require("../utils/upstreamAuth.cjs");
const {
  buildUrl,
  buildUrlCandidates,
  buildXuiPlayerApiUrls,
  fetchJsonWithFallback,
} = require("../utils/xui.cjs");
const { pool } = require("../db/pool.cjs");
const { sendInternalError: originalSendInternalError } = require("../utils/errorResponse.cjs");
const { playbackLogging } = require('../utils/playbackLogging.cjs');
const sendInternalError = (req, res, scope, err) => originalSendInternalError(req, res, scope, err,
  { logRecord: { ...playbackLogging.context(), message: 'playback internal failure' } });
const { createHlsUpstreamDiagnostics } = require('../utils/hlsUpstreamDiagnostics.cjs');
const hlsUpstreamDiagnostics = createHlsUpstreamDiagnostics();
const { createPlaybackAssetReader, legacyAssetOrigins } = require('../utils/playbackAssetHttp.cjs');
const readPlaybackAsset = createPlaybackAssetReader();

const router = Router();
router.use(playbackLogging.middleware);

const PLAYBACK_AUD = "playback";
const PLAYBACK_ISS = "streamin-api";

const playbackTokenCache = new Map();
const PLAYBACK_TOKEN_CACHE_MAX = 2000;
const TOKEN_REUSE_SAFETY_SEC = Math.max(
  5,
  Math.min(600, Number(env.PLAYBACK_TOKEN_REUSE_SAFETY_SEC || 30) || 30)
);
const embeddedHlsVariantCache = new Map();
const EMBEDDED_HLS_VARIANT_CACHE_MAX = 500;
const EMBEDDED_HLS_VARIANT_CACHE_TTL_MS = Math.max(
  5000,
  Math.min(10 * 60 * 1000, Number(process.env.SAMSUNG_EMBEDDED_HLS_VARIANT_CACHE_TTL_MS || 60 * 1000) || 60 * 1000)
);
const liveStreamsCache = new Map();
const LIVE_STREAMS_CACHE_MAX = 100;
const LIVE_STREAMS_CACHE_TTL_MS = Math.max(
  5000,
  Math.min(60 * 1000, Number(process.env.LIVE_STREAMS_CACHE_TTL_MS || 15 * 1000) || 15 * 1000)
);
const playbackAssetCacheById = new Map();
const playbackAssetCacheByRequestKey = new Map();
const PLAYBACK_ASSET_CACHE_MAX = Math.max(
  1000,
  Math.min(50000, Number(process.env.PLAYBACK_ASSET_CACHE_MAX || 15000) || 15000)
);
const playbackAssetCryptoKey = createHash("sha256")
  .update(`${String(env.JWT_SECRET || "")}::streamin-playback-asset`)
  .digest();
const EMBEDDED_HLS_MAX_DEPTH = 3;
const SAMSUNG_HLS_MAX_BITRATE = Math.max(
  250000,
  Math.min(10 * 1000 * 1000, Number(process.env.SAMSUNG_HLS_MAX_BITRATE || 2000000) || 2000000)
);
const SAMSUNG_HLS_MAX_WIDTH = Math.max(
  320,
  Math.min(3840, Number(process.env.SAMSUNG_HLS_MAX_WIDTH || 1280) || 1280)
);
const SAMSUNG_HLS_MAX_HEIGHT = Math.max(
  180,
  Math.min(2160, Number(process.env.SAMSUNG_HLS_MAX_HEIGHT || 720) || 720)
);

function parseTtl(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(60, Math.min(24 * 3600, n));
}

function isTruthyFlag(value) {
  if (value === true || value === 1) return true;
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function tokenCacheKey({ deviceId, type, streamId, episodeId }) {
  return [
    String(deviceId || ""),
    String(type || ""),
    String(streamId || ""),
    String(episodeId || ""),
  ].join("|");
}

function prunePlaybackTokenCache(nowMs = Date.now()) {
  if (!playbackTokenCache.size) return;

  for (const [key, value] of playbackTokenCache.entries()) {
    if (!value || Number(value.expiresAtMs || 0) <= nowMs) {
      playbackTokenCache.delete(key);
    }
  }

  if (playbackTokenCache.size <= PLAYBACK_TOKEN_CACHE_MAX) return;

  const entries = Array.from(playbackTokenCache.entries()).sort(
    (a, b) => Number(a[1]?.touchedAt || 0) - Number(b[1]?.touchedAt || 0)
  );
  const removeCount = playbackTokenCache.size - PLAYBACK_TOKEN_CACHE_MAX;
  for (let i = 0; i < removeCount; i += 1) {
    const key = entries[i]?.[0];
    if (key) playbackTokenCache.delete(key);
  }
}

function getCachedPlaybackToken(key, minRemainingSec = TOKEN_REUSE_SAFETY_SEC) {
  const entry = playbackTokenCache.get(key);
  if (!entry) return null;

  const nowMs = Date.now();
  if (Number(entry.expiresAtMs || 0) <= nowMs + Math.max(1, Number(minRemainingSec || 0)) * 1000) {
    playbackTokenCache.delete(key);
    return null;
  }

  entry.touchedAt = nowMs;
  return entry;
}

function setCachedPlaybackToken(key, token, expiresAtMs) {
  playbackTokenCache.set(key, {
    token,
    expiresAtMs,
    touchedAt: Date.now(),
  });
  prunePlaybackTokenCache();
}

function upstreamLiveStreamsCacheKey(upstream) {
  return [
    String(upstream?.upstream_base_url || "").trim(),
    String(upstream?.username || "").trim(),
    String(upstream?.password || "").trim(),
  ].join("|");
}

function pruneLiveStreamsCache(nowMs = Date.now()) {
  if (!liveStreamsCache.size) return;

  for (const [key, value] of liveStreamsCache.entries()) {
    if (!value || Number(value.expiresAtMs || 0) <= nowMs) {
      liveStreamsCache.delete(key);
    }
  }

  if (liveStreamsCache.size <= LIVE_STREAMS_CACHE_MAX) return;

  const entries = Array.from(liveStreamsCache.entries()).sort(
    (a, b) => Number(a[1]?.touchedAt || 0) - Number(b[1]?.touchedAt || 0)
  );
  const removeCount = liveStreamsCache.size - LIVE_STREAMS_CACHE_MAX;
  for (let i = 0; i < removeCount; i += 1) {
    const key = entries[i]?.[0];
    if (key) liveStreamsCache.delete(key);
  }
}

function getCachedLiveStreams(upstream) {
  const key = upstreamLiveStreamsCacheKey(upstream);
  if (!key) return null;

  const entry = liveStreamsCache.get(key);
  if (!entry) return null;

  const nowMs = Date.now();
  if (Number(entry.expiresAtMs || 0) <= nowMs) {
    liveStreamsCache.delete(key);
    return null;
  }

  entry.touchedAt = nowMs;
  return Array.isArray(entry.items) ? entry.items : null;
}

function setCachedLiveStreams(upstream, items) {
  const key = upstreamLiveStreamsCacheKey(upstream);
  if (!key) return;

  liveStreamsCache.set(key, {
    items: Array.isArray(items) ? items : [],
    expiresAtMs: Date.now() + LIVE_STREAMS_CACHE_TTL_MS,
    touchedAt: Date.now(),
  });
  pruneLiveStreamsCache();
}

function playbackAssetRequestKey(playbackToken, targetUrl, cacheScope = "") {
  return [
    String(playbackToken || "").trim(),
    String(targetUrl || "").trim(),
    String(cacheScope || "").trim(),
  ].join("|");
}

function prunePlaybackAssetCache(nowMs = Date.now()) {
  if (!playbackAssetCacheById.size) return;

  for (const [assetId, entry] of playbackAssetCacheById.entries()) {
    if (!entry || Number(entry.expiresAtMs || 0) <= nowMs) {
      playbackAssetCacheById.delete(assetId);
      if (entry?.requestKey) {
        playbackAssetCacheByRequestKey.delete(entry.requestKey);
      }
    }
  }

  if (playbackAssetCacheById.size <= PLAYBACK_ASSET_CACHE_MAX) return;

  const entries = Array.from(playbackAssetCacheById.entries()).sort(
    (a, b) => Number(a[1]?.touchedAt || 0) - Number(b[1]?.touchedAt || 0)
  );
  const removeCount = playbackAssetCacheById.size - PLAYBACK_ASSET_CACHE_MAX;
  for (let i = 0; i < removeCount; i += 1) {
    const assetId = entries[i]?.[0];
    const entry = entries[i]?.[1];
    if (assetId) playbackAssetCacheById.delete(assetId);
    if (entry?.requestKey) {
      playbackAssetCacheByRequestKey.delete(entry.requestKey);
    }
  }
}

function getCachedPlaybackAsset(assetId) {
  const key = String(assetId || "").trim();
  if (!key) return null;

  const entry = playbackAssetCacheById.get(key);
  if (!entry) return null;
  if (Number(entry.expiresAtMs || 0) <= Date.now()) {
    playbackAssetCacheById.delete(key);
    if (entry.requestKey) {
      playbackAssetCacheByRequestKey.delete(entry.requestKey);
    }
    return null;
  }

  entry.touchedAt = Date.now();
  return entry;
}

function getOrCreatePlaybackAssetId({ playbackToken, targetUrl, expiresAtMs, cacheScope = "" }) {
  const requestKey = playbackAssetRequestKey(playbackToken, targetUrl, cacheScope);
  if (!requestKey || requestKey === "|") return "";

  const cachedAssetId = playbackAssetCacheByRequestKey.get(requestKey);
  if (cachedAssetId) {
    const cachedEntry = getCachedPlaybackAsset(cachedAssetId);
    if (cachedEntry) return String(cachedEntry.assetId || "");
    playbackAssetCacheByRequestKey.delete(requestKey);
  }

  const normalizedExpiresAtMs = Number(expiresAtMs);
  if (
    !Number.isSafeInteger(normalizedExpiresAtMs) ||
    normalizedExpiresAtMs <= Date.now()
  ) {
    return "";
  }
  const assetId = encodePlaybackAssetToken({
    h: hashPlaybackToken(playbackToken),
    u: String(targetUrl || "").trim(),
    e: normalizedExpiresAtMs,
  });
  const entry = {
    assetId,
    playbackToken: String(playbackToken || "").trim(),
    requestKey,
    targetUrl: String(targetUrl || "").trim(),
    expiresAtMs: normalizedExpiresAtMs,
    touchedAt: Date.now(),
  };

  playbackAssetCacheById.set(assetId, entry);
  playbackAssetCacheByRequestKey.set(requestKey, assetId);
  prunePlaybackAssetCache();
  return assetId;
}

function encodeBase64Url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodeBase64Url(value) {
  const raw = String(value || "").trim();
  if (!raw) return Buffer.alloc(0);
  const normalized = raw
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(raw.length / 4) * 4, "=");
  return Buffer.from(normalized, "base64");
}

function hashPlaybackToken(playbackToken) {
  return encodeBase64Url(
    createHash("sha256")
      .update(String(playbackToken || "").trim())
      .digest()
      .subarray(0, 16)
  );
}

function encodePlaybackAssetToken(payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", playbackAssetCryptoKey, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv, authTag, ciphertext].map(encodeBase64Url).join(".");
}

function decodePlaybackAssetToken(value) {
  try {
    const raw = String(value || "").trim();
    const parts = raw.split(".");
    if (raw.length > 32768 || parts.length !== 3 ||
        parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) {
      throw new Error("invalid asset encoding");
    }

    const [iv, authTag, ciphertext] = parts.map(decodeBase64Url);
    if (iv.length !== 12 || authTag.length !== 16 || !ciphertext.length ||
        [iv, authTag, ciphertext].some((part, index) => encodeBase64Url(part) !== parts[index])) {
      throw new Error("invalid asset encoding");
    }

    const decipher = createDecipheriv("aes-256-gcm", playbackAssetCryptoKey, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const payload = JSON.parse(plaintext);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("invalid asset payload");
    }
    return payload;
  } catch {
    const err = new Error("invalid playback asset token");
    err.status = 400;
    throw err;
  }
}

function summarizeUrlForLog(value) {
  return playbackLogging.source(value).source_ref || '';
}

function classifyPlaybackAssetKind(value) {
  const raw = String(value || "").toLowerCase();
  if (!raw) return "unknown";
  if (raw.includes(".m3u8")) return "manifest";
  if (raw.includes(".key")) return "key";
  if (raw.includes(".ts")) return "segment_ts";
  if (raw.includes(".m4s")) return "segment_m4s";
  if (raw.includes(".aac")) return "audio";
  return "asset";
}

function logPlaybackDebug(event, details = {}) {
  playbackLogging.debug(event, details);
}

function pruneEmbeddedHlsVariantCache(nowMs = Date.now()) {
  if (!embeddedHlsVariantCache.size) return;

  for (const [key, value] of embeddedHlsVariantCache.entries()) {
    if (!value || Number(value.expiresAtMs || 0) <= nowMs) {
      embeddedHlsVariantCache.delete(key);
    }
  }

  if (embeddedHlsVariantCache.size <= EMBEDDED_HLS_VARIANT_CACHE_MAX) return;

  const entries = Array.from(embeddedHlsVariantCache.entries()).sort(
    (a, b) => Number(a[1]?.touchedAt || 0) - Number(b[1]?.touchedAt || 0)
  );
  const removeCount = embeddedHlsVariantCache.size - EMBEDDED_HLS_VARIANT_CACHE_MAX;
  for (let i = 0; i < removeCount; i += 1) {
    const key = entries[i]?.[0];
    if (key) embeddedHlsVariantCache.delete(key);
  }
}

function getCachedEmbeddedHlsVariant(url) {
  const key = String(url || "").trim();
  if (!key) return "";

  const entry = embeddedHlsVariantCache.get(key);
  if (!entry) return "";

  if (Number(entry.expiresAtMs || 0) <= Date.now()) {
    embeddedHlsVariantCache.delete(key);
    return "";
  }

  entry.touchedAt = Date.now();
  return String(entry.url || "");
}

function setCachedEmbeddedHlsVariant(url, selectedUrl) {
  const key = String(url || "").trim();
  const value = String(selectedUrl || "").trim();
  if (!key || !value) return;

  embeddedHlsVariantCache.set(key, {
    url: value,
    expiresAtMs: Date.now() + EMBEDDED_HLS_VARIANT_CACHE_TTL_MS,
    touchedAt: Date.now(),
  });
  pruneEmbeddedHlsVariantCache();
}

function deleteCachedEmbeddedHlsVariant(url) {
  const key = String(url || "").trim();
  if (!key) return;
  embeddedHlsVariantCache.delete(key);
}

function normalizeBaseUrl(v) {
  let s = String(v || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  return s.replace(/\/+$/, "");
}

function getPlaybackBaseUrl(req) {
  const forwardedProto = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  const forwardedHost = String(req?.headers?.["x-forwarded-host"] || "")
    .split(",")[0]
    .trim();
  const host = String(req?.headers?.host || "").trim() || forwardedHost;
  const proto = forwardedProto === "https" || req?.protocol === "https" ? "https" : "http";
  const base = normalizeBaseUrl(env.PLAYBACK_BASE_URL || (host ? `${proto}://${host}` : ""));
  if (!base) return "";
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("invalid playback base URL");
  }
  const local = url.hostname === "localhost" || url.hostname.endsWith(".localhost") ||
    url.hostname === "[::1]" || /^127\./.test(url.hostname);
  // A reverse proxy may use HTTP internally when the device connected over TLS.
  // Never emit public HTTP API links; keep loopback HTTP for local development.
  if (!local) url.protocol = "https:";
  return normalizeBaseUrl(url.href);
}

function normalizeLiveOutput(v) {
  const out = String(v || "m3u8").trim().toLowerCase();
  return out === "ts" ? "ts" : "m3u8";
}

function normalizeSourceMode(v) {
  const mode = String(v || "auto").trim().toLowerCase();
  return ["path", "auto", "stream_source"].includes(mode) ? mode : "auto";
}

function normalizePlatform(v) {
  return String(v || "").trim().toLowerCase();
}

function needsStableEmbeddedHlsVariant(platform) {
  const value = normalizePlatform(platform);
  return (
    value === "samsung" ||
    value === "samsung_tizen_web" ||
    value === "android_tv"
  );
}

function needsEmbeddedHlsManifest(platform) {
  const value = normalizePlatform(platform);
  return [
    "samsung",
    "samsung_tizen_web",
    "android_tv",
  ].includes(value);
}

function parseFirstHttpUrl(value) {
  if (!value) return null;

  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = parseFirstHttpUrl(entry);
      if (found) return found;
    }
    return null;
  }

  if (typeof value !== "string") {
    return null;
  }

  const raw = value.trim();
  if (!raw) return null;

  if ((raw.startsWith("[") && raw.endsWith("]")) || (raw.startsWith("{") && raw.endsWith("}"))) {
    try {
      const parsed = JSON.parse(raw);
      return parseFirstHttpUrl(parsed);
    } catch {
      // keep checking raw string below
    }
  }

  if (/^https?:\/\//i.test(raw)) return raw;
  return null;
}

function isLikelyHlsUrl(value) {
  const raw = String(value || "").toLowerCase();
  if (!raw) return false;
  if (raw.includes(".m3u8")) return true;
  return /[?&](output|type|format)=(m3u8|hls)\b/.test(raw);
}

function isLikelyMpegTsUrl(value) {
  const raw = String(value || "").toLowerCase();
  if (!raw) return false;
  if (raw.includes(".ts")) return true;
  return /[?&](output|type|format)=ts\b/.test(raw);
}

function isLikelyDashUrl(value) {
  const raw = String(value || "").toLowerCase();
  if (!raw) return false;
  if (raw.includes(".mpd")) return true;
  return /[?&](type|format)=dash\b/.test(raw);
}

function isWebPlayableLiveSource(url, format) {
  if (!/^https?:\/\//i.test(String(url || ""))) return false;
  const fmt = String(format || "hls").trim().toLowerCase();
  if (fmt === "dash") return isLikelyDashUrl(url);
  // HLS players on TVs usually accept .m3u8 and some also accept MPEG-TS .ts.
  return isLikelyHlsUrl(url) || isLikelyMpegTsUrl(url);
}

async function fetchXuiJson(upstream, action, params = {}) {
  const urls = buildXuiPlayerApiUrls({
    upstream_base_url: upstream.upstream_base_url,
    username: upstream.username,
    password: upstream.password,
  }, { allowHttpFallback: env.XUI_HTTP_FALLBACK });

  const actionParams = {};
  if (action) actionParams.action = action;
  Object.entries(params).forEach(([k, val]) => {
    if (val === undefined || val === null || val === "") return;
    actionParams[k] = val;
  });

  const requestUrls = (urls || []).map((u) => {
    const url = new URL(u);
    Object.entries(actionParams).forEach(([k, val]) => {
      url.searchParams.set(k, String(val));
    });
    return url.toString();
  });

  playbackLogging.stage('source_lookup');
  playbackLogging.target(requestUrls[0]);
  return hlsRead(async timeoutMs => {
    const startedAt = hlsUpstreamDiagnostics.now();
    try {
      return await fetchJsonWithFallback(
        requestUrls,
        { method: "GET", headers: { "User-Agent": "streamin-api/1.0" } },
        { timeoutMs }
      );
    } catch (err) {
      hlsUpstreamDiagnostics.failure(err, { startedAt, targetUrl: err?.url || requestUrls[0], timeoutMs });
      throw err;
    }
  }, env.XUI_REQUEST_TIMEOUT_MS, null, requestUrls.length === 1);
}

async function resolveLiveDirectSource(upstream, streamId, options = {}) {
  if (!streamId) return null;
  const bypassCache = Boolean(options?.bypassCache);
  let list = bypassCache ? null : getCachedLiveStreams(upstream);
  if (!list) {
    const streams = await fetchXuiJson(upstream, "get_live_streams");
    list = Array.isArray(streams) ? streams : [];
    setCachedLiveStreams(upstream, list);
  }
  const wanted = String(streamId);
  const match = list.find((item) => String(item?.stream_id || "") === wanted);
  if (!match) return null;

  const candidates = [
    match?.stream_source,
    match?.direct_source,
    match?.source,
    match?.stream_url,
    match?.url,
  ];

  for (const candidate of candidates) {
    const direct = parseFirstHttpUrl(candidate);
    if (direct) return direct;
  }

  return null;
}

function buildStreamUrl({
  upstream,
  type,
  streamId,
  episodeId,
  format,
  liveHlsOutput,
  allowHttpFallback = true,
}) {
  const fmt = String(format || "hls").toLowerCase();
  const ext = fmt === "dash"
    ? "mpd"
    : (type === "live" ? normalizeLiveOutput(liveHlsOutput) : "m3u8");
  const user = encodeURIComponent(upstream.username);
  const pass = encodeURIComponent(upstream.password);

  let path = "";
  if (type === "live") path = `/live/${user}/${pass}/${streamId}.${ext}`;
  if (type === "vod") path = `/movie/${user}/${pass}/${streamId}.${ext}`;
  if (type === "series") path = `/series/${user}/${pass}/${episodeId}.${ext}`;

  if (!path) throw new Error("invalid stream type");
  return buildUrl(upstream.upstream_base_url, path, {}, { allowHttpFallback });
}

function buildStreamUrls({
  upstream,
  type,
  streamId,
  episodeId,
  format,
  liveHlsOutput,
  allowHttpFallback = true,
}) {
  const fmt = String(format || "hls").toLowerCase();
  const ext = fmt === "dash"
    ? "mpd"
    : (type === "live" ? normalizeLiveOutput(liveHlsOutput) : "m3u8");
  const user = encodeURIComponent(upstream.username);
  const pass = encodeURIComponent(upstream.password);

  let path = "";
  if (type === "live") path = `/live/${user}/${pass}/${streamId}.${ext}`;
  if (type === "vod") path = `/movie/${user}/${pass}/${streamId}.${ext}`;
  if (type === "series") path = `/series/${user}/${pass}/${episodeId}.${ext}`;

  if (!path) throw new Error("invalid stream type");
  return buildUrlCandidates(upstream.upstream_base_url, path, {}, { allowHttpFallback });
}

function buildPlaybackLink(baseUrl, token, format) {
  const base = normalizeBaseUrl(baseUrl);
  const prefix = base ? `${base}/v1/playback/stream` : "/v1/playback/stream";
  return `${prefix}?token=${encodeURIComponent(token)}&format=${encodeURIComponent(format)}`;
}

function buildPlaybackHlsLink(baseUrl, token) {
  const base = normalizeBaseUrl(baseUrl);
  const prefix = base ? `${base}/v1/playback/hls` : "/v1/playback/hls";
  return `${prefix}?token=${encodeURIComponent(token)}`;
}

function buildPlaybackHlsAssetLink(baseUrl, token, assetId, extraQuery = null) {
  const base = normalizeBaseUrl(baseUrl);
  const prefix = base ? `${base}/v1/playback/hls-asset` : "/v1/playback/hls-asset";
  const params = new URLSearchParams();
  params.set("token", String(token || ""));
  params.set("asset", String(assetId || ""));
  if (extraQuery && typeof extraQuery === "object") {
    for (const [key, value] of Object.entries(extraQuery)) {
      const normalized = String(value ?? "").trim();
      if (!key || !normalized) continue;
      params.set(String(key), normalized);
    }
  }
  return `${prefix}?${params.toString()}`;
}

function buildEmbeddedHlsLink(baseUrl, token) {
  const base = normalizeBaseUrl(baseUrl);
  const prefix = base ? `${base}/v1/playback/embedded-hls` : "/v1/playback/embedded-hls";
  return `${prefix}?token=${encodeURIComponent(token)}`;
}

function buildPlaybackResponseUrls(baseUrl, token, type, platform) {
  const playbackUrl = buildPlaybackLink(baseUrl, token, "hls");
  const hlsUrl = type === "live"
    ? (needsEmbeddedHlsManifest(platform) ? buildEmbeddedHlsLink(baseUrl, token) : buildPlaybackHlsLink(baseUrl, token))
    : playbackUrl;

  return {
    hls: hlsUrl,
    m3u8: hlsUrl,
    playback: playbackUrl,
    stream: playbackUrl,
    proxy: hlsUrl,
    dash: buildPlaybackLink(baseUrl, token, "dash"),
  };
}

function absolutizeManifestUri(value, baseUrl) {
  const raw = String(value || "").trim();
  if (!raw) return raw;
  if (/^(data:|https?:\/\/)/i.test(raw)) return raw;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return raw;
  }
}

function rewriteManifestLine(line, baseUrl, mapUri) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return line;

  const applyUri = (uri) => {
    const absolute = absolutizeManifestUri(uri, baseUrl);
    return typeof mapUri === "function" ? mapUri(absolute) : absolute;
  };

  if (trimmed.startsWith("#")) {
    return line.replace(/URI="([^"]+)"/g, (_match, uri) => `URI="${applyUri(uri)}"`);
  }

  return applyUri(trimmed);
}

function rewriteM3uManifest(text, baseUrl, mapUri) {
  const raw = String(text || "");
  if (!raw.trim()) return raw;
  return raw
    .split(/\r?\n/)
    .map((line) => rewriteManifestLine(line, baseUrl, mapUri))
    .join("\n");
}

function isHttpUrl(value) {
  return /^https?:\/\//i.test(String(value || "").trim());
}

function isM3uManifest(urlValue, contentType) {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("application/vnd.apple.mpegurl")) return true;
  if (type.includes("application/x-mpegurl")) return true;
  if (type.includes("audio/mpegurl")) return true;
  const url = String(urlValue || "").toLowerCase();
  return url.includes(".m3u8") || /[?&](format|output|type)=(m3u8|hls)\b/.test(url);
}

function inferContentType(urlValue, fallback = "application/octet-stream") {
  const url = String(urlValue || "").toLowerCase();
  if (url.includes(".m3u8")) return "application/vnd.apple.mpegurl; charset=utf-8";
  if (url.includes(".ts")) return "video/mp2t";
  if (url.includes(".m4s")) return "video/iso.segment";
  if (url.includes(".mp4")) return "video/mp4";
  if (url.includes(".aac")) return "audio/aac";
  if (url.includes(".key")) return "application/octet-stream";
  return fallback;
}

function isMasterM3uManifest(text) {
  return /#EXT-X-STREAM-INF:/i.test(String(text || ""));
}

function parseHlsAttributeList(line) {
  const raw = String(line || "");
  const out = {};
  const body = raw.includes(":") ? raw.slice(raw.indexOf(":") + 1) : raw;
  const pattern = /([A-Z0-9-]+)=("(?:[^"\\]|\\.)*"|[^,]*)/gi;
  let match = pattern.exec(body);
  while (match) {
    const key = String(match[1] || "").trim().toUpperCase();
    let value = String(match[2] || "").trim();
    if (value.startsWith("\"") && value.endsWith("\"")) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
    match = pattern.exec(body);
  }
  return out;
}

function parseResolution(value) {
  const match = String(value || "").trim().match(/^(\d+)\s*x\s*(\d+)$/i);
  if (!match) return { width: 0, height: 0 };
  return {
    width: Number(match[1] || 0) || 0,
    height: Number(match[2] || 0) || 0,
  };
}

function getVariantBandwidth(variant) {
  return Number(variant?.averageBandwidth || variant?.bandwidth || 0) || 0;
}

function parseMasterManifestVariants(text, baseUrl) {
  const lines = String(text || "").split(/\r?\n/);
  const variants = [];
  let pendingAttributes = null;

  for (const line of lines) {
    const trimmed = String(line || "").trim();
    if (!trimmed) continue;

    if (/^#EXT-X-STREAM-INF:/i.test(trimmed)) {
      pendingAttributes = parseHlsAttributeList(trimmed);
      continue;
    }

    if (trimmed.startsWith("#")) continue;
    if (!pendingAttributes) continue;

    const absoluteUrl = absolutizeManifestUri(trimmed, baseUrl);
    const resolution = parseResolution(pendingAttributes.RESOLUTION);
    variants.push({
      url: absoluteUrl,
      bandwidth: Number(pendingAttributes.BANDWIDTH || 0) || 0,
      averageBandwidth: Number(pendingAttributes["AVERAGE-BANDWIDTH"] || 0) || 0,
      width: resolution.width,
      height: resolution.height,
      codecs: String(pendingAttributes.CODECS || ""),
      name: String(pendingAttributes.NAME || ""),
    });
    pendingAttributes = null;
  }

  return variants.filter((variant) => isHttpUrl(variant.url));
}

function getEmbeddedHlsVariantCaps(platform) {
  return {
    maxBitrate: SAMSUNG_HLS_MAX_BITRATE,
    maxWidth: SAMSUNG_HLS_MAX_WIDTH,
    maxHeight: SAMSUNG_HLS_MAX_HEIGHT,
  };
}

function pickStableEmbeddedVariant(variants, caps) {
  const list = Array.isArray(variants) ? variants.filter(Boolean) : [];
  if (!list.length) return null;
  const maxBitrate = Number(caps?.maxBitrate || 0) || 0;
  const maxWidth = Number(caps?.maxWidth || 0) || 0;
  const maxHeight = Number(caps?.maxHeight || 0) || 0;

  const videoVariants = list.filter((variant) => Number(variant.width || 0) > 0 || Number(variant.height || 0) > 0);
  const pool = videoVariants.length ? videoVariants : list;
  const withinCaps = pool.filter((variant) => {
    const bandwidth = getVariantBandwidth(variant);
    const width = Number(variant.width || 0);
    const height = Number(variant.height || 0);
    return (
      (!bandwidth || !maxBitrate || bandwidth <= maxBitrate) &&
      (!width || !maxWidth || width <= maxWidth) &&
      (!height || !maxHeight || height <= maxHeight)
    );
  });

  const candidates = withinCaps.length ? withinCaps : pool;
  const sorted = [...candidates].sort((left, right) => {
    const leftBandwidth = getVariantBandwidth(left);
    const rightBandwidth = getVariantBandwidth(right);
    const leftArea = Number(left.width || 0) * Number(left.height || 0);
    const rightArea = Number(right.width || 0) * Number(right.height || 0);

    if (withinCaps.length) {
      if (rightBandwidth !== leftBandwidth) return rightBandwidth - leftBandwidth;
      if (rightArea !== leftArea) return rightArea - leftArea;
      return String(right.url || "").localeCompare(String(left.url || ""));
    }

    const normalizedLeftBandwidth = leftBandwidth > 0 ? leftBandwidth : Number.MAX_SAFE_INTEGER;
    const normalizedRightBandwidth = rightBandwidth > 0 ? rightBandwidth : Number.MAX_SAFE_INTEGER;
    if (normalizedLeftBandwidth !== normalizedRightBandwidth) {
      return normalizedLeftBandwidth - normalizedRightBandwidth;
    }
    const normalizedLeftArea = leftArea > 0 ? leftArea : Number.MAX_SAFE_INTEGER;
    const normalizedRightArea = rightArea > 0 ? rightArea : Number.MAX_SAFE_INTEGER;
    if (normalizedLeftArea !== normalizedRightArea) {
      return normalizedLeftArea - normalizedRightArea;
    }
    return String(left.url || "").localeCompare(String(right.url || ""));
  });

  return sorted[0] || null;
}

async function fetchTextWithResolvedUrl(urls, init = {}, options = {}) {
  const single = !Array.isArray(urls) || urls.length === 1;
  return hlsRead(timeoutMs => readManifest(urls, init, { ...options, timeoutMs }), options.timeoutMs, null, single);
}

async function readManifest(urls, init, options) {
  playbackLogging.stage(options.stage || 'manifest');
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [urls].filter(Boolean);
  if (!list.length) throw new Error("No upstream URL candidates");

  const timeoutMs = Number(options.timeoutMs || 0);
  let lastErr = null;

  for (let i = 0; i < list.length; i += 1) {
    const targetUrl = list[i];
    playbackLogging.target(targetUrl);
    const startedAt = hlsUpstreamDiagnostics.now();
    let timedOut = false;
    const controller = timeoutMs > 0 ? new AbortController() : null;
    const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;

    try {
      const response = await fetch(targetUrl, {
        ...init,
        redirect: "follow",
        signal: controller?.signal || init.signal,
      });
      playbackLogging.target(response.url || targetUrl);
      const text = await response.text();

      if (!response.ok) {
        const err = new Error("upstream failed");
        err.status = response.status;
        err.url = response.url || targetUrl;
        err.body = text.slice(0, 200);
        throw err;
      }

      return {
        text,
        url: String(response.url || targetUrl),
        contentType: String(response.headers.get("content-type") || ""),
      };
    } catch (err) {
      lastErr = err;
      hlsUpstreamDiagnostics.failure(err, { startedAt, timedOut, candidate: i + 1, totalCandidates: list.length, timeoutMs, targetUrl: err?.url || targetUrl });
      const status = Number(err?.status || 0);
      if (i < list.length - 1 && (!status || status >= 500)) continue;
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw lastErr || new Error("upstream failed");
}

// Only retry idempotent upstream reads, never authentication or a partial delivery.
async function hlsRead(load, timeoutMs, output, retry = true) {
  const deadline = Date.now() + (Number(timeoutMs) || 12000);
  for (let attempt = 0; ; attempt++) {
    try {
      return await load(attempt ? Math.max(1, deadline - Date.now()) : timeoutMs);
    } catch (err) {
      const code = err?.cause?.code || err?.code;
      const timeout = err?.name === "TimeoutError" || err?.name === "AbortError" ||
        ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code);
      const network = !err.status && (timeout || ["ECONNRESET", "ECONNREFUSED", "EAI_AGAIN",
        "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "UND_ERR_SOCKET", "ERR_STREAM_PREMATURE_CLOSE"].includes(code));
      const temporary = network || (err.message === "upstream failed" && [500,502,503,504].includes(err.status)) ||
        err.message === "incomplete playback asset response";
      if (retry && !attempt && temporary && !output?.headersSent && !output?.destroyed && deadline - Date.now() > 1000) {
        await new Promise(resolve => setTimeout(resolve, 250 + Math.floor(Math.random() * 250)));
        if (!output?.destroyed) continue;
      }
      if (network) throw Object.assign(new Error(timeout ? "upstream timed out" : "upstream connection failed"),
        { name: err.name, status: timeout ? 504 : 502 });
      throw err;
    }
  }
}

async function fetchBinaryWithResolvedUrl(url, init = {}, options = {}) {
  playbackLogging.stage(classifyPlaybackAssetKind(url));
  playbackLogging.target(url);
  const output = options.output;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  output?.once("close", cancel);
  try {
    return await hlsRead(async timeoutMs => {
      const startedAt = hlsUpstreamDiagnostics.now();
      let destination = url;
      try {
        return await readPlaybackAsset(url, { ...init, signal: controller.signal }, { ...options, timeoutMs,
          onDestination: value => { destination = value; playbackLogging.target(value); } });
      } catch (err) {
        if (!output?.destroyed) hlsUpstreamDiagnostics.failure(err, { startedAt, targetUrl: destination, timeoutMs });
        throw err;
      }
    }, options.timeoutMs, output);
  } finally {
    output?.removeListener("close", cancel);
  }
}

async function resolveEmbeddedHlsManifest(urls, options = {}) {
  playbackLogging.stage('manifest');
  const requestInit = {
    method: "GET",
    headers: { "User-Agent": "streamin-api/1.0" },
  };
  const requestOptions = {
    timeoutMs: env.XUI_REQUEST_TIMEOUT_MS,
  };
  const preferStableVariant = Boolean(options?.preferStableVariant);
  const caps = getEmbeddedHlsVariantCaps(options?.platform);

  let manifest = await fetchTextWithResolvedUrl(urls, requestInit, requestOptions);
  if (!preferStableVariant) {
    return manifest;
  }

  for (let depth = 0; depth < EMBEDDED_HLS_MAX_DEPTH; depth += 1) {
    const manifestText = String(manifest.text || "");
    if (!manifestText.trim()) {
      const err = new Error("upstream returned empty manifest");
      err.status = 502;
      throw err;
    }

    if (!isMasterM3uManifest(manifestText)) {
      return manifest;
    }

    const parentUrl = String(manifest.url || "");
    let selectedUrl = getCachedEmbeddedHlsVariant(parentUrl);

    if (!selectedUrl) {
      const variants = parseMasterManifestVariants(manifestText, parentUrl);
      const selectedVariant = pickStableEmbeddedVariant(variants, caps);
      selectedUrl = String(selectedVariant?.url || "");
      if (!selectedUrl) {
        return manifest;
      }
      setCachedEmbeddedHlsVariant(parentUrl, selectedUrl);
    }

    try {
      playbackLogging.stage('nested_manifest');
      manifest = await fetchTextWithResolvedUrl([selectedUrl], requestInit, { ...requestOptions, stage: 'nested_manifest' });
    } catch (err) {
      deleteCachedEmbeddedHlsVariant(parentUrl);
      logPlaybackDebug('variant_failed');
      return {
        text: manifestText,
        url: parentUrl,
        contentType: String(manifest.contentType || ""),
      };
    }
  }

  return manifest;
}

async function resolvePlaybackContext(token) {
  let payload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET, {
      audience: PLAYBACK_AUD,
      issuer: PLAYBACK_ISS,
    });
  } catch (error) {
    if (!['TokenExpiredError', 'JsonWebTokenError', 'NotBeforeError'].includes(error?.name)) throw error;
    const expired = error.name === 'TokenExpiredError';
    const notActive = error.name === 'NotBeforeError';
    const failure = new Error(expired ? 'playback token expired' : notActive ? 'playback token not active' : 'invalid playback token');
    failure.status = 401;
    failure.playbackCode = expired ? 'PLAYBACK_TOKEN_EXPIRED' : notActive ? 'PLAYBACK_TOKEN_NOT_ACTIVE' : 'PLAYBACK_TOKEN_INVALID';
    playbackLogging.authorizationFailure(failure.playbackCode);
    throw failure;
  }

  const [rows] = await pool.execute(
    `SELECT d.status, d.platform, a.expires_at, u.device_id AS upstream_device_id,
            u.upstream_base_url, u.enc_username, u.enc_password
     FROM devices d
     LEFT JOIN device_access a ON a.device_id = d.id
     LEFT JOIN device_upstream u ON u.device_id = d.id
     WHERE d.id=?
     LIMIT 1`,
    [payload.device_id]
  );
  const device = rows[0];
  if (!device) {
    playbackLogging.authorizationFailure('PLAYBACK_DEVICE_NOT_FOUND');
    const err = new Error("device not found");
    err.status = 401;
    throw err;
  }
  if (device.status !== "active") {
    const err = new Error("device not active");
    err.status = 403;
    throw err;
  }
  if (device.expires_at) {
    const exp = new Date(device.expires_at).getTime();
    if (!Number.isNaN(exp) && exp < Date.now()) {
      const err = new Error("device expired");
      err.status = 403;
      throw err;
    }
  }

  playbackLogging.identify(payload, device, token);
  const upstream = resolveDeviceUpstreamRow(device.upstream_device_id == null ? null : device);
  if (!upstream) {
    const err = new Error("no upstream configured for device");
    err.status = 404;
    throw err;
  }

  return { payload, device, upstream };
}

function getPlaybackTokenExpiresAtMs(payload) {
  const expSec = Number(payload?.exp || 0);
  if (Number.isFinite(expSec) && expSec > 0) {
    return expSec * 1000;
  }
  return Date.now() + Math.max(60, Number(env.PLAYBACK_TOKEN_TTL || 3600)) * 1000;
}

async function resolveLivePlaybackCandidates(upstream, payload, format, options = {}) {
  const requireHlsManifest = Boolean(options?.requireHlsManifest);
  const sourceMode = normalizeSourceMode(env.LIVE_SOURCE_MODE);
  const bypassLiveSourceCache = Boolean(payload?.live_session);

  if (payload.type === "live" && sourceMode !== "path") {
    let sawDirect = false;
    let usedDirect = false;

    try {
      const direct = await resolveLiveDirectSource(upstream, payload.stream_id, {
        bypassCache: bypassLiveSourceCache,
      });
      if (direct) {
        sawDirect = true;
        const directUsable = requireHlsManifest ? isLikelyHlsUrl(direct) : isWebPlayableLiveSource(direct, format);
        if (directUsable) {
          usedDirect = true;
          return { urls: [direct], sourceMode, sawDirect, usedDirect };
        }

        logPlaybackDebug('direct_source_skipped');
      }
    } catch (err) {
      logPlaybackDebug('live_lookup_failed');
    }

    if (sourceMode === "stream_source") {
      const reason = sawDirect && !usedDirect
        ? "live stream source unsupported for web playback"
        : "live stream source unavailable";
      const err = new Error(reason);
      err.status = 502;
      throw err;
    }
  }

  return {
    urls: buildStreamUrls({
      upstream,
      type: payload.type,
      streamId: payload.stream_id,
      episodeId: payload.episode_id,
      format,
      liveHlsOutput: requireHlsManifest ? "m3u8" : env.LIVE_HLS_OUTPUT,
      allowHttpFallback: env.XUI_HTTP_FALLBACK,
    }),
    sourceMode,
    sawDirect: false,
    usedDirect: false,
  };
}

async function resolvePlaybackCandidateUrls(upstream, payload, format, options = {}) {
  if (payload.type === "live") {
    return resolveLivePlaybackCandidates(upstream, payload, format, options);
  }

  return {
    urls: buildStreamUrls({
      upstream,
      type: payload.type,
      streamId: payload.stream_id,
      episodeId: payload.episode_id,
      format,
      liveHlsOutput: "m3u8",
      allowHttpFallback: env.XUI_HTTP_FALLBACK,
    }),
    sourceMode: "path",
    sawDirect: false,
    usedDirect: false,
  };
}

function rewritePlaybackManifest(text, baseUrl, playbackToken, expiresAtMs, playbackBaseUrl) {
  const manifestText = String(text || "");
  if (!manifestText.trim()) return manifestText;

  const isMasterManifest = isMasterM3uManifest(manifestText);
  let mediaSequence = 0;
  let segmentIndex = 0;
  let discontinuitySequence = 0;

  const buildPlaybackAssetLink = (absoluteUrl, extras = {}) => {
    const normalizedUrl = absolutizeManifestUri(absoluteUrl, baseUrl);
    const cacheScope = [
      String(extras.kind || "").trim(),
      String(extras.msn || "").trim(),
      String(extras.disc || "").trim(),
    ].join("|");
    const assetId = getOrCreatePlaybackAssetId({
      playbackToken,
      targetUrl: normalizedUrl,
      expiresAtMs,
      cacheScope,
    });
    return buildPlaybackHlsAssetLink(playbackBaseUrl || "", playbackToken, assetId, extras);
  };

  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = String(line || "").trim();
      if (!trimmed) return line;

      if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(trimmed)) {
        mediaSequence = Math.max(0, Number(trimmed.split(":").slice(1).join(":").trim()) || 0);
        segmentIndex = 0;
        return line;
      }

      if (/^#EXT-X-DISCONTINUITY-SEQUENCE:/i.test(trimmed)) {
        discontinuitySequence = Math.max(0, Number(trimmed.split(":").slice(1).join(":").trim()) || 0);
        return line;
      }

      if (/^#EXT-X-DISCONTINUITY\b/i.test(trimmed)) {
        discontinuitySequence += 1;
        return line;
      }

      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri) => {
          const absoluteUrl = absolutizeManifestUri(uri, baseUrl);
          let kind = classifyPlaybackAssetKind(absoluteUrl);
          let msn = "";
          let disc = "";

          if (isMasterManifest) {
            kind = "manifest";
          } else if (/^#EXT-X-KEY:/i.test(trimmed)) {
            kind = "key";
          } else if (/^#EXT-X-MAP:/i.test(trimmed)) {
            kind = kind === "asset" || kind === "unknown" ? "segment_map" : kind;
            msn = String(mediaSequence + segmentIndex);
            disc = String(discontinuitySequence);
          } else if (/^#EXT-X-PART:/i.test(trimmed) || /^#EXT-X-PRELOAD-HINT:/i.test(trimmed)) {
            kind = kind === "asset" || kind === "unknown" ? "segment_part" : kind;
            msn = String(mediaSequence + segmentIndex);
            disc = String(discontinuitySequence);
          } else if (kind === "asset" || kind === "unknown") {
            kind = "asset";
          }

          return `URI="${buildPlaybackAssetLink(absoluteUrl, { kind, msn, disc })}"`;
        });
      }

      const absoluteUrl = absolutizeManifestUri(trimmed, baseUrl);
      let kind = isMasterManifest ? "manifest" : classifyPlaybackAssetKind(absoluteUrl);
      if (!isMasterManifest && (kind === "asset" || kind === "unknown" || kind === "manifest")) {
        kind = "segment";
      }
      const rewritten = buildPlaybackAssetLink(absoluteUrl, {
        kind,
        msn: isMasterManifest ? "" : String(mediaSequence + segmentIndex),
        disc: isMasterManifest ? "" : String(discontinuitySequence),
      });
      if (!isMasterManifest) {
        segmentIndex += 1;
      }
      return rewritten;
    })
    .join("\n");
}

/** =========================================
 *  POST /v1/playback/token
 *  body: { type, stream_id, episode_id?, ttl_sec? }
 *  ========================================= */
router.post("/playback/token", authJwt, async (req, res) => {
  try {
    const type = String(req.body?.type || "").trim().toLowerCase();
    const streamId = String(req.body?.stream_id || "").trim();
    const episodeId = String(req.body?.episode_id || "").trim();

    if (!type) return res.status(400).json({ error: "type required" });

    if (!["live", "vod", "series"].includes(type)) {
      return res.status(400).json({ error: "invalid type" });
    }

    if (type === "series" && !episodeId) {
      return res.status(400).json({ error: "episode_id required for series" });
    }
    if (type !== "series" && !streamId) {
      return res.status(400).json({ error: "stream_id required" });
    }

    const ttlSec = parseTtl(req.body?.ttl_sec, Number(env.PLAYBACK_TOKEN_TTL || 3600));
    const wantsFreshToken = type === "live" && (
      isTruthyFlag(req.body?.fresh) ||
      isTruthyFlag(req.body?.force_refresh) ||
      isTruthyFlag(req.body?.bypass_cache)
    );

    const cacheKey = tokenCacheKey({
      deviceId: req.device.device_id,
      type,
      streamId: streamId || null,
      episodeId: episodeId || null,
    });

    const cached = wantsFreshToken
      ? null
      : getCachedPlaybackToken(
          cacheKey,
          Math.min(TOKEN_REUSE_SAFETY_SEC, Math.max(5, Math.floor(ttlSec / 6)))
        );

    const baseUrl = getPlaybackBaseUrl(req);

    if (cached) {
      const expiresAt = new Date(cached.expiresAtMs).toISOString();
      const urls = buildPlaybackResponseUrls(baseUrl, cached.token, type, req.device.platform || "");
      logPlaybackDebug("playback_token_cached", {
        token: hashPlaybackToken(cached.token),
        deviceId: req.device.device_id,
        type,
        streamId: streamId || episodeId || "",
        hls: summarizeUrlForLog(urls.hls),
        proxy: summarizeUrlForLog(urls.proxy),
        platform: req.device.platform || "",
        fresh: false,
      });
      return res.json({
        token: cached.token,
        expires_at: expiresAt,
        urls,
      });
    }

    const token = jwt.sign(
      {
        device_id: req.device.device_id,
        type,
        stream_id: streamId || null,
        episode_id: episodeId || null,
        ...(type === "live" && wantsFreshToken ? { live_session: randomUUID() } : {}),
      },
      env.JWT_SECRET,
      {
        expiresIn: ttlSec,
        audience: PLAYBACK_AUD,
        issuer: PLAYBACK_ISS,
      }
    );

    const expiresAtMs = Date.now() + ttlSec * 1000;
    if (!wantsFreshToken) {
      setCachedPlaybackToken(cacheKey, token, expiresAtMs);
    }

    const expiresAt = new Date(expiresAtMs).toISOString();
    const urls = buildPlaybackResponseUrls(baseUrl, token, type, req.device.platform || "");
    logPlaybackDebug("playback_token_issued", {
      token: hashPlaybackToken(token),
      deviceId: req.device.device_id,
      type,
      streamId: streamId || episodeId || "",
      hls: summarizeUrlForLog(urls.hls),
      proxy: summarizeUrlForLog(urls.proxy),
      platform: req.device.platform || "",
      ttlSec,
      fresh: wantsFreshToken,
    });

    return res.json({
      token,
      expires_at: expiresAt,
      urls,
    });
  } catch (err) {
    return sendInternalError(req, res, "playback/token", err);
  }
});

/** =========================================
 *  GET /v1/playback/hls?token=...
 *  - verifies token and returns a rewritten HLS manifest proxied through this API
 *  ========================================= */
router.get("/playback/hls", async (req, res) => {
  try {
    const token = String(req.query.token || "").trim();
    if (!token) return res.status(400).json({ error: "token required" });

    const { payload, device, upstream } = await resolvePlaybackContext(token);
    const tokenHash = hashPlaybackToken(token);
    const expiresAtMs = getPlaybackTokenExpiresAtMs(payload);
    const source = await resolvePlaybackCandidateUrls(upstream, payload, "hls", {
      requireHlsManifest: true,
    });
    logPlaybackDebug("hls_request", {
      token: tokenHash,
      type: payload.type,
      streamId: payload.stream_id || payload.episode_id || "",
      platform: device.platform || "",
      candidates: Array.isArray(source.urls) ? source.urls.map(summarizeUrlForLog).slice(0, 3) : [],
    });

    const requestInit = {
      method: "GET",
      headers: { "User-Agent": "streamin-api/1.0" },
    };
    const requestOptions = {
      timeoutMs: env.XUI_REQUEST_TIMEOUT_MS,
    };

    const manifest = payload.type === "live" && needsEmbeddedHlsManifest(device.platform)
      ? await resolveEmbeddedHlsManifest(source.urls, {
          platform: device.platform,
          preferStableVariant: needsStableEmbeddedHlsVariant(device.platform),
        })
      : await fetchTextWithResolvedUrl(source.urls, requestInit, requestOptions);

    const manifestText = String(manifest.text || "");
    if (!manifestText.trim()) {
      return res.status(502).json({ error: "upstream returned empty manifest" });
    }
    if (!isM3uManifest(manifest.url, manifest.contentType)) {
      return res.status(502).json({ error: "upstream did not return an hls manifest" });
    }

    const playbackBaseUrl = getPlaybackBaseUrl(req);
    const rewritten = rewritePlaybackManifest(manifestText, manifest.url, token, expiresAtMs, playbackBaseUrl);
    logPlaybackDebug("hls_manifest_ok", {
      token: tokenHash,
      url: summarizeUrlForLog(manifest.url),
      contentType: String(manifest.contentType || ""),
      size: manifestText.length,
    });
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.send(rewritten);
  } catch (err) {
    logPlaybackDebug("hls_manifest_error", {
      token: hashPlaybackToken(String(req.query.token || "")),
      message: err?.message || String(err || ""),
      status: Number(err?.status || 0) || 500,
      url: summarizeUrlForLog(err?.url || ""),
    });
    if (err?.message === "missing upstream base URL") {
      return res.status(500).json({ error: "missing upstream base URL" });
    }
    if (err?.message === "invalid stream type") {
      return res.status(400).json({ error: "invalid stream type" });
    }
    if (err?.status) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(err.status).json({ error: err.message || "playback failed", ...(err.playbackCode ? { code: err.playbackCode } : {}) });
    }
    return sendInternalError(req, res, "playback/hls", err);
  }
});

router.get("/playback/hls-asset", async (req, res) => {
  try {
    const token = String(req.query.token || "").trim();
    const assetId = String(req.query.asset || "").trim();
    if (!token) return res.status(400).json({ error: "token required" });
    if (!assetId) return res.status(400).json({ error: "asset required" });

    const { payload } = await resolvePlaybackContext(token);
    const expiresAtMs = getPlaybackTokenExpiresAtMs(payload);
    const cachedAssetEntry = getCachedPlaybackAsset(assetId);
    const playbackTokenHash = hashPlaybackToken(token);
    let targetUrl = "";

    if (cachedAssetEntry && cachedAssetEntry.playbackToken === token) {
      targetUrl = String(cachedAssetEntry.targetUrl || "").trim();
    } else {
      const assetPayload = decodePlaybackAssetToken(assetId);
      if (String(assetPayload?.h || "") !== playbackTokenHash) {
        return res.status(404).json({ error: "playback asset not found" });
      }
      const assetExpiresAtMs = Number(assetPayload?.e);
      if (
        !Number.isSafeInteger(assetExpiresAtMs) ||
        assetExpiresAtMs <= Date.now()
      ) {
        return res.status(404).json({
          error: "playback asset expired"
        });
      }
      targetUrl = String(assetPayload?.u || "").trim();
    }

    if (!isHttpUrl(targetUrl)) {
      return res.status(400).json({ error: "invalid playback asset url" });
    }

    logPlaybackDebug("hls_asset_request", {
      token: playbackTokenHash,
      type: payload.type,
      streamId: payload.stream_id || payload.episode_id || "",
      kind: classifyPlaybackAssetKind(targetUrl),
      range: String(req.headers.range || ""),
      url: summarizeUrlForLog(targetUrl),
      cacheHit: Boolean(cachedAssetEntry && cachedAssetEntry.playbackToken === token),
    });

    const asset = await fetchBinaryWithResolvedUrl(targetUrl, {
      method: "GET",
      headers: {
        "User-Agent": "streamin-api/1.0",
        ...(req.headers.range ? { Range: String(req.headers.range) } : {}),
      },
    }, {
      timeoutMs: env.XUI_REQUEST_TIMEOUT_MS,
      output: payload.type === "live" ? res : undefined,
    });

    if (asset.streamed) return;
    res.setHeader("Cache-Control", "no-store");

    if (isM3uManifest(asset.url, asset.contentType)) {
      const manifestText = asset.buffer.toString("utf8");
      const playbackBaseUrl = getPlaybackBaseUrl(req);
      const rewritten = rewritePlaybackManifest(manifestText, asset.url, token, expiresAtMs, playbackBaseUrl);
      logPlaybackDebug("hls_asset_manifest_ok", {
        token: playbackTokenHash,
        kind: classifyPlaybackAssetKind(asset.url),
        url: summarizeUrlForLog(asset.url),
        contentType: asset.contentType || "",
        size: manifestText.length,
      });
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      return res.send(rewritten);
    }

    logPlaybackDebug("hls_asset_ok", {
      token: playbackTokenHash,
      kind: classifyPlaybackAssetKind(asset.url),
      url: summarizeUrlForLog(asset.url),
      status: Number(asset.status || 200) || 200,
      contentType: asset.contentType || "",
      contentLength: asset.contentLength || "",
    });
    if (asset.acceptRanges) res.setHeader("Accept-Ranges", asset.acceptRanges);
    if (asset.contentRange) res.setHeader("Content-Range", asset.contentRange);
    if (asset.contentLength) res.setHeader("Content-Length", asset.contentLength);
    res.setHeader("Content-Type", asset.contentType || inferContentType(asset.url));
    return res.status(asset.status || 200).send(asset.buffer);
  } catch (err) {
    if (res.destroyed || res.headersSent) return res.destroy();
    logPlaybackDebug("hls_asset_error", {
      token: hashPlaybackToken(String(req.query.token || "")),
      message: err?.message || String(err || ""),
      status: Number(err?.status || 0) || 500,
      url: summarizeUrlForLog(err?.url || ""),
    });
    if (err?.status) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(err.status).json({ error: err.message || "playback failed", ...(err.playbackCode ? { code: err.playbackCode } : {}) });
    }
    return sendInternalError(req, res, "playback/hls-asset", err);
  }
});

/** =========================================
 *  GET /v1/playback/stream?token=...&format=hls|dash
 *  - verifies token and redirects to upstream stream URL
 *  ========================================= */
router.get("/playback/stream", async (req, res) => {
  try {
    const token = String(req.query.token || "").trim();
    if (!token) return res.status(400).json({ error: "token required" });

    const { payload, device, upstream } = await resolvePlaybackContext(token);

    const format = String(req.query.format || "hls").trim().toLowerCase();
    if (payload.type === "live" && format === "hls" && needsEmbeddedHlsManifest(device.platform)) {
      res.setHeader("Cache-Control", "no-store");
      return res.redirect(302, buildEmbeddedHlsLink(getPlaybackBaseUrl(req), token));
    }

    const source = await resolveLivePlaybackCandidates(upstream, payload, format);
    const url = source.urls[0];
    playbackLogging.target(url);
    if (!url) {
      return res.status(502).json({ error: "playback source unavailable" });
    }

    res.setHeader("Cache-Control", "no-store");
    return res.redirect(302, url);
  } catch (err) {
    if (err?.message === "missing upstream base URL") {
      return res.status(500).json({ error: "missing upstream base URL" });
    }
    if (err?.message === "invalid stream type") {
      return res.status(400).json({ error: "invalid stream type" });
    }
    if (err?.status) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(err.status).json({ error: err.message || "playback failed", ...(err.playbackCode ? { code: err.playbackCode } : {}) });
    }
    return sendInternalError(req, res, "playback/stream", err);
  }
});

router.get("/playback/embedded-hls", async (req, res) => {
  try {
    const token = String(req.query.token || "").trim();
    if (!token) return res.status(400).json({ error: "token required" });

    const { payload, device, upstream } = await resolvePlaybackContext(token);
    if (payload.type !== "live") {
      return res.status(400).json({ error: "embedded hls is only supported for live playback" });
    }
    if (!needsEmbeddedHlsManifest(device.platform)) {
      return res.status(404).json({ error: "embedded hls not enabled for this platform" });
    }

    const format = "hls";
    const source = await resolveLivePlaybackCandidates(upstream, payload, format);
    const manifest = await resolveEmbeddedHlsManifest(source.urls, {
      platform: device.platform,
      preferStableVariant: needsStableEmbeddedHlsVariant(device.platform),
    });

    const manifestText = String(manifest.text || "");
    if (!manifestText.trim()) {
      return res.status(502).json({ error: "upstream returned empty manifest" });
    }

    const rewritten = rewriteM3uManifest(manifestText, manifest.url);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.send(rewritten);
  } catch (err) {
    if (err?.message === "missing upstream base URL") {
      return res.status(500).json({ error: "missing upstream base URL" });
    }
    if (err?.message === "invalid stream type") {
      return res.status(400).json({ error: "invalid stream type" });
    }
    if (err?.status) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(err.status).json({ error: err.message || "playback failed", ...(err.playbackCode ? { code: err.playbackCode } : {}) });
    }
    return sendInternalError(req, res, "playback/embedded-hls", err);
  }
});

router.get("/playback/embedded-hls-asset", async (req, res) => {
  try {
    const token = String(req.query.token || "").trim();
    const targetUrl = String(req.query.url || "").trim();
    if (!token) return res.status(400).json({ error: "token required" });
    if (!targetUrl) return res.status(400).json({ error: "url required" });
    if (!isHttpUrl(targetUrl)) {
      return res.status(400).json({ error: "invalid asset url" });
    }

    const { payload, device, upstream } = await resolvePlaybackContext(token);
    if (payload.type !== "live") {
      return res.status(400).json({ error: "embedded hls asset is only supported for live playback" });
    }
    if (!needsEmbeddedHlsManifest(device.platform)) {
      return res.status(404).json({ error: "embedded hls not enabled for this platform" });
    }

    const asset = await fetchBinaryWithResolvedUrl(targetUrl, {
      method: "GET",
      headers: { "User-Agent": "streamin-api/1.0" },
    }, {
      timeoutMs: env.XUI_REQUEST_TIMEOUT_MS,
      output: payload.type === "live" ? res : undefined,
      allowedOrigins: legacyAssetOrigins(upstream.upstream_base_url),
    });

    if (asset.streamed) return;
    res.setHeader("Cache-Control", "no-store");

    if (isM3uManifest(asset.url, asset.contentType)) {
      const manifestText = asset.buffer.toString("utf8");
      const rewritten = rewriteM3uManifest(manifestText, asset.url);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      return res.send(rewritten);
    }

    res.setHeader("Content-Type", asset.contentType || inferContentType(asset.url));
    return res.send(asset.buffer);
  } catch (err) {
    if (res.destroyed || res.headersSent) return res.destroy();
    if (err?.status) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(err.status).json({ error: err.message || "playback failed", ...(err.playbackCode ? { code: err.playbackCode } : {}) });
    }
    return sendInternalError(req, res, "playback/embedded-hls-asset", err);
  }
});

module.exports = router;
