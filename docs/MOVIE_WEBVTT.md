# Movie and episode WebVTT sidecars

The authenticated `POST /v1/movies/resolve` response optionally includes
`subtitleTracks: [{ language, label, vtt }]`. The original provider or protected
video URL is unchanged. Existing clients can ignore the field. Device, signed
source and section access checks run before sidecars can be returned.

1. Set `MOVIE_WEBVTT_DIR` to a persistent directory controlled by the API operator.
   Keep it outside the public web root. The API process only needs read access.
2. Register a complete, authorized UTF-8 WebVTT matching the exact video release.
   Run `subtitleSourceKey(input, playbackUrl)` from `src/utils/movieSubtitles.cjs`
   offline with the authorized resolver input (`hash`, `type`, and the season and
   episode for series) and the resolved upstream HTTPS file URL, not the API proxy
   ticket URL. Put each track in `<MOVIE_WEBVTT_DIR>/<key>/<language>.vtt`, for example
   `en.vtt` or `es-419.vtt`. Do not put provider URLs or credentials in logs.
3. Start the title from that exact source and select the track from CC.

The key includes the source hash, episode identity, and resolved file origin and
path, ignoring rotating query strings. A different provider path or release needs
its own registration; the API does not guess by title. It reads at most four
tracks of up to 256 KiB each. Missing, invalid, or unreadable sidecars do not
block playback. Only use this with sources where the path identifies the file;
do not register sources that distinguish multiple file variants by query alone.

This does not transcode video, extract PGS, run OCR at request time, or download
subtitles from external services. PGS requires separate conversion and timing
review before a complete WebVTT file can be provisioned.

## Automatic English lookup

For Movies, Series and Anime, set `OPENSUBTITLES_API_KEY` on the API server to an
OpenSubtitles.com application key authorized for this service. Optionally set
`OPENSUBTITLES_USER_AGENT` to the registered application name and version.
No key is stored in the LG app. Automatic search is off when no API key is set.
Without OpenSubtitles account authentication, the integration uses the
provider's anonymous download allowance.

If no English sidecar is registered, the playback response may include
`subtitleLookupTicket`. The LG starts the existing video before calling
`POST /v1/movies/subtitles` with this short-lived, device-bound ticket. The active
API process checks the device's current catalog access again. The ticket is
in-memory and must be redeemed by the same API process.

The API reads two validated 64 KiB ranges from a resolved video file to compute
its OpenSubtitles fingerprint. It does not send the media URL or file bytes to
OpenSubtitles, use title-only matches, transcode video, or extract embedded
captions. It prefers confirmed English file matches, excludes forced-only and
multi-part releases, and converts supported SRT to WebVTT. A matching manually
registered English sidecar takes priority. Missing matches, unavailable ranges,
provider limits, and timeouts leave playback unchanged. Automatic lookup has
bounded concurrency and short-lived in-memory positive and negative caches.

The lookup response also reports `subtitleLookupStatus`. Use
`fingerprint_unavailable` or `fingerprint_timeout` to identify a failed file
sample, `no_exact_english_match` for a completed search without a compatible
English result, and `provider_access_denied`, `provider_limited`,
`provider_timeout`, or `provider_unavailable` for provider failures.
`unsupported_subtitle_format` means a match was returned but could not produce
usable WebVTT. `matched` means a track was returned. The field is diagnostic
only and contains no provider links, credentials, or raw errors.

For fingerprint errors, `subtitleFingerprintRange` identifies the failed sample:
`first_64k` is bytes 0 through 65535; `last_64k` uses the explicit final byte
offsets derived from the first response. Provider outcomes do not include this
field. No video URL or exact final file offset is included in the diagnostics.

## Embedded English captions

For Movie, Series and Anime sources, install FFmpeg and FFprobe on the API host
and set `MOVIE_EMBEDDED_SUBTITLES=1`. The client must support polling the
subtitle endpoint to receive a cold extraction without reopening the title.
A registered English sidecar still takes precedence. The API then tries a
non-forced English text track from the exact file (preferring the default
track), and falls back to OpenSubtitles when extraction fails or finds no
matching track. Image subtitles and HLS/DASH are not extracted.

The API runs one extraction at a time and caches successful WebVTT in memory.
Extraction is limited to 90 seconds, 64 requests, 8 MiB of subtitle output and
1 GiB of media reads before an English text track is confirmed by default.
After the probe confirms such a track, the same extraction can read up to the
validated file size plus probe reads and up to 64 MiB of demuxer reread
headroom, capped at 2 GiB by default. FFmpeg reuses the container metadata to
avoid a second stream-info scan during conversion.
This works for any eligible source without a per-title override. Set
`MOVIE_EMBEDDED_ADAPTIVE_MAX_MIB` to 0 to disable the automatic increase, or
64 to 8192 to configure the adaptive ceiling. Explicit normal or exact-source
budgets are not reduced by this ceiling. The authenticated response reports
`subtitleEmbeddedAdaptiveMaxBytes` alongside the starting
`subtitleEmbeddedMediaLimitBytes`. WebVTT tracks above 256 KiB are returned only
to clients that negotiate a larger `maxEmbeddedVttBytes`. Clients that send
only `largeEmbeddedVtt: true` remain limited to 1 MiB. Other clients retain the
256 KiB limit and OpenSubtitles fallback. The authenticated response reports
the running extractor cap as `subtitleEmbeddedOutputLimitBytes`. `MOVIE_EMBEDDED_SUBTITLES_MAX_MIB` can be set from
64 to 8192. Large interleaved files may hit a limit before the full track can be
extracted; partial results are not published. The media tools never receive the
upstream URL. A loopback relay validates and limits reads separately from the
playback stream. The existing subtitle endpoint returns `embedded_pending`
to polling clients while work is running, and `embedded_matched` on success.
Fallback responses include `subtitleEmbeddedStatus`, such as
`embedded_no_english`, `embedded_limit`, or `embedded_timeout`.

If the API service cannot find the tools on its PATH, set absolute paths with
`MOVIE_EMBEDDED_FFMPEG` and `MOVIE_EMBEDDED_FFPROBE`.
`embedded_dependency_unavailable` means a tool could not start.
`embedded_probe_failed` and `embedded_conversion_failed` distinguish the two
processing phases. `embedded_range_rejected` identifies an invalid or
inconsistent media range; `embedded_upstream_timeout` means the media origin
timed out, separately from the overall extraction deadline. Transient media
request failures are retried once before falling back.

When extraction returns `embedded_limit`, `subtitleEmbeddedLimit` names the
specific cap: `media_bytes`, `media_requests`, `probe_output`, or
`webvtt_output`. Relay limits also report `subtitleEmbeddedPhase` (`probe` or
`extraction`); a media byte limit reports the actual cap that was hit as
`subtitleEmbeddedEffectiveMediaLimitBytes`. We do not publish incomplete WebVTT on a limit. For a large
interleaved file that exceeds the media budget, use a trusted local copy to
extract and register a complete sidecar instead of increasing production
request budgets. A still-valid, device-bound subtitle lookup ticket can pick up
a newly registered English sidecar for the exact signed source and episode.
That lookup does not re-resolve playback or return a replacement video URL.

## Episode release fallback

After a file fingerprint fails or OpenSubtitles returns no exact file match,
the API can search by parent TMDB/IMDb ID, season, and episode. It accepts only
one distinct non-forced English file for the same episode and identifiable
release. The release is derived from the resolved filename, or from the signed
discovery release when the provider filename explicitly identifies only the
requested episode. Season packs require exact release and single-episode
evidence. Title-only results, conflicting release names, ambiguous results and
incomplete searches are not downloaded. This does not change the video source.

Kitsu Anime requires a verified parent-series mapping for release fallback.
The registered Jujutsu Kaisen Season 2 entry (`kitsu:45857`) uses the IMDb
parent series (`tt12343534`) and its Season 2 episode number only when
the signed video ID and episode mapping agree. Kitsu playback IDs and numbering
remain unchanged. Unmapped Kitsu titles still use embedded/exact-file lookup.

A successful response has `subtitleLookupStatus: "release_matched"`. When
fallback is attempted, `subtitleReleaseStatus` reports its outcome independently
of the exact-file result. Existing source capabilities created before this
change may need a fresh source search to carry the discovery release.

OpenSubtitles search redirects are followed only when they stay on the same API
origin and subtitle search endpoint with unchanged filters. The API key is
never forwarded to a redirected download host. A failed release lookup can
include `subtitleReleaseFailure` with an allowlisted stage, reason, and optional
HTTP status; no provider response bodies, URLs, or credentials are exposed.

For an authorized source that exceeds the normal media-read budget, operators
can set `MOVIE_EMBEDDED_SOURCE_LIMITS` to a JSON object mapping exact
`subtitleSourceKey` values to MiB, for example `{"<64-hex-source-key>":1600}`.
Only those registered keys can exceed the default, up to 2048 MiB per override.
The key comes from the signed title/episode and resolved file on the server,
not the subtitle request. Extraction concurrency and time limits are unchanged.
An authenticated lookup reports the starting `subtitleEmbeddedMediaLimitBytes`.

### Persistent automatic WebVTT cache

Set `MOVIE_WEBVTT_CACHE_DIR` to an API-service-writable private directory outside
versioned release directories. If it is unset but `MOVIE_WEBVTT_DIR` is set, the
API uses its `.automatic-v1` subdirectory. Without either setting, lookups use
only the existing in-memory caches.

The same authenticated lookup serves Movies, Series and Anime. Registered
sidecars retain priority. Automatic lookup tries embedded English first for
polling clients, then uses the existing OpenSubtitles exact match and strict
episode-release fallback. Only successful WebVTT is persisted; ambiguous matches
and extraction failures are not written. Entries are scoped to the selected
source and resolved file, not just to the title or signed URL. Episode-release
fallback entries also include the release identity.

Embedded entries are fresh for 30 days and OpenSubtitles entries for seven days.
The cache evicts older entries on write, retaining at most 64 files and 128 MiB
per cache directory in a single API process. Use a dedicated directory per API
instance. Cache storage failures fall back to the ordinary lookup. An
authenticated response reports `subtitleCacheHit: true` when the track was
loaded from disk or reused from a disk-sourced in-memory entry. Neither cache
reads nor writes replace the video URL or change playback position.
