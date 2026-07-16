/**
 * Browser harness for the renderer.
 *
 * The UI normally talks to Electron over `window.ipod`. This fakes that layer
 * so the real components can be driven by Playwright in a plain browser, and
 * feeds them HOSTILE content on purpose: placeholder-perfect data hides every
 * layout failure, and the failures we shipped came from real libraries
 * (2000+ songs, very long album names, missing fields, non-ASCII titles).
 *
 * State is chosen by URL query so the viewport battery can hit each screen:
 *   ?tab=library|ipod|snapshots|settings
 *   &songs=N   &device=ready|empty|wedged|unsupported|mounting|readonly
 *   &pending=N &snaps=N &busy=1
 */

const q = new URLSearchParams(location.search);
const num = (k: string, d: number) => {
  const v = q.get(k);
  return v === null ? d : parseInt(v, 10) || 0;
};

// --- hostile strings, each modelled on something real -----------------------

/** A real album name from the test library -- long, and the suspected cause of
 *  the <select> width explosion (a select sizes to its widest option). */
const LONG_ALBUM = 'On The Floor (Feat. Pitbull) - Single [Deluxe Remastered Anniversary Edition]';
/** No spaces at all: nothing for the browser to wrap on. */
const UNBREAKABLE = 'Rindfleischetikettierungsueberwachungsaufgabenuebertragungsgesetz';
/** A long natural sentence, as some track titles genuinely are. */
const LONG_SENTENCE =
  'I Never Meant To Cause You Any Sorrow, I Never Meant To Cause You Any Pain (Extended Live Version)';

const ARTISTS = [
  'XXXTENTACION', 'Juice WRLD', 'Clairo', 'Daft Punk', 'SEAPOOL', 'Haze',
  'Lil Tecca', 'Baby Keem', 'Kid Travis', 'Cochise', 'Laufey', 'Cö shu Nie',
  'Coco & Clair Clair', 'Jennifer Lopez',
  'A Very Long Artist Name That Someone Actually Used On Bandcamp Once',
];
const ALBUMS = [
  '? (Deluxe)', 'Immunity', 'Discovery', 'Flos Ex Machina', 'diary 001',
  "NO ONE'S NICE TO ME", 'スイート Q ラブ', LONG_ALBUM, 'Sexy',
];
const GENRES = ['Hip-Hop', 'Rock', 'Electronic', 'Pop', 'R&B', 'Alternative', 'Jazz'];
const TITLES = [
  'Hope', 'changes', 'Softly', 'Pretty Girl', 'Flaming Hot Cheetos', 'undress me',
  'YAKUZA TIES', 'Love Me', 'サマースクール', 'HEARTEATER', 'Falling Behind', '16',
];

function song(i: number) {
  // Seed the nasty ones early so they're visible in the first viewport.
  if (i === 0) {
    return {
      path: `C:\\Users\\Ahmed\\Downloads\\${UNBREAKABLE}.mp3`,
      title: UNBREAKABLE,
      artist: ARTISTS[14],
      album: LONG_ALBUM,
      genre: 'Hip-Hop',
      year: 2018,
      durationSec: 231,
      sizeBytes: 8_600_000,
      key: 'k0',
      onDevice: true,
    };
  }
  if (i === 1) {
    return {
      path: 'C:\\Users\\Ahmed\\Downloads\\long.mp3',
      title: LONG_SENTENCE,
      artist: 'Joni Mitchell',
      album: LONG_ALBUM,
      genre: 'Folk',
      year: 1971,
      durationSec: 402,
      sizeBytes: 12_000_000,
      key: 'k1',
      onDevice: false,
    };
  }
  // An untagged file: every optional field missing, like a bad CD rip.
  if (i === 2) {
    return {
      path: 'C:\\Users\\Ahmed\\Music\\Track 01.m4a',
      title: 'Track 01',
      artist: undefined,
      album: undefined,
      genre: undefined,
      year: undefined,
      durationSec: 245,
      sizeBytes: 8_317_964,
      key: null,
      onDevice: false,
    };
  }
  return {
    path: `C:\\Users\\Ahmed\\Downloads\\song-${i}.mp3`,
    title: TITLES[i % TITLES.length],
    artist: ARTISTS[i % ARTISTS.length],
    album: ALBUMS[i % ALBUMS.length],
    genre: GENRES[i % GENRES.length],
    year: 2000 + (i % 25),
    durationSec: 90 + (i % 240),
    sizeBytes: 3_000_000 + (i % 9) * 1_000_000,
    key: `k${i}`,
    onDevice: i % 7 === 0,
  };
}

const SONG_COUNT = num('songs', 2120);
const songs = Array.from({ length: SONG_COUNT }, (_, i) => song(i));

const uniq = <T,>(xs: T[]) => [...new Set(xs)];
const facets = {
  artists: uniq(songs.map((s) => s.artist).filter(Boolean) as string[]).sort(),
  albums: uniq(songs.map((s) => s.album).filter(Boolean) as string[]).sort(),
  genres: uniq(songs.map((s) => s.genre).filter(Boolean) as string[]).sort(),
  years: uniq(songs.map((s) => s.year).filter(Boolean) as number[]).sort(),
};

const deviceMode = q.get('device') ?? 'ready';

const tracks = songs.slice(0, Math.min(39, songs.length)).map((s, i) => ({
  devicePath: `/iPod_Control/Music/F0${i % 3}/AAA${i}.mp3`,
  title: s.title,
  artist: s.artist,
  album: s.album,
  durationSec: s.durationSec,
  sizeBytes: s.sizeBytes,
}));

function deviceStatus() {
  switch (deviceMode) {
    case 'empty':
      return { kind: 'empty' };
    case 'wedged':
      return {
        kind: 'wedged',
        title: 'Your iPod needs to be reconnected',
        detail:
          "Windows has it in a state where it can't be opened. Unplug it, wait a few seconds, " +
          'then plug it back in — a different USB port works best. This normally happens right ' +
          'after ejecting.',
      };
    case 'unsupported':
      return {
        kind: 'unsupported',
        title: "iPod Shuffle (3rd/4th generation) isn't supported yet",
        detail:
          'This app can only manage iPods whose music list it has been proven to write correctly. ' +
          'Support is added one model at a time, tested on a real device.',
      };
    case 'mounting':
      return {
        kind: 'mounting',
        title: 'iPod Shuffle (2nd generation) is connecting…',
        detail: 'Give it a moment. If nothing happens, unplug it and plug it back in.',
      };
    case 'readonly':
      return {
        kind: 'ready',
        name: "MOM'S SHUFF",
        root: 'D:\\',
        writable: false,
        reason: "This iPod's music list is a variant this app can't safely rewrite yet.",
        capacityBytes: 1_013_964_800,
        freeBytes: 718_000_000,
        tracks,
      };
    default:
      return {
        kind: 'ready',
        name: "MOM'S SHUFF",
        root: 'D:\\',
        writable: true,
        modelName: 'iPod Shuffle (2nd generation)',
        capacityBytes: 1_013_964_800,
        freeBytes: 718_000_000,
        tracks: SONG_COUNT === 0 ? [] : tracks,
      };
  }
}

const pendingCount = num('pending', 0);
const snapCount = num('snaps', 3);

const snapshots = Array.from({ length: snapCount }, (_, i) => ({
  id: `s${i}`,
  name:
    i === 0
      ? 'Monday mix'
      : i === 1
        ? UNBREAKABLE
        : 'A snapshot with a deliberately long human-written name for testing wrap behaviour',
  createdAt: Date.UTC(2026, 6, 10 + i),
  songCount: 140 - i * 7,
  totalBytes: 640_000_000 - i * 40_000_000,
}));

const noop = () => () => {};

(window as unknown as { ipod: unknown }).ipod = {
  getDevice: async () => deviceStatus(),
  addSongs: async () => ({ added: [], skipped: [] }),
  removeSongs: async () => ({ ok: true }),
  backup: async () => ({ copied: 0 }),
  getPending: async () => ({
    songs: Array.from({ length: pendingCount }, (_, i) => ({
      sourcePath: `C:\\x\\${i}.mp3`,
      file: `${i}.mp3`,
      title: i === 0 ? LONG_SENTENCE : `Waiting song ${i}`,
      artist: i === 0 ? ARTISTS[14] : 'Some Artist',
      sizeBytes: 8_000_000,
    })),
    neededBytes: pendingCount * 8_000_000,
    freeBytes: 718_000_000,
    shortfallBytes: pendingCount ? 43_000_000 : 0,
  }),
  addPending: async () => ({ added: [], skipped: [] }),
  clearPending: async () => ({ ok: true }),
  onPendingChanged: noop,
  onDeviceChanged: noop,
  onProgress: noop,
  onBusy: (cb: (m: string | null) => void) => {
    if (q.get('busy')) setTimeout(() => cb('Looking for duplicates…'), 0);
    return () => {};
  },
  getSources: async () => (SONG_COUNT ? ['C:\\Users\\Ahmed\\Downloads', 'C:\\Users\\Ahmed\\Music'] : []),
  addSource: async () => ['C:\\Users\\Ahmed\\Downloads'],
  removeSource: async () => [],
  scanLibrary: async () => ({ songs, facets }),
  getLibrary: async () => ({ songs, facets, enrichMode: 'deepseek', enrichable: 361 }),
  enrich: async () => ({ checked: 0, filled: 0 }),
  addPaths: async () => ({ added: [], skipped: [] }),
  replaceWith: async () => ({ added: [], skipped: [] }),
  listSnapshots: async () => snapshots,
  saveCurrentSnapshot: async () => snapshots,
  saveSnapshotFromPaths: async () => snapshots,
  deleteSnapshot: async () => snapshots,
  planSnapshot: async () => ({
    keep: 132,
    remove: 8,
    add: 14,
    missing: [LONG_SENTENCE, 'Another missing song'],
    addBytes: 112_000_000,
    removeBytes: 64_000_000,
  }),
  applySnapshot: async () => ({ kept: 132, removed: 8, added: 14, skipped: 0, missing: [] }),
  getSettings: async () => ({
    deepseekKeySet: true,
    encryptionAvailable: true,
    logPath: 'C:\\Users\\Ahmed\\AppData\\Roaming\\ipod-manager\\ipod-manager.log',
  }),
  setDeepseekKey: async () => ({ deepseekKeySet: true }),
  showLogs: async () => {},
};

export const initialTab = (q.get('tab') ?? 'ipod') as 'ipod' | 'library' | 'snapshots' | 'settings';
