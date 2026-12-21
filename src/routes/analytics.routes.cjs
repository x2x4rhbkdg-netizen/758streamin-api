/** =========================================
 *  ROUTES: Analytics events (JWT required) (CommonJS)
 *  ========================================= */
const { Router } = require("express");
const { authJwt } = require("../middleware/authJwt.cjs");
const { pool } = require("../db/pool.cjs");
const { sendInternalError } = require("../utils/errorResponse.cjs");

const router = Router();
const { privateActivity } = require('../utils/currentActivity.cjs');

function normStr(v, max = 64) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  return s.length > max ? s.slice(0, max) : s;
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** =========================================
 *  POST /v1/analytics/event
 *  body: { event_type, content_id?, content_type?, position_seconds?, duration_seconds?, error_code?, meta? }
 *  ========================================= */
router.post("/analytics/event", authJwt, async (req, res) => {
  try {
    if (!normStr(req.body?.event_type, 32)) return res.status(400).json({ error: 'event_type required' });
    const hidden = privateActivity(req.body) || normStr(req.body?.event_type, 32).toLowerCase() === 'activity_clear';
    const eventType = hidden ? 'activity_clear' : normStr(req.body?.event_type, 32).toLowerCase();
    const contentId = hidden ? null : normStr(req.body?.content_id, 64) || null;
    const contentType = hidden ? null : normStr(req.body?.content_type, 16).toLowerCase() || null;
    const positionSeconds = hidden ? null : numOrNull(req.body?.position_seconds);
    const durationSeconds = hidden ? null : numOrNull(req.body?.duration_seconds);
    const errorCode = hidden ? null : normStr(req.body?.error_code, 64) || null;

    const meta = hidden ? null : req.body?.meta ?? null;
    const metaJson = meta ? JSON.stringify(meta).slice(0, 8000) : null;

    if (!eventType) return res.status(400).json({ error: "event_type required" });

    const [result] = await pool.execute(
      `INSERT INTO analytics_events
        (device_id, event_type, content_id, content_type, position_seconds, duration_seconds, error_code, meta_json, created_at)
       VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        req.device.device_id,
        eventType,
        contentId,
        contentType,
        positionSeconds,
        durationSeconds,
        errorCode,
        metaJson,
      ]
    );

    return res.json({ ok: true, id: result.insertId });
  } catch (err) {
    return sendInternalError(req, res, "analytics/event", err);
  }
});

module.exports = router;
