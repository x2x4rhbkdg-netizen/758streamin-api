# 758streamin API Documentation

## Overview
- Base URL: `/`
- Version prefix: `/v1`
- Content type: `application/json` unless noted
- Auth:
  - Device JWT: `Authorization: Bearer <token>`
  - Admin key: `x-admin-key: <ADMIN_API_KEY>`

## Health and Root
### GET /
Returns basic service info.

Response 200:
```json
{
  "ok": true,
  "service": "758streamin API",
  "docs": "/health",
  "version": "v1"
}
```

Note: `/health` is referenced in the root response but is currently commented out in the app.

## Device
### POST /v1/device/register
Registers or updates a device and returns a device code.

Body:
```json
{
  "device_uuid": "string",
  "device_id": "string",
  "platform": "string",
  "model": "string",
  "app_version": "string"
}
```

Response 200:
```json
{
  "device_code": "string",
  "status": "pending"
}
```

Errors:
- 400: `device_uuid or device_id required`
- 400: `invalid device_uuid`
- 500: `device_code collision` or `internal error`

### POST /v1/device/auth
Authenticates a device and returns a JWT.

Body:
```json
{
  "device_uuid": "string",
  "device_code": "string"
}
```

Response 200:
```json
{
  "access_token": "jwt",
  "max_streams": 1,
  "expires_at": "2025-01-01 00:00:00"
}
```

Errors:
- 400: `device_uuid + device_code required`
- 401: `device not registered`
- 403: `device not active` or `device expired`
- 500: `internal error`

## Playlist
### GET /v1/playlist.m3u8
Proxies the upstream playlist for an authenticated device.

Headers:
- `Authorization: Bearer <token>`

Response 200:
- Content-Type: `application/vnd.apple.mpegurl; charset=utf-8`
- Body: M3U text

Errors:
- 401: `missing token` or `invalid token`
- 404: `no upstream configured for device`
- 502: `upstream failed`
- 500: `internal error`

## Catalog

Each worker shares the full live lineup and category metadata between Home,
live category, live content and live list requests for the same provider URL,
username and password. Device authorization and credential resolution still
run on every request. Playback and EPG requests retain their own behavior.

Listings are fresh for 90 seconds. On temporary network failures, throttling
or upstream 5xx outages, the worker can reuse the last successful result
until it is five minutes old. It waits 10 seconds before refreshing that
result again. Empty responses and access denials do not trigger stale
fallback. Without a saved list, a failed live category metadata lookup gets
one retry before Home falls back to its other rails.

The in-memory cache holds up to 200 entries and 32 MiB of serialized data per
worker. A restart clears it. Look for `[catalog] upstream` warnings with
`action`, `status`, `elapsedMs` and `result` (for example `stale` or `retry`).
These diagnostics omit account identifiers, provider URLs and response bodies.

### GET /v1/catalog/home
Returns home rails (Trending, New, Live Now, Categories).

Headers:
- `Authorization: Bearer <token>`

Query:
- `limit` (optional, default 20)

Response 200:
```json
{
  "rails": [
    { "key": "trending", "title": "Trending", "type": "vod", "items": [] },
    { "key": "new", "title": "New", "type": "vod", "items": [] },
    { "key": "live_now", "title": "Live Now", "type": "live", "items": [] },
    { "key": "categories", "title": "Categories", "type": "category", "items": [] }
  ]
}
```

### GET /v1/catalog/category/:id
Returns items within a category.

Headers:
- `Authorization: Bearer <token>`

Query:
- `type` (optional: `live|vod|series`)
- `limit` (optional, defaults to all items in the category)

Response 200:
```json
{
  "category_id": "123",
  "type": "vod",
  "items": []
}
```

## Content
### GET /v1/content/:id
Returns content metadata (vod/series/live), plus related items.

Headers:
- `Authorization: Bearer <token>`

Query:
- `type` (optional: `vod|series|live`)
- `related_limit` (optional, default 20)

Response 200 (vod example):
```json
{
  "id": "55",
  "type": "vod",
  "info": {},
  "movie_data": {},
  "related": []
}
```

## Live
### GET /v1/live
Returns live channels/events.

Headers:
- `Authorization: Bearer <token>`

Query:
- `limit` (optional, default 200)

Response 200:
```json
{
  "live": []
}
```

## Playback

Public API playback links (including nested HLS playlists, segments, keys and
initialization maps served by the API) use HTTPS even when the reverse proxy
forwards the request to standalone Node over HTTP. `PLAYBACK_BASE_URL` takes precedence over the
request host; set it to `https://api.758streamin.com` in production to pin the
public playback origin. HTTP remains supported for loopback development hosts.
This does not upgrade provider URLs, change provider delivery, or bypass device
authorization. Deploy using the standalone systemd activation and health-check
procedure in [DEPLOYMENT.md](DEPLOYMENT.md), not a Passenger restart;
existing mobile release installations do not need an APK update for this fix.
### POST /v1/playback/token
Returns signed playback URLs and expiry.

Headers:
- `Authorization: Bearer <token>`

Body:
```json
{
  "type": "live|vod|series",
  "stream_id": "string",
  "episode_id": "string",
  "ttl_sec": 3600
}
```

Response 200:
```json
{
  "token": "jwt",
  "expires_at": "2025-01-01T00:00:00.000Z",
  "urls": {
    "hls": "/v1/playback/stream?token=...&format=hls",
    "dash": "/v1/playback/stream?token=...&format=dash"
  }
}
```

### GET /v1/playback/stream
Redirects to upstream stream URL after validating token.

Query:
- `token` (required)
- `format` (optional: `hls|dash`)

## Analytics
### POST /v1/analytics/event
Stores playback analytics events.

Headers:
- `Authorization: Bearer <token>`

Body:
```json
{
  "event_type": "play|pause|error|time_watched",
  "content_id": "string",
  "content_type": "live|vod|series",
  "position_seconds": 120,
  "duration_seconds": 240,
  "error_code": "string",
  "meta": { "any": "json" }
}
```

Response 200:
```json
{ "ok": true, "id": 123 }
```

## Admin (requires x-admin-key unless noted)
### POST /v1/admin/auth/login
Authenticates an admin (email or username + password).

Body:
```json
{
  "identifier": "email_or_username",
  "password": "string"
}
```

Response 200:
```json
{
  "admin": {
    "id": 1,
    "name": "string",
    "username": "string",
    "email": "string",
    "role": "super_admin|admin|reseller"
  }
}
```

Errors:
- 400: `identifier + password required`
- 401: `invalid credentials`
- 403: `admin disabled`
- 500: `internal error`

### POST /v1/admin/auth/reset/request
Sends a password reset email (no admin key required).

Body:
```json
{ "email": "user@example.com" }
```

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `email required`
- 500: `email not configured` or `missing ADMIN_RESET_BASE_URL`

### POST /v1/admin/auth/reset/confirm
Confirms a reset token and sets a new password (no admin key required).

Body:
```json
{
  "token": "string",
  "password": "string"
}
```

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `token + password required` or `password too short` or `invalid token` or `token expired`
- 500: `internal error`

### POST /v1/admin/auth/password
Changes the signed-in admin or reseller's own password. Requires `x-admin-key` and
`x-admin-id` for an active account; API-key-only access is rejected. The dashboard
proxy derives the ID from its verified session, not the request body.

Body:
```json
{ "current_password": "current password", "new_password": "a different new password" }
```

The current password must match. New passwords require at least 8 characters and
at most 72 UTF-8 bytes; passwords are stored using bcrypt with cost 12. Returns
`{ "ok": true }`, never the password or hash. No account ID or role can be changed.

Errors: 400 for invalid input or an incorrect current password, 401 for missing
account identity, 403 for an unavailable account, 409 for a concurrent account
change, and 429 after five validly shaped attempts per account in 15 minutes.
The rate limit is process-local. Existing sessions are not globally revoked.

### GET /v1/admin/admins
Lists admin users (super admin only).

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Query:
- `role` (optional: `super_admin|admin|reseller`)

Response 200:
```json
{ "admins": [] }
```

### POST /v1/admin/admins
Creates an admin user (super admin only).

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Body:
```json
{
  "name": "string",
  "username": "string",
  "email": "string",
  "role": "super_admin|admin|reseller",
  "password": "string"
}
```

Response 200:
```json
{ "ok": true }
```

### PATCH /v1/admin/admins/:id
Updates an admin user (super admin only).

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Body:
```json
{
  "name": "string",
  "username": "string",
  "email": "string",
  "role": "super_admin|admin|reseller",
  "status": "active|disabled"
}
```

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `invalid admin id` or `invalid role` or `invalid status` or `no fields to update`
- 404: `admin not found`
- 409: `admin already exists`
### GET /v1/admin/devices?search=
Lists devices, newest first, with optional search. Resellers can list and support
all devices, regardless of reseller assignment. Per-device editing, activation,
suspension, service credentials, WHMCS sync, parental PIN and content settings
are available across owners. Supporting an assigned device does not reassign it;
reseller reassignment and existing super-admin-only fields remain restricted.

WHMCS trial services `3974` (NOX) and `3975` (XXX) retain each device's existing
`trial_expires_at` during background status sync, manual WHMCS sync, and payment
automation. If blank, expiry is calculated as `original_activated_at` plus 30
days, falling back to the device's `created_at` when activation is unknown,
not the current sync time. Repeated syncs do not extend the
trial; older devices may receive an already-past expiry. A missing creation date
does not grant a new trial. Other services retain the paid-service behavior of
clearing local trial expiry. Active/Suspended status mapping and access/PIN checks
are unchanged. This only takes effect after deployment and a successful sync;
it does not itself update production records.

`original_activated_at` is a read-only, nullable DATETIME in admin device list,
detail and WHMCS sync responses. The first observed pending-to-active transition
records database `NOW()` atomically, before the status update. This covers admin
activation, admin status edits, WHMCS manual/payment activation and playlist
activation. The API never overwrites a stored timestamp, including after a return
to pending. Existing active/suspended devices remain null: reactivation, login,
heartbeats and background sync must not invent an original activation date.
Device-code replacement retains the timestamp with the original account row.
Existing non-null trial expiry values remain authoritative and are not recalculated.

Before deploying this code, apply `src/db/migrate.original-activation.mysql.sql`
to the API database through the normal reviewed migration process. The migration
only adds the nullable column and is rerunnable; it does not backfill historical
dates or start any processes. Do not deploy code before the column exists.

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Response 200:
```json
{
  "devices": [
    {
      "device_code": "string",
      "customer_name": "string",
      "customer_phone": "string",
      "status": "pending|active|suspended",
      "platform": "string",
      "model": "string",
      "app_version": "string",
      "reseller_admin_id": 2,
      "reseller_name": "string",
      "last_seen_at": "2025-01-01 00:00:00",
      "created_at": "2025-01-01 00:00:00",
      "updated_at": "2025-01-01 00:00:00",
      "expires_at": "2025-01-01 00:00:00",
      "max_streams": 1
    }
  ]
}
```

Errors:
- 401: `admin unauthorized`
- 500: `internal error`

### PATCH /v1/admin/devices/:code
Updates device fields and optional access limits.

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Body:
```json
{
  "customer_name": "string",
  "customer_phone": "string",
  "status": "pending|active|suspended",
  "max_streams": 1,
  "expires_at": "2025-01-01T00:00:00Z",
  "reseller_admin_id": 2
}
```

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `device code required` or `invalid status` or `no fields to update`
- 404: `device not found`
- 500: `internal error`

### POST /v1/admin/devices/:code/activate
Sets a device to active and upserts access limits.

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Body:
```json
{
  "expires_at": "2025-01-01T00:00:00Z",
  "max_streams": 1
}
```

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `device code required`
- 404: `device not found`
- 500: `internal error`

### POST /v1/admin/devices/:code/suspend
Sets a device to suspended.

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `device code required`
- 404: `device not found`
- 500: `internal error`

### DELETE /v1/admin/devices/:code
Deletes a device (and its access/upstream/analytics records).
Resellers are forbidden from deleting any device, including their own (HTTP 403).
Super admins and the existing owner-scoped regular-admin deletion permission
are unchanged. Bulk deletion uses this same guarded endpoint for each device.

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `device code required`
- 404: `device not found`
- 500: `internal error`

### POST /v1/admin/devices/:code/upstream
Stores upstream credentials for a device.

Headers:
- `x-admin-key: <ADMIN_API_KEY>`

Body:
```json
{
  "upstream_base_url": "https://example.com",
  "username": "string",
  "password": "string"
}
```

Response 200:
```json
{ "ok": true }
```

Errors:
- 400: `device code required` or `upstream_base_url + username + password required` or `invalid upstream_base_url`
- 404: `device not found`
- 500: `internal error`

## Environment
Required:
- `JWT_SECRET`
- `ADMIN_API_KEY`
- `ENC_KEY_BASE64`
- `DB_HOST`
- `DB_USER`
- `DB_PASSWORD`
- `DB_NAME`

Optional:
- `ALLOWED_ORIGINS` (comma-separated)
- `PORT` (default 3000)
- `DB_PORT` (default 3306)
- `XUI_BASE_URL` (fallback upstream base URL)
- `PLAYBACK_BASE_URL` (public base URL for playback links)
- `PLAYBACK_TOKEN_TTL` (seconds, default 3600)
- `ADMIN_RESET_BASE_URL` (public URL for reset page)
- `ADMIN_RESET_TOKEN_TTL` (seconds, default 3600)
- `SMTP_HOST`
- `SMTP_PORT`
- `SMTP_SECURE` (true/false)
- `SMTP_USER`
- `SMTP_PASS`
- `SMTP_FROM`

## Database Schema (MySQL)
Tables:
- `devices`
- `device_access`
- `device_upstream`

View:
- `v_admin_devices`
