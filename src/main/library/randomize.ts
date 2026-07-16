/**
 * "Surprise me": pick a random set of songs under a size/count budget, from a
 * pool narrowed by constraints (artists, albums, genres, year range).
 *
 * Pure and generic -- no filesystem, no device -- so the renderer runs it
 * directly on its already-loaded song list and previews instantly. The RNG is
 * injectable for tests.
 */

export interface RandomConstraints {
  artists?: string[];
  albums?: string[];
  genres?: string[];
  yearMin?: number;
  yearMax?: number;
}

export interface RandomTarget {
  /** Stop after this many songs. */
  maxSongs?: number;
  /** Stop before exceeding this many bytes. */
  maxBytes?: number;
}

interface SongFields {
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
}

const norm = (s: string) => s.trim().toLowerCase();

/** Songs satisfying every constraint. */
export function filterPool<T extends SongFields>(songs: T[], c: RandomConstraints): T[] {
  const artists = c.artists?.length ? new Set(c.artists.map(norm)) : null;
  const albums = c.albums?.length ? new Set(c.albums.map(norm)) : null;
  const genres = c.genres?.length ? new Set(c.genres.map(norm)) : null;

  return songs.filter((s) => {
    if (artists && !(s.artist && artists.has(norm(s.artist)))) return false;
    if (albums && !(s.album && albums.has(norm(s.album)))) return false;
    if (genres && !(s.genre && genres.has(norm(s.genre)))) return false;
    // A year filter excludes songs with no year: they can't prove they match.
    if (c.yearMin !== undefined && !(s.year && s.year >= c.yearMin)) return false;
    if (c.yearMax !== undefined && !(s.year && s.year <= c.yearMax)) return false;
    return true;
  });
}

/**
 * Random subset within the budget. Fisher-Yates order, then greedy take:
 * a song that would burst the byte budget is skipped, later smaller songs
 * still get their chance -- so the fill gets close to the target instead of
 * stopping at the first oversized pick.
 */
export function randomPick<T extends { sizeBytes: number }>(
  pool: T[],
  target: RandomTarget,
  rng: () => number = Math.random,
): T[] {
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const maxSongs = target.maxSongs ?? Infinity;
  const maxBytes = target.maxBytes ?? Infinity;
  const picked: T[] = [];
  let bytes = 0;

  for (const s of shuffled) {
    if (picked.length >= maxSongs) break;
    if (bytes + s.sizeBytes > maxBytes) continue; // too big; try the next one
    picked.push(s);
    bytes += s.sizeBytes;
  }
  return picked;
}
