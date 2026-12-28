const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('Anime primary catalog persists globally, defaults to AniList and rejects unknown providers or device overrides', async () => {
  const { api } = fixture();
  assert.equal((await api.readGlobalMovieSettings()).anime_primary_catalog, 'anilist');
  for (const provider of ['jikan', 'kitsu', 'anilist']) {
    await api.saveGlobalMovieSettings({ anime_primary_catalog: provider });
    assert.equal((await api.readGlobalMovieSettings()).anime_primary_catalog, provider);
    assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).anime_primary_catalog, provider);
    assert.equal(api.publicSettings(await api.readMovieSettings(1)).anime_primary_catalog, provider);
  }
  await assert.rejects(api.saveGlobalMovieSettings({ anime_primary_catalog: 'https://untrusted' }), { status: 400 });
  await assert.rejects(api.saveMovieSettings(1, { anime_primary_catalog: 'jikan' }), { status: 400 });
});

test('AllDebrid saves with the existing encrypted account settings and redacts its API key', async () => {
  const { api } = fixture();
  await api.saveGlobalMovieSettings({ default_provider: 'AllDebrid', provider_accounts: { AllDebrid: { enabled: true, token: 'ad-secret-key' } } });
  const saved = await api.readGlobalMovieSettings();
  assert.equal(saved.provider_accounts.AllDebrid.token, 'ad-secret-key');
  assert.equal(api.publicSettings(saved).provider_accounts.AllDebrid.token_configured, true);
  assert.equal(JSON.stringify(api.publicSettings(saved)).includes('ad-secret-key'), false);
  await api.saveGlobalMovieSettings({ default_provider: 'auto', provider_accounts: { AllDebrid: { enabled: false } } });
  assert.equal((await api.readGlobalMovieSettings()).provider_accounts.AllDebrid.token, 'ad-secret-key');
});

test('Music is opt-in, reuses global settings, and only exposes the catalog to clients when enabled', async () => {
  const { api } = fixture();
  const url = 'https://music.example/catalog.json';
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_enabled, false);
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).music_catalog_source, 'starter');
  await api.saveGlobalMovieSettings({ music_enabled: true });
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_enabled, false);
  await api.saveMovieSettings(1, { music_access_enabled: true });
  const starter = api.publicSettings(await api.readMovieSettings(1));
  assert.equal(starter.music_enabled, true);
  assert.equal(starter.music_catalog_url, require('./starterMusicCatalog.cjs').starterMusicCatalogUrl());
  assert.equal((await api.readGlobalMovieSettings()).music_catalog_url, '');
  await api.saveMovieSettings(1, { music_access_enabled: false });
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_catalog_url, undefined);
  await api.saveMovieSettings(1, { music_access_enabled: true });
  for (const bad of ['http://music.example/catalog.json', 'https://user:secret@music.example/catalog.json', 'https:/bad.example']) {
    await assert.rejects(api.saveGlobalMovieSettings({ music_catalog_url: bad }), { status: 400 });
  }
  await api.saveGlobalMovieSettings({ music_catalog_url: url, music_enabled: true });
  await api.saveGlobalMovieSettings({ anime_primary_catalog: 'kitsu' });
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_catalog_url, url);
  await assert.rejects(api.saveMovieSettings(1, { music_enabled: false }), { status: 400 });
  await api.saveGlobalMovieSettings({ music_enabled: false });
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_catalog_url, undefined);
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).music_catalog_url, url);
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).music_catalog_source, 'custom');
});

test('Music provider preferences persist for admins only without changing the custom catalog', async () => {
  const { api } = fixture();
  const url = 'https://music.example/catalog.json';
  const admin = async () => api.adminGlobalSettings(await api.readGlobalMovieSettings());
  assert.equal(JSON.stringify((await admin()).music_provider_preferences), '[]');
  await api.saveGlobalMovieSettings({
    music_enabled: true, music_catalog_url: url,
    music_provider_preferences: ['soundcloud', 'youtube_music', 'deezer'],
  });
  await api.saveGlobalMovieSettings({ anime_primary_catalog: 'kitsu' });
  assert.equal(JSON.stringify((await admin()).music_provider_preferences), '["youtube_music","deezer","soundcloud"]');
  const client = api.publicSettings(await api.readMovieSettings(1));
  await api.saveMovieSettings(1, { music_access_enabled: true });
  assert.equal(client.music_catalog_url, undefined);
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_catalog_url, url);
  assert.equal(Object.hasOwn(client, 'music_provider_preferences'), false);
  for (const preferences of ['deezer', [true], ['https://music.example']]) {
    await assert.rejects(api.saveGlobalMovieSettings({ music_provider_preferences: preferences }), { status: 400 });
  }
  await assert.rejects(api.saveMovieSettings(1, { music_provider_preferences: ['deezer'] }), { status: 400 });
  await api.saveGlobalMovieSettings({ music_provider_preferences: [] });
  assert.equal(JSON.stringify((await admin()).music_provider_preferences), '[]');
  assert.equal((await admin()).music_catalog_url, url);
});

test('An enabled Music service returns to the starter catalog when its custom catalog is cleared', async () => {
  const { api } = fixture();
  await api.saveGlobalMovieSettings({ music_enabled: true, music_catalog_url: 'https://music.example/catalog.json' });
  const cleared = await api.saveGlobalMovieSettings({ music_catalog_url: '' });
  await api.saveMovieSettings(1, { music_access_enabled: true });
  assert.equal(cleared.music_enabled, true);
  assert.equal(api.adminGlobalSettings(cleared).music_catalog_url, '');
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_catalog_url,
    require('./starterMusicCatalog.cjs').starterMusicCatalogUrl());
});

test('Music opt-in defaults off, persists independently and requires global enablement', async () => {
  const { api } = fixture();
  const url = 'https://music.example/catalog.json';
  assert.equal((await api.readDeviceMovieAccess(1)).music_access_enabled, false);
  await api.saveGlobalMovieSettings({ music_enabled: true, music_catalog_url: url });
  await api.saveMovieSettings(1, { music_access_enabled: false });
  await api.saveMovieSettings(1, { radio_enabled: false });
  const excluded = api.publicSettings(await api.readMovieSettings(1));
  assert.equal(excluded.music_enabled, false);
  assert.equal(excluded.music_catalog_url, undefined);
  assert.equal((await api.readDeviceMovieAccess(1)).music_access_enabled, false);
  assert.equal((await api.readMovieSettings(2)).music_enabled, false);
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).music_enabled, true);
  await api.saveMovieSettings(1, { music_access_enabled: true });
  assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_catalog_url, url);
  await api.saveGlobalMovieSettings({ music_enabled: false });
  assert.equal((await api.readMovieSettings(1)).music_enabled, false);
  assert.equal((await api.readDeviceMovieAccess(1)).music_access_enabled, true);
  await assert.rejects(api.saveMovieSettings(1, { music_access_enabled: 'true' }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ music_access_enabled: true }), { status: 400 });
});

test('Jamendo is the opt-in default source without replacing custom feeds or changing device access', async () => {
  const { api } = fixture({ jamendo: true });
  const url = 'https://catalog.example/music.json';
  const read = async (id) => api.publicSettings(await api.readMovieSettings(id));
  assert.equal((await read(1)).music_catalog_url, undefined);
  await api.saveGlobalMovieSettings({ music_enabled: true });
  await api.saveMovieSettings(1, { music_access_enabled: true });
  assert.equal((await read(1)).music_catalog_url, require('./jamendoMusicCatalog.cjs').jamendoMusicCatalogUrl());
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).music_catalog_source, 'jamendo');
  await api.saveMovieSettings(1, { music_access_enabled: false });
  assert.equal((await read(1)).music_catalog_url, undefined);
  await api.saveGlobalMovieSettings({ music_catalog_url: url });
  await api.saveMovieSettings(2, { music_access_enabled: true });
  assert.equal((await read(2)).music_catalog_url, url);
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).music_catalog_source, 'custom');
});

test('legacy exclusion settings never opt devices into Music; explicit opt-in overrides the retired flag', async () => {
  const { api, devices, vault } = fixture();
  await api.saveGlobalMovieSettings({ music_enabled: true });
  for (const music_excluded of [true, false]) {
    devices.set(1, vault.encryptString(JSON.stringify({ music_excluded, music_enabled: true })));
    assert.equal((await api.readDeviceMovieAccess(1)).music_access_enabled, false);
    assert.equal(api.publicSettings(await api.readMovieSettings(1)).music_catalog_url, undefined);
    await api.saveMovieSettings(1, { music_access_enabled: true });
    assert.equal((await api.readMovieSettings(1)).music_enabled, true);
    await api.saveMovieSettings(1, { radio_enabled: false });
    assert.equal((await api.readMovieSettings(1)).music_enabled, true);
    await api.saveMovieSettings(1, { music_access_enabled: false });
    assert.equal((await api.readMovieSettings(1)).music_enabled, false);
  }
});

function fixture({ jamendo = false } = {}) {
  const devices = new Map();
  let globalSettings;
  let missingTables = false;
  const vault = {
    encryptString: (value) => Buffer.from(value).toString('base64'),
    decryptString: (value) => Buffer.from(value, 'base64').toString(),
  };
  const pool = { async execute(sql, params = []) {
    if (missingTables) throw Object.assign(new Error('Missing table'), { code: 'ER_NO_SUCH_TABLE' });
    if (sql.startsWith('SELECT')) {
      const stored = sql.includes('FROM global_movie_settings') ? globalSettings : devices.get(params[0]);
      return [stored ? [{ settings_enc: stored }] : []];
    }
    if (sql.includes('INSERT INTO global_movie_settings')) globalSettings = params[0];
    else devices.set(params[0], params[1]);
    return [{}];
  } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'movieSettings.cjs'), 'utf8'), {
    module, URL, require(name) {
      if (name === '../db/pool.cjs') return { pool };
      if (name === './cryptoVault.cjs') return vault;
      if (name === './stremioAddons.cjs') return require('./stremioAddons.cjs');
      if (name === './sportsChannels.cjs') return require('./sportsChannels.cjs');
      if (name === './starterMusicCatalog.cjs') return require('./starterMusicCatalog.cjs');
      if (name === './jamendoMusicCatalog.cjs') return {
        ...require('./jamendoMusicCatalog.cjs'), jamendoClientId: () => jamendo ? 'test-only-client' : '',
      };
      if (name === './movieSettingsDefaults.cjs') return require(name);
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  return { api: module.exports, devices, vault, setMissing: () => { missingTables = true; } };
}

test('Sports defaults off, persists independently per device and rejects non-boolean/global overrides', async () => {
  const { api } = fixture();
  assert.equal((await api.readDeviceMovieAccess(1)).sports_enabled, false);
  await api.saveMovieSettings(1, { sports_enabled: false });
  await api.saveMovieSettings(1, { anime_enabled: true });
  const settings = await api.readMovieSettings(1);
  assert.equal(settings.sports_enabled, false); assert.equal(settings.live_tv_enabled, true); assert.equal(settings.anime_enabled, true);
  assert.equal(api.publicSettings(settings).sports_enabled, false);
  assert.equal((await api.readMovieSettings(2)).sports_enabled, false);
  await assert.rejects(api.saveMovieSettings(1, { sports_enabled: 'false' }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ sports_enabled: false }), { status: 400 });
  await api.saveMovieSettings(1, { sports_enabled: true });
  assert.equal((await api.readMovieSettings(1)).sports_enabled, true);
});

test('sports aliases persist globally, stay out of public settings and reject device overrides', async () => {
  const { api } = fixture();
  const aliases = [{ broadcaster: 'TNT Sports 1', channels: ['BT Sport 1'] }];
  await api.saveGlobalMovieSettings({ sports_broadcaster_aliases: aliases });
  await api.saveGlobalMovieSettings({ anime_primary_catalog: 'kitsu' });
  const settings = await api.readGlobalMovieSettings();
  assert.equal(JSON.stringify(api.adminGlobalSettings(settings).sports_broadcaster_aliases), JSON.stringify(aliases));
  assert.equal(Object.hasOwn(api.publicSettings(settings), 'sports_broadcaster_aliases'), false);
  await assert.rejects(api.saveMovieSettings(1, { sports_broadcaster_aliases: aliases }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ sports_broadcaster_aliases: [{ broadcaster: 'TNT', channels: [] }] }), { status: 400 });
});

test('ThePornDB token is encrypted, masked, preserved on unrelated saves and cannot be device-overridden', async () => {
  const { api } = fixture();
  assert.equal((await api.readGlobalMovieSettings()).theporndb_enabled, false);
  assert.equal((await api.readGlobalMovieSettings()).adult_use_shared_scrapers, false);
  await assert.rejects(api.saveGlobalMovieSettings({ theporndb_enabled: true }), { status: 400 });
  await api.saveGlobalMovieSettings({ theporndb_enabled: true, theporndb_token: 'private-tpdb-key', adult_use_shared_scrapers: true });
  let settings = await api.readGlobalMovieSettings();
  assert.equal(settings.theporndb_token, 'private-tpdb-key');
  for (const result of [api.adminGlobalSettings(settings), api.publicSettings(settings)]) {
    assert.equal(result.theporndb_enabled, true);
    assert.equal(result.adult_use_shared_scrapers, true);
    assert.equal(result.theporndb_token_configured, true);
    assert.equal(JSON.stringify(result).includes('private-tpdb-key'), false);
    assert.equal(Object.hasOwn(result, 'theporndb_token'), false);
  }
  await api.saveGlobalMovieSettings({ anime_primary_catalog: 'jikan' });
  assert.equal((await api.readGlobalMovieSettings()).theporndb_token, 'private-tpdb-key');
  await assert.rejects(api.saveGlobalMovieSettings({ theporndb_token: '' }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ theporndb_token: 'bad\nheader' }), { status: 400 });
  await assert.rejects(api.saveMovieSettings(1, { theporndb_enabled: true }), { status: 400 });
  await assert.rejects(api.saveMovieSettings(1, { adult_use_shared_scrapers: true }), { status: 400 });
  await assert.rejects(api.saveMovieSettings(1, { theporndb_token: 'device' }), { status: 400 });
  await api.saveGlobalMovieSettings({ theporndb_enabled: false });
  assert.equal((await api.readGlobalMovieSettings()).theporndb_token, 'private-tpdb-key');
  await api.saveGlobalMovieSettings({ theporndb_token: '' });
  settings = await api.readGlobalMovieSettings();
  assert.equal(api.adminGlobalSettings(settings).theporndb_token_configured, false);
});

test('device access defaults disabled and saves independently from global settings', async () => {
  const { api } = fixture();
  assert.equal((await api.readDeviceMovieAccess(1)).enabled, false);
  await api.saveMovieSettings(1, { enabled: true });
  await api.saveGlobalMovieSettings({ provider: 'Torbox', debrid_token: 'private-key', max_links: 8 });
  const enabled = await api.readMovieSettings(1);
  const disabled = await api.readMovieSettings(2);
  assert.equal(enabled.enabled, true);
  assert.equal(disabled.enabled, false);
  assert.equal(enabled.provider, 'Torbox');
  assert.equal(disabled.provider, 'Torbox');
  assert.equal(enabled.max_links, 8);
  await api.saveMovieSettings(1, { enabled: false });
  assert.equal((await api.readGlobalMovieSettings()).debrid_token, 'private-key');
});

test('global add-on settings expose URLs only to admins and preserve encrypted configuration', async () => {
  const { api } = fixture();
  const addon = { id: 'fixture', name: 'Fixture', enabled: true, scopes: ['movie'], manifest_url: 'https://fixture.example/private-key/manifest.json' };
  await api.saveGlobalMovieSettings({ scraper_url: 'https://scraper.example', stremio_addons: [addon] });
  const raw = await api.readGlobalMovieSettings();
  const admin = api.adminGlobalSettings(raw);
  assert.equal(admin.stremio_addons[0].manifest_configured, true);
  assert.equal(admin.stremio_addons[0].manifest_url, addon.manifest_url);
  assert.equal(JSON.stringify(api.publicSettings(raw)).includes('private-key'), false);
  await api.saveGlobalMovieSettings({ stremio_addons: admin.stremio_addons });
  assert.equal((await api.readGlobalMovieSettings()).stremio_addons[0].manifest_url, addon.manifest_url);
  assert.equal((await api.readGlobalMovieSettings()).scraper_url, 'https://scraper.example');
  await assert.rejects(api.saveMovieSettings(1, { stremio_addons: [addon] }), { status: 400 });
});

test('second scraper persists independently, stays private and works without the first', async () => {
  const { api } = fixture();
  const first = 'https://first.example/manifest?key=first-secret';
  const second = 'https://second.example/manifest?key=second-secret';
  await api.saveGlobalMovieSettings({ scraper_url: first });
  assert.equal((await api.readGlobalMovieSettings()).secondary_scraper_url, '');
  await api.saveGlobalMovieSettings({ secondary_scraper_url: ` ${second} ` });
  let settings = await api.readGlobalMovieSettings();
  assert.equal(settings.scraper_url, first);
  assert.equal(settings.secondary_scraper_url, second);
  assert.equal(api.adminGlobalSettings(settings).secondary_scraper_url, second);
  const safe = api.publicSettings(settings);
  assert.equal(safe.scraper_url, undefined);
  assert.equal(safe.secondary_scraper_url, undefined);
  assert.equal(safe.secondary_scraper_configured, true);
  assert.equal(JSON.stringify(safe).includes('secret'), false);
  await api.saveGlobalMovieSettings({ scraper_url: '' });
  settings = await api.readGlobalMovieSettings();
  assert.equal(settings.secondary_scraper_url, second);
  assert.equal(api.publicSettings(settings).scraper_configured, true);
  await api.saveGlobalMovieSettings({ secondary_scraper_url: '' });
  assert.equal(api.publicSettings(await api.readGlobalMovieSettings()).scraper_configured, false);
  await assert.rejects(api.saveMovieSettings(1, { secondary_scraper_url: second }), { status: 400 });
  for (const value of ['file:///etc/passwd', 'https://user:pass@example.com', 'invalid', 'https://example.com/' + 'x'.repeat(2048), {}]) {
    await assert.rejects(api.saveGlobalMovieSettings({ secondary_scraper_url: value }), { status: 400 });
  }
});

test('Anime defaults off for new and legacy devices and is independent from Movies/Series', async () => {
  const { api, devices, vault } = fixture();
  devices.set(1, vault.encryptString(JSON.stringify({ enabled: true })));
  assert.equal((await api.readMovieSettings(1)).anime_enabled, false);
  assert.equal((await api.readMovieSettings(2)).anime_enabled, false);
  await api.saveMovieSettings(2, { anime_enabled: true });
  assert.equal((await api.readMovieSettings(2)).enabled, false);
  assert.equal((await api.readMovieSettings(2)).anime_enabled, true);
  await api.saveMovieSettings(2, { enabled: true });
  assert.equal((await api.readMovieSettings(2)).anime_enabled, true);
  await api.saveMovieSettings(2, { anime_enabled: false });
  assert.equal((await api.readMovieSettings(2)).enabled, true);
  await assert.rejects(api.saveMovieSettings(2, { anime_enabled: 'true' }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ anime_enabled: true }), { status: 400 });
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).anime_enabled, undefined);
});

test('Adult defaults off on existing and new devices and is independent of other sections', async () => {
  const { api, devices, vault } = fixture();
  devices.set(1, vault.encryptString(JSON.stringify({ enabled: true, anime_enabled: true })));
  assert.equal((await api.readMovieSettings(1)).adult_enabled, false);
  assert.equal((await api.readMovieSettings(2)).adult_enabled, false);
  await api.saveMovieSettings(2, { adult_enabled: true });
  assert.equal((await api.readMovieSettings(2)).adult_enabled, true);
  assert.equal((await api.readMovieSettings(2)).enabled, false);
  assert.equal((await api.readMovieSettings(2)).anime_enabled, false);
  await api.saveMovieSettings(2, { enabled: true });
  assert.equal((await api.readMovieSettings(2)).adult_enabled, true);
  await api.saveMovieSettings(2, { adult_enabled: false });
  assert.equal((await api.readMovieSettings(2)).enabled, true);
  await assert.rejects(api.saveMovieSettings(2, { adult_enabled: 'true' }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ adult_enabled: true }), { status: 400 });
  assert.equal(api.adminGlobalSettings(await api.readGlobalMovieSettings()).adult_enabled, undefined);
});

test('legacy per-device configuration is ignored without deleting existing records', async () => {
  const { api, devices, vault } = fixture();
  devices.set(1, vault.encryptString(JSON.stringify({ enabled: true, provider: 'Real-Debrid', debrid_token: 'legacy' })));
  await api.saveGlobalMovieSettings({ provider: 'Torbox', debrid_token: 'shared' });
  assert.equal((await api.readMovieSettings(1)).debrid_token, 'shared');
  assert.deepEqual(Object.keys(await api.readDeviceMovieAccess(1)), ['enabled', 'anime_enabled', 'adult_enabled', 'live_tv_enabled', 'radio_enabled', 'sports_enabled', 'music_access_enabled']);
  await api.saveMovieSettings(1, { enabled: false });
  assert.equal(JSON.parse(vault.decryptString(devices.get(1))).debrid_token, 'legacy');
});

test('device saves reject configuration fields and global saves reject access switches', async () => {
  const { api } = fixture();
  await assert.rejects(api.saveMovieSettings(1, { enabled: true, provider: 'Torbox' }), { status: 400 });
  await assert.rejects(api.saveMovieSettings(1, { enabled: 'true' }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ enabled: true }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ live_tv_enabled: false }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ radio_enabled: false }), { status: 400 });
});

test('public and admin responses mask secrets; only global admin response includes scraper URL', async () => {
  const { api } = fixture();
  const settings = await api.saveGlobalMovieSettings({ scraper_url: 'https://example.com/?key=private',
    tmdb_read_access_token: 'tmdb-secret', provider: 'Torbox', debrid_token: 'provider-secret', trakt_access_token: 'trakt-secret' });
  const publicData = api.publicSettings(settings);
  const adminData = api.adminGlobalSettings(settings);
  assert.equal(publicData.scraper_url, undefined);
  assert.equal(adminData.scraper_url, settings.scraper_url);
  assert.equal(adminData.enabled, undefined);
  assert.equal(adminData.live_tv_enabled, undefined);
  assert.equal(adminData.radio_enabled, undefined);
  for (const key of ['tmdb_read_access_token', 'debrid_token', 'trakt_access_token']) {
    assert.equal(publicData[key], undefined);
    assert.equal(adminData[key], undefined);
    assert.equal(adminData[`${key}_configured`], true);
  }
});

test('global partial updates preserve credentials; provider changes clear its credential', async () => {
  const { api } = fixture();
  await api.saveGlobalMovieSettings({ provider: 'Torbox', debrid_token: 'secret', tmdb_read_access_token: 'tmdb' });
  await api.saveGlobalMovieSettings({ max_links: 5 });
  assert.equal((await api.readGlobalMovieSettings()).debrid_token, 'secret');
  await api.saveGlobalMovieSettings({ provider: 'Real-Debrid' });
  const settings = await api.readGlobalMovieSettings();
  assert.equal(settings.debrid_token, '');
  assert.equal(settings.tmdb_read_access_token, 'tmdb');
  await assert.rejects(api.saveGlobalMovieSettings({ max_links: 51 }), { status: 400 });
});

test('missing tables default access off and prevent pretending saves succeeded', async () => {
  const { api, setMissing } = fixture();
  setMissing();
  assert.equal((await api.readMovieSettings(1)).enabled, false);
  await assert.rejects(api.saveGlobalMovieSettings({ provider: 'Torbox' }), { code: 'ER_NO_SUCH_TABLE' });
  await assert.rejects(api.saveMovieSettings(1, { enabled: true }), { code: 'ER_NO_SUCH_TABLE' });
});

test('multiple providers remain enabled with independent credentials and masked responses', async () => {
  const { api } = fixture();
  await api.saveGlobalMovieSettings({ provider_accounts: {
    Torbox: { enabled: true, token: 'torbox-key' },
    'Real-Debrid': { enabled: true, token: 'rd-key' },
  } });
  await api.saveGlobalMovieSettings({ max_links: 12 });
  let settings = await api.readGlobalMovieSettings();
  assert.equal(settings.provider_accounts.Torbox.enabled, true);
  assert.equal(settings.provider_accounts['Real-Debrid'].enabled, true);
  const response = api.adminGlobalSettings(settings);
  assert.equal(response.provider_accounts.Torbox.token, undefined);
  assert.equal(response.provider_accounts.Torbox.token_configured, true);
  assert.equal(api.publicSettings(settings).provider_accounts['Real-Debrid'].token, undefined);
  await api.saveGlobalMovieSettings({ provider_accounts: { Torbox: { enabled: false } } });
  settings = await api.readGlobalMovieSettings();
  assert.equal(settings.provider_accounts.Torbox.token, 'torbox-key');
  assert.equal(settings.provider_accounts['Real-Debrid'].enabled, true);
  await api.saveGlobalMovieSettings({ provider_accounts: { Torbox: { token: '' } } });
  settings = await api.readGlobalMovieSettings();
  assert.equal(settings.provider_accounts.Torbox.token, '');
  assert.equal(settings.provider_accounts['Real-Debrid'].token, 'rd-key');
});

test('legacy global provider is preserved when adding a second provider', async () => {
  const { api } = fixture();
  await api.saveGlobalMovieSettings({ provider: 'Torbox', debrid_token: 'existing' });
  await api.saveGlobalMovieSettings({ provider_accounts: { Premiumize: { enabled: true, token: 'new' } } });
  const settings = await api.readGlobalMovieSettings();
  assert.equal(settings.provider_accounts.Torbox.token, 'existing');
  assert.equal(settings.provider_accounts.Torbox.enabled, true);
  assert.equal(settings.provider_accounts.Premiumize.enabled, true);
});

test('provider account updates validate names, booleans and credential types', async () => {
  const { api } = fixture();
  for (const provider_accounts of [[], { Unknown: {} }, { Torbox: { enabled: 'yes' } },
    { Torbox: { token: 123 } }, { Torbox: { token: 'x'.repeat(8193) } }, { Torbox: { extra: true } }]) {
    await assert.rejects(api.saveGlobalMovieSettings({ provider_accounts }), { status: 400 });
  }
});

test('default playback provider must be enabled and persists without exposing credentials', async () => {
  const { api } = fixture();
  await assert.rejects(api.saveGlobalMovieSettings({ default_provider: 'Torbox' }), { status: 400 });
  await api.saveGlobalMovieSettings({ default_provider: 'Torbox', provider_accounts: { Torbox: { enabled: true, token: 'private' } } });
  const settings = await api.readGlobalMovieSettings();
  assert.equal(settings.default_provider, 'Torbox');
  assert.equal(api.publicSettings(settings).default_provider, 'Torbox');
  assert.equal(JSON.stringify(api.publicSettings(settings)).includes('private'), false);
  await assert.rejects(api.saveGlobalMovieSettings({ provider_accounts: { Torbox: { enabled: false } } }), { status: 400 });
  await api.saveGlobalMovieSettings({ default_provider: 'none', provider_accounts: { Torbox: { enabled: false } } });
});

test('global sorting and codec preferences validate while device control remains access only', async () => {
  const { api } = fixture();
  await api.saveGlobalMovieSettings({ primary_sort: 'size', primary_sort_direction: 'asc', min_bitrate_mbps: 10,
    max_bitrate_mbps: 100, auto_select_delay: true, auto_select_delay_seconds: 15, enable_software_codecs: true, prefer_software_codecs: true });
  let settings = await api.readGlobalMovieSettings();
  assert.equal(settings.primary_sort, 'size');
  assert.equal(settings.prefer_software_codecs, true);
  await api.saveGlobalMovieSettings({ enable_software_codecs: false });
  assert.equal((await api.readGlobalMovieSettings()).prefer_software_codecs, false);
  await assert.rejects(api.saveGlobalMovieSettings({ min_bitrate_mbps: 100, max_bitrate_mbps: 20 }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ primary_sort: 'invalid' }), { status: 400 });
  await assert.rejects(api.saveGlobalMovieSettings({ secondary_sort_direction: 'invalid' }), { status: 400 });
  await assert.rejects(api.saveMovieSettings(1, { enabled: true, primary_sort: 'size' }), { status: 400 });
});

test('Live TV and Radio default on, with independent device and legacy partial updates', async () => {
  const { api } = fixture();
  const defaults = await api.readDeviceMovieAccess(1);
  assert.equal(defaults.live_tv_enabled, true);
  assert.equal(defaults.radio_enabled, true);
  await api.saveMovieSettings(1, { live_tv_enabled: false });
  await api.saveMovieSettings(1, { enabled: true });
  let access = await api.readMovieSettings(1);
  assert.equal(access.live_tv_enabled, false);
  assert.equal(access.radio_enabled, true);
  assert.equal(access.enabled, true);
  await api.saveMovieSettings(1, { radio_enabled: false });
  await api.saveMovieSettings(1, { live_tv_enabled: true });
  access = api.publicSettings(await api.readMovieSettings(1));
  assert.equal(access.live_tv_enabled, true);
  assert.equal(access.radio_enabled, false);
  assert.equal((await api.readDeviceMovieAccess(2)).radio_enabled, true);
  for (const input of [{}, { radio_enabled: 'false' }, { live_tv_enabled: 0 }]) {
    await assert.rejects(api.saveMovieSettings(1, input), { status: 400 });
  }
});
