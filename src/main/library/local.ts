/**
 * The local music library: every playable song under the user's source folders
 * (e.g. Downloads + Music), with tags, so the app can show and sort everything
 * without touching the iPod.
 *
 * Tag parsing is the only expensive part, so it's cached to disk keyed by
 * (path, size, mtime) -- a rescan after the first is a directory walk plus
 * parses for only the new/changed files. The cache also stores enriched years
 * (from MusicBrainz), including negative results, so we never re-ask the
 * network about a song it couldn't identify.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { parseFile } from 'music-metadata';
import { PLAYABLE } from '../formats/itunessd';
import { dedupeKey } from './library';

export interface LocalSong {
  path: string;
  sizeBytes: number;
  title: string;
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
  durationSec?: number;
  /** artist|title identity, shared with device dedupe. Null when untagged. */
  key: string | null;
}

interface CacheEntry {
  sizeBytes: number;
  mtimeMs: number;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
  durationSec?: number;
  /** True once MusicBrainz was asked about this song (even if it found nothing). */
  yearLookedUp?: boolean;
  /** True once a DeepSeek sweep asked about this song (even if it learned nothing). */
  sweepDone?: boolean;
}

export interface Facets {
  artists: string[];
  albums: string[];
  genres: string[];
  years: number[];
}

const SKIP_DIRS = new Set(['node_modules', 'iPod_Control', '$RECYCLE.BIN', 'System Volume Information']);

export class LocalLibrary {
  private cachePath: string;
  private cache: Map<string, CacheEntry> = new Map();
  songs: LocalSong[] = [];

  constructor(cachePath: string) {
    this.cachePath = cachePath;
    try {
      if (existsSync(cachePath)) {
        const raw = JSON.parse(readFileSync(cachePath, 'utf8'));
        for (const [k, v] of Object.entries(raw)) this.cache.set(k, v as CacheEntry);
      }
    } catch (e) {
      console.warn('[library] cache unreadable, will re-parse tags:', e);
    }
  }

  private saveCache(): void {
    mkdirSync(dirname(this.cachePath), { recursive: true });
    const tmp = `${this.cachePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.cache)));
    renameSync(tmp, this.cachePath);
  }

  /**
   * Every playable file under `folders`, recursively. No file contents are
   * read, and everything is async -- a source folder on a slow disk (or a
   * network share) must never freeze the app's main process.
   */
  private static async walk(
    folders: string[],
  ): Promise<{ path: string; sizeBytes: number; mtimeMs: number }[]> {
    const out: { path: string; sizeBytes: number; mtimeMs: number }[] = [];
    const stack = [...folders];
    const seen = new Set<string>();
    while (stack.length) {
      const dir = stack.pop()!;
      if (seen.has(dir.toLowerCase())) continue; // overlapping sources
      seen.add(dir.toLowerCase());
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue; // unreadable dir: skip, don't fail the scan
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          stack.push(p);
        } else if (e.isFile() && extname(e.name).slice(1).toLowerCase() in PLAYABLE) {
          try {
            const st = await stat(p);
            out.push({ path: p, sizeBytes: st.size, mtimeMs: st.mtimeMs });
          } catch {
            /* vanished mid-walk */
          }
        }
      }
    }
    return out;
  }

  /**
   * Rescan the source folders. Parses tags only for files the cache hasn't
   * seen at this size+mtime; everything else is served from disk cache.
   */
  async scan(
    folders: string[],
    onProgress?: (done: number, total: number, name: string) => void,
  ): Promise<LocalSong[]> {
    const files = await LocalLibrary.walk(folders);
    const fresh: typeof files = [];
    for (const f of files) {
      const hit = this.cache.get(f.path);
      if (!hit || hit.sizeBytes !== f.sizeBytes || hit.mtimeMs !== f.mtimeMs) fresh.push(f);
    }

    // Parse tags with a small worker pool: tag reading is I/O-bound, so four
    // in flight cut a cold first scan to roughly a quarter of the sequential
    // time without saturating the disk. Map writes are safe -- one event loop.
    let next = 0;
    let done = 0;
    const parseOne = async () => {
      for (;;) {
        const i = next++;
        if (i >= fresh.length) return;
        const f = fresh[i];
        const entry: CacheEntry = { sizeBytes: f.sizeBytes, mtimeMs: f.mtimeMs };
        try {
          const md = await parseFile(f.path, { duration: true });
          entry.title = md.common.title;
          entry.artist = md.common.artist;
          entry.album = md.common.album;
          entry.genre = md.common.genre?.[0];
          entry.year = md.common.year;
          entry.durationSec = md.format.duration;
        } catch (e) {
          console.warn(`[library] could not read tags of ${f.path}:`, e);
        }
        this.cache.set(f.path, entry);
        onProgress?.(++done, fresh.length, basename(f.path));
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, fresh.length) }, parseOne));

    // Drop cache entries for files that no longer exist under any source.
    const live = new Set(files.map((f) => f.path));
    for (const k of this.cache.keys()) if (!live.has(k)) this.cache.delete(k);

    if (fresh.length || this.cache.size !== files.length) this.saveCache();

    this.songs = files.map((f) => {
      const c = this.cache.get(f.path)!;
      return {
        path: f.path,
        sizeBytes: f.sizeBytes,
        title: c.title || basename(f.path, extname(f.path)),
        artist: c.artist,
        album: c.album,
        genre: c.genre,
        year: c.year,
        durationSec: c.durationSec,
        key: dedupeKey(c.artist, c.title),
      };
    });
    onProgress?.(fresh.length, fresh.length, '');
    return this.songs;
  }

  /** Distinct values for filter dropdowns, sorted for display. */
  facets(): Facets {
    const artists = new Set<string>();
    const albums = new Set<string>();
    const genres = new Set<string>();
    const years = new Set<number>();
    for (const s of this.songs) {
      if (s.artist) artists.add(s.artist);
      if (s.album) albums.add(s.album);
      if (s.genre) genres.add(s.genre);
      if (s.year) years.add(s.year);
    }
    const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
    return {
      artists: [...artists].sort(cmp),
      albums: [...albums].sort(cmp),
      genres: [...genres].sort(cmp),
      years: [...years].sort((a, b) => a - b),
    };
  }

  /** Songs that have artist+title but no year -- candidates for enrichment. */
  missingYear(): LocalSong[] {
    return this.songs.filter((s) => !s.year && s.artist && s.title && !this.cache.get(s.path)?.yearLookedUp);
  }

  /** Record an enrichment result (year, or null for "asked, found nothing"). */
  setYear(path: string, year: number | null): void {
    const c = this.cache.get(path);
    if (!c) return;
    c.yearLookedUp = true;
    if (year) c.year = year;
    const s = this.songs.find((x) => x.path === path);
    if (s && year) s.year = year;
  }

  /**
   * Songs a metadata sweep could plausibly complete: something is missing, we
   * haven't asked before, AND the song is identifiable. Title alone is not
   * identification -- eighteen files called "Track 01" would just invite the
   * model to hallucinate -- so we require title plus at least one other clue.
   */
  missingMeta(): LocalSong[] {
    return this.songs.filter((s) => {
      if (this.cache.get(s.path)?.sweepDone) return false;
      const incomplete = !s.artist || !s.album || !s.genre || !s.year;
      const generic = /^track\s*\d+$/i.test(s.title.trim());
      const identifiable = !generic && !!(s.artist || s.album || s.year);
      return incomplete && identifiable;
    });
  }

  /**
   * Apply sweep results. Fills ONLY fields that are empty -- a real tag always
   * outranks an inference -- and marks the song asked-about either way, so a
   * song the model couldn't identify is never asked again.
   */
  applyEnrichment(
    path: string,
    fields: { artist?: string; album?: string; genre?: string; year?: number },
  ): void {
    const c = this.cache.get(path);
    if (!c) return;
    c.sweepDone = true;
    if (!c.artist && fields.artist) c.artist = fields.artist;
    if (!c.album && fields.album) c.album = fields.album;
    if (!c.genre && fields.genre) c.genre = fields.genre;
    if (!c.year && fields.year) c.year = fields.year;

    const s = this.songs.find((x) => x.path === path);
    if (s) {
      if (!s.artist && fields.artist) s.artist = fields.artist;
      if (!s.album && fields.album) s.album = fields.album;
      if (!s.genre && fields.genre) s.genre = fields.genre;
      if (!s.year && fields.year) s.year = fields.year;
      s.key = dedupeKey(s.artist, s.title || undefined) ?? s.key;
    }
  }

  flush(): void {
    this.saveCache();
  }
}
