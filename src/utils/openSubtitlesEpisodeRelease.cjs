const VIDEO_SUFFIX = /\.(?:mkv|mp4|m4v|webm|avi|mov)$/i;
const SUB_SUFFIX = /\.(?:srt|vtt|ass|ssa|sub)$/i;
const id = (value, min = 1) => {
  if (!/^[0-9]+$/.test(String(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min ? n : null;
};

const normalized = value => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function genericEpisodeFile(value, season, episode) {
  if (typeof value !== 'string') return false;
  const file = value.replace(VIDEO_SUFFIX, '').replace(SUB_SUFFIX, '').replace(/(?:[._ -](?:eng|en|english|sdh))+$/i, '');
  const match = /^s(\d{1,2})[ ._-]*e(\d{1,3})$/i.exec(file);
  return !!match && Number(match[1]) === season && Number(match[2]) === episode;
}

function releaseKey(value, season, episode, subtitle = false) {
  if (typeof value !== 'string' || value.length > 350 || /[\x00-\x1f/\\?#]/.test(value)) return null;
  let name = value.trim().replace(subtitle ? SUB_SUFFIX : VIDEO_SUFFIX, '');
  if (subtitle) name = name.replace(/(?:[._ -](?:eng|en|english|sdh))+$/i, '');
  // Bracketed Anime release names must retain both the group and the CRC in the fingerprint.
  const animeGroup = /^\[([a-z0-9][a-z0-9_-]{1,31})\] .+ \[([a-f0-9]{8})\]$/i.exec(name)?.[1];
  const group = animeGroup || /-([a-z0-9][a-z0-9_-]{1,31})(?:\])?$/i.exec(name)?.[1];
  // A generic episode filename or an episode pack is not a timing fingerprint.
  const tags = [...name.matchAll(/(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})(?![a-z0-9]|[ ._-]*e\d|[ ._]*-\s*\d)/ig)];
  if (tags.length !== 1 || Number(tags[0][1]) !== season || Number(tags[0][2]) !== episode ||
      !/\b(?:480p|576p|720p|1080[pi]|2160p|4k)\b/i.test(name.replace(/_/g, ' ')) ||
      !/\b(?:web[ ._-]*(?:dl|rip)|bluray|blu[ ._-]+ray|hdtv|bdrip|brrip|dvdrip|remux)\b/i.test(name.replace(/_/g, ' ')) ||
      !group || /^(?:dl|rip|ray|remux|hdr|sdr|dv|hevc|avc|[xh]26[45]|\d+p)$/i.test(group)) return null;
  return normalized(name.toLowerCase().replace(/s0*(\d+)[ ._-]*e0*(\d+)/i, 's$1e$2'));
}

// Kitsu 45857 is Jujutsu Kaisen Season 2; IMDb lists its episodes under tt12343534.
const KITSU_SUBTITLE_SERIES = new Map([
  ['kitsu:45857', { imdb: 12343534, season: 2, episodeCount: 23 }],
]);
function subtitleEpisode(input) {
  const localSeason = id(input.season_int, 0), localEpisode = id(input.episode_int);
  if (localSeason === null || !localEpisode) return null;
  if (input.kitsu_id) {
    const parent = KITSU_SUBTITLE_SERIES.get(input.kitsu_id);
    if (input.section !== 'anime' || !parent || localSeason !== 1 || localEpisode > parent.episodeCount ||
        input.video_id !== `${input.kitsu_id}:${localEpisode}` ||
        input.mapped_season !== parent.season || input.mapped_episode !== localEpisode) return null;
    return { tmdb: null, imdb: parent.imdb, season: parent.season, episode: localEpisode };
  }
  const tmdb = id(input.tmdb_id), imdb = id(String(input.imdb_id || '').replace(/^tt/i, ''));
  return tmdb || imdb ? { tmdb, imdb, season: localSeason, episode: localEpisode } : null;
}

function episodeReleaseFromSource(input, url) {
  if (input?.type !== 'series') return null;
  const identity = subtitleEpisode(input);
  if (!identity) return null;
  const { tmdb, imdb, season, episode } = identity;
  let file;
  try {
    const source = new URL(url);
    if (source.protocol !== 'https:' || source.username || source.password) return null;
    file = decodeURIComponent(source.pathname.split('/').at(-1));
  } catch { return null; }
  if (!VIDEO_SUFFIX.test(file)) return null;
  let release = releaseKey(file, season, episode), packRelease;
  if (!release && genericEpisodeFile(file, season, episode) && typeof input.subtitle_release === 'string') {
    const discovered = input.subtitle_release;
    release = releaseKey(discovered, season, episode);
    if (!release) {
      const tags = [...discovered.matchAll(/(?:^|[^a-z0-9])s(\d{1,2})(?=$|[ ._-])/ig)];
      if (tags.length === 1 && Number(tags[0][1]) === season &&
          !/(?:^|[^a-z0-9])s\d{1,2}(?:[ ._-]*e\d|[ ._]*-[ ._]*\d)/i.test(discovered)) {
        const end = tags[0].index + tags[0][0].length;
        release = releaseKey(discovered.slice(0, end) + 'E' + episode + discovered.slice(end), season, episode);
        if (release) packRelease = normalized(discovered);
      }
    }
  }
  return release ? { tmdb, imdb, season, episode, release, ...(packRelease ? { packRelease } : {}) } : null;
}

function englishSingleFile(attributes) {
  if (!/^en(?:[-_]|$)/i.test(attributes?.language || '') || attributes.foreign_parts_only === true ||
      Number(attributes.nb_cd) > 1 || !Array.isArray(attributes.files) || attributes.files.length !== 1) return null;
  const file = attributes.files[0];
  return Number(file?.cd_number) > 1 || !Number.isSafeInteger(file?.file_id) || file.file_id <= 0 ? null : file;
}

function releaseFileId(attributes, source) {
  const file = englishSingleFile(attributes);
  const details = attributes?.feature_details;
  if (!file || details?.feature_type !== 'Episode' ||
      id(details.season_number, 0) !== source.season || id(details.episode_number) !== source.episode) return null;
  const tmdb = id(details.parent_tmdb_id), imdb = id(details.parent_imdb_id);
  if ((!source.tmdb || source.tmdb !== tmdb) && (!source.imdb || source.imdb !== imdb) ||
      (source.tmdb && tmdb && source.tmdb !== tmdb) || (source.imdb && imdb && source.imdb !== imdb)) return null;
  const values = [attributes.release, file.file_name];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const markers = [...value.matchAll(/(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})(?!\d)/ig)];
    if (markers.length > 1 || markers.some(match => Number(match[1]) !== source.season || Number(match[2]) !== source.episode)) return null;
    if (/(?:^|[^a-z0-9])s\d{1,2}[ ._-]*e\d{1,3}(?:[ ._-]*e\d|[ ._]*-\s*\d)/i.test(value)) return null;
  }
  const names = values
    .map(name => releaseKey(name, source.season, source.episode, true)).filter(Boolean);
  if (names.length) return names.every(name => name === source.release) ? file.file_id : null;
  return source.packRelease && typeof attributes.release === 'string' &&
    normalized(attributes.release) === source.packRelease &&
    genericEpisodeFile(file.file_name, source.season, source.episode) ? file.file_id : null;
}

async function findEpisodeRelease(source, search) {
  const query = new URLSearchParams({
    foreign_parts_only: 'exclude', languages: 'en',
    season_number: source.season, episode_number: source.episode,
    ...(source.tmdb ? { parent_tmdb_id: source.tmdb } : { parent_imdb_id: source.imdb }),
  });
  const ids = new Set();
  let page = 1, totalPages, totalCount, rowsRead = 0;
  do {
    query.set('page', String(page));
    const data = await search(query);
    if (!Array.isArray(data?.data)) throw Object.assign(new Error('Invalid episode search response'), { code: 'invalid_provider_response' });
    const advertised = id(data.total_pages, 0), received = id(data.page, 0);
    const count = id(data.total_count, 0);
    // An explicitly complete empty or single-page response needs no page echo.
    const completeFirstPage = page === 1 && (data.page == null || received === 0) && count === data.data.length &&
      ((advertised === 0 && count === 0) || (advertised === 1 && count > 0));
    if ((received !== page && !completeFirstPage) || advertised === null ||
        (advertised === 0 && data.data.length) || (totalPages !== undefined && totalPages !== advertised)) {
      return { status: 'release_search_incomplete' };
    }
    if (data.total_count != null && count === null || (totalCount !== undefined && count !== totalCount)) {
      return { status: 'release_search_incomplete' };
    }
    if (count !== null) totalCount = count;
    totalPages = advertised;
    rowsRead += data.data.length;
    if (totalPages > 3 || (totalPages > 0 && !data.data.length)) return { status: 'release_search_incomplete' };
    for (const entry of data.data) {
      const file = releaseFileId(entry?.attributes, source);
      if (file) ids.add(file);
      if (ids.size > 1) return { status: 'ambiguous_english_release' };
    }
  } while (++page <= totalPages);
  if (totalCount !== undefined && rowsRead !== totalCount) return { status: 'release_search_incomplete' };
  return ids.size ? { fileId: ids.values().next().value } : { status: 'no_english_release_match' };
}

module.exports = { episodeReleaseFromSource, englishSingleFile, findEpisodeRelease };
