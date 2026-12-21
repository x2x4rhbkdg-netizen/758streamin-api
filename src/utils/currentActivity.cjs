function activityMeta(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; }
  catch { return {}; }
}

function privateActivity(row) {
  const meta = activityMeta(row?.meta_json ?? row?.meta);
  const values = [row?.content_type, meta.section, meta.movie_section, meta.catalog, meta.content_section]
    .map(value => String(value || '').trim().toLowerCase());
  return [meta.isAdult, meta.is_adult].some(value => [true, 1, '1', 'true'].includes(value)) ||
    values.some(value => ['adult', 'xxx', 'porn'].includes(value)) || /^(adult|xxx|porn):/i.test(String(row?.content_id || ''));
}

function activitySection(row) {
  if (privateActivity(row)) return null;
  const meta = activityMeta(row?.meta_json ?? row?.meta);
  const sections = { live: 'live', stream: 'live', channel: 'live', radio: 'radio', vod: 'movies', movie: 'movies',
    movies: 'movies', video: 'movies', series: 'series', episode: 'series', anime: 'anime', music: 'music', sports: 'sports' };
  if (/^anime:/i.test(String(row?.content_id || ''))) return 'anime';
  for (const value of [meta.section, meta.movie_section, meta.content_section, row?.content_type]) {
    const section = sections[String(value || '').trim().toLowerCase()];
    if (section) return section;
  }
  return /^anime:/i.test(String(row?.content_id || '')) ? 'anime' : null;
}

function visibleActivity(row) {
  if (!row?.content_id || !['play', 'time_watched'].includes(row.event_type)) return false;
  return activitySection(row) !== null;
}

module.exports = { activitySection, visibleActivity, privateActivity };
