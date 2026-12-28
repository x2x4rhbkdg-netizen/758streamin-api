const { isDeepStrictEqual } = require('node:util');

const DEFAULTS = Object.freeze({ enabled: false, anime_enabled: false, adult_enabled: false, live_tv_enabled: true, radio_enabled: true, sports_enabled: false, scraper_url: '', secondary_scraper_url: '', provider: 'none', default_provider: 'none',
  anime_primary_catalog: 'anilist', theporndb_enabled: false, adult_use_shared_scrapers: false, sports_broadcaster_aliases: [],
  music_enabled: false, music_catalog_url: '', music_access_enabled: false,
  min_bitrate_mbps: 0, max_bitrate_mbps: 20, hide_phrases: '', auto_select: false, max_links: 10,
  primary_sort: 'quality', primary_sort_direction: 'desc', secondary_sort: 'bitrate', secondary_sort_direction: 'desc',
  auto_select_min_links: 10, auto_select_delay: false, auto_select_delay_seconds: 15,
  enable_software_codecs: false, prefer_software_codecs: false });

function isDefaultDeviceSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  const defaults = { ...DEFAULTS, music_excluded: false, tmdb_read_access_token: '', debrid_token: '', trakt_access_token: '', theporndb_token: '' };
  return Object.entries(settings).every(([key, value]) => Object.hasOwn(defaults, key) && isDeepStrictEqual(value, defaults[key]));
}

module.exports = { DEFAULTS, isDefaultDeviceSettings };
