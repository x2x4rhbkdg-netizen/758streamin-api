const { privateActivity } = require('./currentActivity.cjs');

// A cursor represents the last scanned database row, even when it is private.
// Keep BIGINT identifiers as strings throughout the round trip.
async function playbackTimeline(db, where, params, cursor, nameFor) {
  const size = 50;
  const [rows] = await db.execute(`
    SELECT CAST(ae.id AS CHAR) AS event_id, d.device_code, d.platform, d.model,
      ae.event_type, ae.content_id, ae.content_type, ae.position_seconds,
      ae.duration_seconds, ae.error_code, ae.meta_json, UNIX_TIMESTAMP(ae.created_at) AS stamp
    FROM analytics_events ae JOIN devices d ON d.id = ae.device_id
    ${where} ${cursor ? 'AND ae.id < ?' : ''}
    ORDER BY ae.id DESC LIMIT ${size + 1}`, cursor ? [...params, cursor] : params);
  const events = [];
  for (const row of rows.slice(0, size)) {
    if (privateActivity(row)) continue;
    const {event_id, device_code, platform, model, event_type, stamp} = row;
    const event = {event_id, device_code, platform, model, event_type,
      created_at: new Date(Number(stamp) * 1000).toISOString()};
    if (event_type !== 'activity_clear') {
      const {content_id, content_type, position_seconds, duration_seconds, error_code} = row;
      Object.assign(event, {content_id, content_type, position_seconds, duration_seconds,
        error_code, content_name: nameFor(row)});
    }
    events.push(event);
  }
  return {events, next_cursor: rows.length > size ? rows[size - 1].event_id : null};
}
module.exports = {playbackTimeline};
