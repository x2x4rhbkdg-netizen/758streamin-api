const tracks = require('./openGoldbergTracks.json');

const catalogPath = '/v1/music/catalog/open-goldberg.json';
const catalog = {
  version: 1,
  tracks: tracks.map(([number, title, audioUrl, sourceUrl]) => ({
    id: `open-goldberg-${number}`,
    title,
    artist: 'Kimiko Ishizaka',
    album_id: 'open-goldberg-variations',
    album: 'The Open Goldberg Variations',
    album_artist: 'Kimiko Ishizaka',
    album_artwork_url: 'https://upload.wikimedia.org/wikipedia/commons/b/b6/Cover_of_the_Open_Goldberg_Variations.jpg',
    genre: 'Classical',
    track_number: number,
    audio_url: audioUrl,
    source_url: sourceUrl,
    license: 'CC0-1.0',
  })),
};

function publicMusicCatalogUrl(path) {
  const base = new URL(process.env.MUSIC_CATALOG_BASE_URL || 'https://api.758streamin.com');
  if (base.protocol !== 'https:' || base.username || base.password) {
    throw new Error('MUSIC_CATALOG_BASE_URL must use HTTPS without embedded credentials');
  }
  return new URL(path, base).href;
}

const starterMusicCatalogUrl = () => publicMusicCatalogUrl(catalogPath);

function sendStarterMusicCatalog(_req, res) {
  return res.set('Cache-Control', 'public, max-age=3600').json(catalog);
}

module.exports = { catalogPath, publicMusicCatalogUrl, sendStarterMusicCatalog, starterMusicCatalogUrl };
