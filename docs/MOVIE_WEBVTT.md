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
