/** =========================================
 *  PASSENGER APP: Express export (CommonJS)
 *  ========================================= */
const express = require("express");
const fs = require("fs");
const path = require("path");
const cors = require("cors");
const helmet = require("helmet");

const { env } = require("./config/env.cjs");
const deviceRoutes = require("./routes/device.routes.cjs");
const playlistRoutes = require("./routes/playlist.routes.cjs");
const catalogRoutes = require("./routes/catalog.routes.cjs");
const playbackRoutes = require("./routes/playback.routes.cjs");
const movieSourcesRoutes = require("./routes/movieSources.routes.cjs");
const movieCatalogRoutes = require("./routes/movieCatalog.routes.cjs");
const moviePlaybackRoutes = require("./routes/moviePlayback.routes.cjs");
const adultRoutes = require("./routes/adult.routes.cjs");
const analyticsRoutes = require("./routes/analytics.routes.cjs");
const epgRoutes = require("./routes/epg.routes.cjs");
const appUpdateRoutes = require("./routes/appUpdate.routes.cjs");
const notificationsRoutes = require("./routes/notifications.routes.cjs");
const homeAdsRoutes = require("./routes/homeAds.routes.cjs");
const adminRoutes = require("./routes/admin.routes.cjs");
const adminAppUpdateRoutes = require("./routes/admin.appUpdates.routes.cjs");
const adminNotificationsRoutes = require("./routes/admin.notifications.routes.cjs");
const adminWhmcsReminderRoutes = require("./routes/admin.whmcsReminders.routes.cjs");
const adminHomeAdsRoutes = require("./routes/admin.homeAds.routes.cjs");
const adminUploadsRoutes = require("./routes/admin.uploads.routes.cjs");

const app = express();
const pool = require('./db/pool.cjs').pool;

// const backgroundJobsEnabled =
//   process.env.DISABLE_BACKGROUND_JOBS !== '1';

// const stopTransferCleanup = require('./utils/deviceTransferCleanup.cjs').startDeviceTransferCleanup(require('./db/pool.cjs').pool);
// const stopWhmcsSync = require('./utils/whmcsStatusSync.cjs').createWhmcsStatusSync({ pool: require('./db/pool.cjs').pool, env }).start();
// app.locals.stopBackgroundJobs = () => { stopTransferCleanup(); stopWhmcsSync(); };

const backgroundJobsEnabled =
  process.env.DISABLE_BACKGROUND_JOBS !== '1';

let stopTransferCleanup = () => {};
let stopWhmcsSync = () => {};

if (backgroundJobsEnabled) {

  stopTransferCleanup =
    require('./utils/deviceTransferCleanup.cjs')
      .startDeviceTransferCleanup(pool);

  stopWhmcsSync =
    require('./utils/whmcsStatusSync.cjs')
      .createWhmcsStatusSync({ pool, env })
      .start();

  console.log('[background] Background jobs enabled');

} else {

  console.log('[background] Background jobs disabled');

}

app.locals.stopBackgroundJobs = () => {
  stopTransferCleanup();
  stopWhmcsSync();
};

const homeAdsUploadStaticDir = String(process.env.HOME_AD_UPLOAD_DIR || path.join(__dirname, "..", "tmp", "uploads", "home-ads")).trim();
if (homeAdsUploadStaticDir) {
  try { fs.mkdirSync(homeAdsUploadStaticDir, { recursive: true }); } catch {}
  app.use("/uploads/home-ads", express.static(homeAdsUploadStaticDir, { fallthrough: true, maxAge: "30d" }));
}
const notificationImagesUploadStaticDir = String(process.env.NOTIFICATION_IMAGE_UPLOAD_DIR || path.join(__dirname, "..", "tmp", "uploads", "notifications")).trim();
if (notificationImagesUploadStaticDir) {
  try { fs.mkdirSync(notificationImagesUploadStaticDir, { recursive: true }); } catch {}
  app.use("/uploads/notifications", express.static(notificationImagesUploadStaticDir, { fallthrough: true, maxAge: "30d" }));
}

app.use(helmet());
app.use("/v1/admin", adminUploadsRoutes);
app.use(express.json({ limit: "1mb" }));

const corsOptionsDelegate = (req, cb) => {
  const origin = req.header("Origin");
  const allowList = env.ALLOWED_ORIGINS || [];
  const isLocalDev = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin || "");

  const allowed =
    !origin || // non-browser/server calls
    origin === "null" || // webOS/simulator file:// origins
    !allowList.length || // permissive fallback when list is empty
    allowList.includes(origin) ||
    isLocalDev;

  return cb(null, {
    origin: allowed ? origin || true : false,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Accept"],
    credentials: false,
    maxAge: 86400,
  });
};

app.use(cors(corsOptionsDelegate));
app.options("*", cors(corsOptionsDelegate));
app.get("/health", require('./utils/health.cjs').createHealthHandler({ pool }));
const { catalogPath, sendStarterMusicCatalog } = require('./utils/starterMusicCatalog.cjs');
app.get(catalogPath, sendStarterMusicCatalog);
const { jamendoCatalogPath, createJamendoCatalogHandler } = require('./utils/jamendoMusicCatalog.cjs');
app.get(jamendoCatalogPath, createJamendoCatalogHandler());

/** =========================================
 *  ROOT
 *  ========================================= */
app.get("/", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "758streamin API",
    docs: "/health",
    version: "v1.2"
  });
});
app.use("/v1", deviceRoutes);
app.use("/v1", playlistRoutes);
app.use("/v1", catalogRoutes);
app.use("/v1", playbackRoutes);
app.use("/v1", require("./routes/movieStream.routes.cjs"));
app.use("/v1", movieSourcesRoutes);
app.use("/v1", movieCatalogRoutes);
app.use("/v1", moviePlaybackRoutes);
app.use("/v1", adultRoutes);
app.use("/v1", require("./routes/mediaHistory.routes.cjs"));
app.use("/v1", require("./routes/liveFavorites.routes.cjs"));
app.use("/v1", analyticsRoutes);
app.use("/v1", epgRoutes);
app.use("/v1", appUpdateRoutes);
app.use("/v1", notificationsRoutes);
app.use("/v1", homeAdsRoutes);
app.use("/v1", require("./routes/sportsEvents.routes.cjs"));
app.use("/v1/admin", adminRoutes);
app.use("/v1/admin", require("./routes/admin.serviceUrls.routes.cjs").createServiceUrlsRouter({
  db: require("./db/pool.cjs").pool, authenticate: require("./middleware/adminAuth.cjs").adminAuth,
  defaultUrl: env.XUI_BASE_URL, onError: require("./utils/errorResponse.cjs").sendInternalError,
}));
app.use("/v1/admin", adminAppUpdateRoutes);
app.use("/v1/admin", adminNotificationsRoutes);
app.use("/v1/admin", adminWhmcsReminderRoutes);
app.use("/v1/admin", adminHomeAdsRoutes);


module.exports = app;
