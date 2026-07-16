/**
 * Adding, removing and listing songs. Everything the UI's buttons actually do.
 *
 * Two rules hold throughout:
 *
 *  1. iTunesSD is written atomically (temp file + rename). People unplug things
 *     mid-write; a half-written index is the one way to make a Shuffle look
 *     broken to someone who can't debug it. A rename is atomic on FAT32, so the
 *     device sees either the old list or the new one, never a torn one.
 *
 *  2. Audio files land on disk BEFORE the index that references them is
 *     written, and the index is rewritten BEFORE files are deleted. Ordered so
 *     that an interruption leaves orphaned files (harmless, invisible) rather
 *     than an index pointing at songs that aren't there.
 */

// PERF RULE for this file: anything that moves song-sized bytes (copy, hash,
// backup, delete) must be async. Electron's main process services all IPC and
// native UI; a synchronous 8 MB copy to USB 2.0 freezes the entire app for
// seconds, and a 30-song add froze it for a minute. statSync on single files
// (~1 ms) is fine and deliberately kept.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { copyFile, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { parseFile } from 'music-metadata';
import { buildSD, fileTypeForPath, PLAYABLE, SDEntry } from '../formats/itunessd';
import { Device, CONTROL_DIR } from '../device/detect';

export interface Track {
  /** Device path, e.g. /iPod_Control/Music/F00/XRYP.m4a */
  devicePath: string;
  title: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  sizeBytes: number;
}

export class LibraryError extends Error {}

/**
 * Read tags, or return undefined if this file genuinely has none.
 *
 * Never swallow the failure quietly. A silent catch here once made a total
 * breakage (parseFile was undefined, so EVERY file threw) look exactly like
 * "these songs have no tags" -- every track in the app displayed its random
 * 4-letter device filename and the logs said nothing. If tag reading breaks
 * again, it must be loud.
 */
export interface Tags {
  title?: string;
  artist?: string;
  album?: string;
  durationSec?: number;
}

/**
 * Reading tags off the device means reading from USB 2.0 flash at ~20 MB/s, so
 * we cache by (path, size, mtime). The library only changes when we change it,
 * and a stale entry is impossible: any edit moves size or mtime.
 */
const tagCache = new Map<string, { size: number; mtimeMs: number; tags: Tags }>();

async function readTags(file: string): Promise<Tags> {
  let st: { size: number; mtimeMs: number };
  try {
    st = statSync(file);
  } catch {
    return {};
  }

  const hit = tagCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.tags;

  try {
    const md = await parseFile(file, { duration: true });
    const tags: Tags = {
      title: md.common.title,
      artist: md.common.artist,
      album: md.common.album,
      durationSec: md.format.duration,
    };
    tagCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, tags });
    return tags;
  } catch (e) {
    console.warn(`[tags] could not read ${file}:`, e instanceof Error ? e.message : e);
    return {};
  }
}

function musicDir(device: Device): string {
  return join(device.root, CONTROL_DIR, 'Music');
}

function sdFile(device: Device): string {
  return join(device.root, CONTROL_DIR, 'iTunes', 'iTunesSD');
}

/** "/iPod_Control/Music/F00/X.mp3" -> "<root>\iPod_Control\Music\F00\X.mp3" */
export function toLocalPath(device: Device, devicePath: string): string {
  const rel = devicePath.replace(/^\//, '').split('/');
  return join(device.root, ...rel);
}

/** Rewrite the index atomically. */
async function writeIndex(device: Device, entries: SDEntry[]): Promise<void> {
  const target = sdFile(device);
  const tmp = `${target}.tmp`;
  await writeFile(tmp, buildSD(entries));
  await rename(tmp, target); // atomic on FAT32
}

/**
 * Read what's on the device, enriched with real tags where they exist.
 * Falls back to the filename rather than showing nothing.
 */
export async function listTracks(device: Device): Promise<Track[]> {
  const out: Track[] = [];
  for (const entry of device.tracks) {
    const local = toLocalPath(device, entry.path);
    let sizeBytes = 0;
    try {
      sizeBytes = statSync(local).size;
    } catch {
      continue; // indexed but missing; skip rather than show a ghost row
    }

    const tags = await readTags(local);
    out.push({
      devicePath: entry.path,
      // Fall back to the device filename only when there is genuinely no title.
      // It's a 4-letter scramble like "XRYP" and means nothing to a user, so
      // it should be a last resort, not a symptom.
      title: tags.title || basename(entry.path, extname(entry.path)),
      artist: tags.artist,
      album: tags.album,
      durationSec: tags.durationSec,
      sizeBytes,
    });
  }
  return out;
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** iTunes-style 4-letter name, unique against what's already on the device. */
function freshName(taken: Set<string>, ext: string): string {
  for (let i = 0; i < 10_000; i++) {
    let s = '';
    for (let j = 0; j < 4; j++) {
      s += LETTERS[Math.floor(Math.random() * LETTERS.length)];
    }
    const name = `${s}${ext}`;
    if (!taken.has(name.toUpperCase())) {
      taken.add(name.toUpperCase());
      return name;
    }
  }
  throw new LibraryError('Could not find a free filename on the iPod.');
}

function existingNames(device: Device): Set<string> {
  const taken = new Set<string>();
  const music = musicDir(device);
  if (!existsSync(music)) return taken;
  for (const folder of readdirSync(music)) {
    const dir = join(music, folder);
    try {
      if (!statSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir)) taken.add(f.toUpperCase());
    } catch {
      /* ignore */
    }
  }
  return taken;
}

/** Why a file didn't make it on. Typed so the UI can summarise by category
 *  rather than matching on message text. */
export type SkipCode = 'duplicate' | 'unplayable' | 'no-space' | 'unreadable';

export interface Skipped {
  file: string;
  /** Full source path, so a song skipped for space can be retried later. */
  sourcePath: string;
  sizeBytes: number;
  code: SkipCode;
  reason: string;
  /** Present when tags were read -- lets the waiting list show real names. */
  title?: string;
  artist?: string;
}

/**
 * Headroom we refuse to spend. iTunesSD grows with the library, FAT32 needs
 * slack for directory entries, and filling a flash volume to its last byte is
 * a reliable way to corrupt it. 4 MB is far more than iTunesSD will ever need
 * (558 bytes per track) and costs the user nothing they'd notice.
 */
export const SPACE_RESERVE_BYTES = 4 * 1024 * 1024;

export interface AddProgress {
  done: number;
  total: number;
  name: string;
  /** Space left on the device right now, so the UI can count down live. */
  freeBytes: number;
}

export interface AddResult {
  added: Track[];
  skipped: Skipped[];
}

/**
 * What's already on the device, in the two forms we can match against.
 *
 * Two questions, because "already on it" has two honest answers:
 *
 *   hashes -- byte-identical file. Definitive: it IS the same file.
 *   keys   -- same artist + title. Catches the common real case that hashing
 *             misses: the same song re-downloaded or re-encoded, so different
 *             bytes entirely.
 *
 * Only tagged files get a key. Keying on title alone would collide every
 * untagged file with every other ("Track 01" vs "Track 01"), and keying on
 * filename would collide the 4-letter device scrambles. When we can't identify
 * a file confidently, we let it through -- a stray duplicate is a smaller harm
 * than silently refusing to add a song the user asked for.
 */
export interface DedupeIndex {
  /** Device file size -> local paths of that size. statSync is ~free. */
  bySize: Map<number, string[]>;
  /** local path -> sha256, filled in ONLY when a size actually collides. */
  hashes: Map<string, string>;
  keys: Set<string>;
}

/** Normalised "artist|title", or null when we can't identify the track. */
export function dedupeKey(artist?: string, title?: string): string | null {
  if (!artist?.trim() || !title?.trim()) return null;
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  return `${norm(artist)}|${norm(title)}`;
}

/**
 * Build the index WITHOUT reading a single audio file.
 *
 * The naive version hashed every track on the device, which meant reading the
 * whole library over USB 2.0 at ~20 MB/s before the first byte was copied --
 * measured at 21.5 s for 440 MB. Two observations kill that cost:
 *
 *   1. statSync on all 58 files takes 2 ms. Sizes are free.
 *   2. Byte-identical files necessarily have identical sizes. So a source file
 *      whose size matches nothing on the device CANNOT be a duplicate, and
 *      never needs hashing. Distinct songs almost never share an exact size,
 *      so in practice we hash nothing at all.
 *
 * Hashes are computed lazily, only inside a size collision, and cached.
 *
 * `known` supplies tags the caller has already read (the UI reads them to draw
 * the list). Re-deriving them here would re-read the library a second time.
 */
export function buildDedupeIndex(device: Device, known: Track[]): DedupeIndex {
  const bySize = new Map<number, string[]>();
  for (const entry of device.tracks) {
    const local = toLocalPath(device, entry.path);
    try {
      const { size } = statSync(local);
      const list = bySize.get(size);
      list ? list.push(local) : bySize.set(size, [local]);
    } catch {
      /* indexed but missing -- nothing to match against */
    }
  }

  const keys = new Set<string>();
  for (const t of known) {
    const key = dedupeKey(t.artist, t.title);
    if (key) keys.add(key);
  }

  return { bySize, hashes: new Map(), keys };
}

/** Hash of a device file, computed at most once. */
async function hashOf(index: DedupeIndex, local: string): Promise<string | null> {
  const cached = index.hashes.get(local);
  if (cached) return cached;
  try {
    const h = await sha256(local);
    index.hashes.set(local, h);
    return h;
  } catch {
    return null;
  }
}

/**
 * Is `src` byte-identical to something on the device?
 * Reads nothing unless a size collides -- the common answer is "no", for free.
 */
async function isByteDuplicate(index: DedupeIndex, src: string, size: number): Promise<boolean> {
  const candidates = index.bySize.get(size);
  if (!candidates?.length) return false; // no size match => cannot be identical

  const srcHash = await sha256(src);
  for (const c of candidates) {
    if ((await hashOf(index, c)) === srcHash) return true;
  }
  return false;
}

/**
 * Copy songs onto the device and index them.
 * `onProgress` reports 0..1 so the UI can show something honest.
 */
export interface FitPlan {
  /** Files that should fit, in the order given. */
  fits: string[];
  /** Files that won't, with sizes so we can say how much room is needed. */
  overflow: { path: string; sizeBytes: number }[];
  totalBytes: number;
  freeBytes: number;
  /** How much more space is needed to take everything. */
  shortfallBytes: number;
}

/**
 * Estimate what will fit BEFORE copying anything.
 *
 * Deliberately an estimate, not a promise. It can't know about duplicates
 * (those are free and only discovered while adding), and FAT32 rounds every
 * file up to a cluster. So it errs toward pessimism -- being told "5 didn't
 * fit" after the fact is exactly the surprise this exists to prevent.
 *
 * Cheap: statSync only, no audio is read.
 */
export function planFit(files: string[], freeBytes: number): FitPlan {
  const usable = Math.max(0, freeBytes - SPACE_RESERVE_BYTES);
  const fits: string[] = [];
  const overflow: { path: string; sizeBytes: number }[] = [];
  let totalBytes = 0;
  let remaining = usable;

  for (const f of files) {
    let size: number;
    try {
      size = statSync(f).size;
    } catch {
      continue; // unreadable; addTracks will report it properly
    }
    totalBytes += size;
    if (size <= remaining) {
      fits.push(f);
      remaining -= size;
    } else {
      overflow.push({ path: f, sizeBytes: size });
    }
  }

  const shortfallBytes = overflow.reduce((a, o) => a + o.sizeBytes, 0) - remaining;
  return {
    fits,
    overflow,
    totalBytes,
    freeBytes,
    shortfallBytes: Math.max(0, shortfallBytes),
  };
}

export async function addTracks(
  device: Device,
  files: string[],
  onProgress?: (p: AddProgress) => void,
  known?: Track[],
): Promise<AddResult> {
  if (!device.writable) {
    throw new LibraryError(device.reason ?? 'This iPod cannot be written to.');
  }

  const taken = existingNames(device);
  const entries: SDEntry[] = [...device.tracks];
  const added: Track[] = [];
  const skipped: Skipped[] = [];

  // Built once per Add and kept current as we go, so duplicates WITHIN this
  // batch are caught too -- the same song picked twice, or two copies of it
  // from different folders. Costs a few ms: no audio is read here.
  const index = buildDedupeIndex(device, known ?? (await listTracks(device)));

  let free = device.freeBytes;

  for (let i = 0; i < files.length; i++) {
    const src = files[i];
    onProgress?.({ done: i, total: files.length, name: basename(src), freeBytes: free });

    const ext = extname(src).slice(1).toLowerCase();
    if (!(ext in PLAYABLE)) {
      skipped.push({
        file: basename(src),
        sourcePath: src,
        sizeBytes: 0,
        code: 'unplayable',
        reason: `The iPod can't play .${ext} files. Convert it to MP3 first.`,
      });
      continue;
    }

    let size = 0;
    try {
      size = statSync(src).size;
    } catch {
      skipped.push({
        file: basename(src),
        sourcePath: src,
        sizeBytes: 0,
        code: 'unreadable',
        reason: "Couldn't read this file.",
      });
      continue;
    }

    // Byte-identical to something already on the device? Free unless a size
    // collides, in which case we hash only the colliding files.
    try {
      if (await isByteDuplicate(index, src, size)) {
        skipped.push({
          file: basename(src),
          sourcePath: src,
          sizeBytes: size,
          code: 'duplicate',
          reason: 'Already on your iPod.',
        });
        continue;
      }
    } catch {
      skipped.push({
        file: basename(src),
        sourcePath: src,
        sizeBytes: size,
        code: 'unreadable',
        reason: "Couldn't read this file.",
      });
      continue;
    }

    // Read tags before copying -- we need them to spot a re-encode of a song
    // that's already there, and we reuse them for the track record below.
    const tags = await readTags(src);
    const key = dedupeKey(tags.artist, tags.title);
    if (key && index.keys.has(key)) {
      skipped.push({
        file: basename(src),
        sourcePath: src,
        sizeBytes: size,
        code: 'duplicate',
        reason: `Already on your iPod — ${tags.artist} — ${tags.title}.`,
      });
      continue;
    }

    // Keep a small reserve: the index itself and FAT overhead need room, and
    // filling a FAT32 volume to the last byte is a good way to corrupt it.
    if (size > free - SPACE_RESERVE_BYTES) {
      skipped.push({
        file: basename(src),
        sourcePath: src,
        sizeBytes: size,
        code: 'no-space',
        reason: 'Not enough space left on the iPod.',
        // Carry the tags so the "waiting for space" list can show real names.
        ...(tags.title ? { title: tags.title, artist: tags.artist } : {}),
      });
      continue;
    }

    // Spread across F00.. like iTunes does; keeps directories small.
    const folder = `F${String(added.length % 20).padStart(2, '0')}`;
    const dir = join(musicDir(device), folder);
    mkdirSync(dir, { recursive: true });

    const name = freshName(taken, extname(src).toLowerCase());
    const dest = join(dir, name);

    // File first, index second: an interruption orphans a file rather than
    // leaving the index pointing at nothing.
    await copyFile(src, dest);

    const devicePath = `/${CONTROL_DIR}/Music/${folder}/${name}`;
    entries.push({ path: devicePath, fileType: fileTypeForPath(devicePath) });
    free -= size;

    // Keep the index current so a later file in THIS batch matches against it.
    const sizeList = index.bySize.get(size);
    sizeList ? sizeList.push(dest) : index.bySize.set(size, [dest]);
    if (key) index.keys.add(key);

    added.push({
      devicePath,
      // Fall back to the source filename, which the user recognises -- never
      // the 4-letter device scramble.
      title: tags.title || basename(src, extname(src)),
      artist: tags.artist,
      album: tags.album,
      durationSec: tags.durationSec,
      sizeBytes: size,
    });
  }

  await writeIndex(device, entries);
  device.tracks = entries;
  onProgress?.({ done: files.length, total: files.length, name: '', freeBytes: free });
  return { added, skipped };
}

export interface DuplicateGroup {
  /** The copy we keep -- the earliest one in the iPod's own order. */
  keep: Track;
  /** The copies we'd remove. */
  remove: Track[];
  /** identical = byte-for-byte; same-song = same artist+title, different bytes. */
  kind: 'identical' | 'same-song';
}

/**
 * Find songs already on the device more than once.
 *
 * Matches the rules used when adding, so the two agree: byte-identical files
 * first, then same artist+title among whatever survives. A track can only land
 * in one group -- hash groups are resolved before metadata groups, so we never
 * propose removing the same file twice.
 *
 * Untagged files are only ever matched by hash, for the same reason as on add:
 * eighteen tracks called "Track 01" from different CDs are not duplicates.
 */
export async function findDuplicates(
  device: Device,
  known?: Track[],
): Promise<DuplicateGroup[]> {
  const tracks = known ?? (await listTracks(device));

  // Only files sharing an exact size can be byte-identical, and sizes are free.
  // So hash inside size groups only -- on a library of distinct songs that's
  // nothing at all, instead of reading 440 MB over USB.
  const bySize = new Map<number, Track[]>();
  for (const t of tracks) {
    let size: number;
    try {
      size = statSync(toLocalPath(device, t.devicePath)).size;
    } catch {
      continue;
    }
    const list = bySize.get(size);
    list ? list.push(t) : bySize.set(size, [t]);
  }

  const hashes = new Map<string, string>();
  for (const list of bySize.values()) {
    if (list.length < 2) continue; // unique size => cannot have a twin
    for (const t of list) {
      try {
        hashes.set(t.devicePath, await sha256(toLocalPath(device, t.devicePath)));
      } catch {
        /* unreadable: can't match it, leave it alone */
      }
    }
  }

  const groups: DuplicateGroup[] = [];
  const claimed = new Set<string>();

  // Byte-identical copies.
  const byHash = new Map<string, Track[]>();
  for (const t of tracks) {
    const h = hashes.get(t.devicePath);
    if (!h) continue;
    const list = byHash.get(h);
    list ? list.push(t) : byHash.set(h, [t]);
  }
  for (const list of byHash.values()) {
    if (list.length < 2) continue;
    groups.push({ keep: list[0], remove: list.slice(1), kind: 'identical' });
    for (const t of list.slice(1)) claimed.add(t.devicePath);
    claimed.add(list[0].devicePath);
  }

  // Same song, different bytes -- only among tracks not already grouped.
  const byKey = new Map<string, Track[]>();
  for (const t of tracks) {
    if (claimed.has(t.devicePath)) continue;
    const key = dedupeKey(t.artist, t.title);
    if (!key) continue; // unidentifiable: never guess
    const list = byKey.get(key);
    list ? list.push(t) : byKey.set(key, [t]);
  }
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    groups.push({ keep: list[0], remove: list.slice(1), kind: 'same-song' });
  }

  return groups;
}

/** Remove songs: index first, then the files it no longer references. */
export async function removeTracks(device: Device, devicePaths: string[]): Promise<void> {
  if (!device.writable) {
    throw new LibraryError(device.reason ?? 'This iPod cannot be written to.');
  }

  const drop = new Set(devicePaths);
  const keep = device.tracks.filter((e) => !drop.has(e.path));

  await writeIndex(device, keep);
  device.tracks = keep;

  for (const p of drop) {
    try {
      await rm(toLocalPath(device, p), { force: true });
    } catch {
      /* already gone; the index is what matters */
    }
  }
}

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

/**
 * Copy the whole library off before we ever write to a device.
 * This is what makes every later mistake survivable for someone who has no
 * other copy of their music.
 */
export async function backupLibrary(device: Device, destDir: string): Promise<number> {
  mkdirSync(destDir, { recursive: true });
  const dbDir = join(destDir, '_ipod_db_backup');
  mkdirSync(dbDir, { recursive: true });

  const iTunes = join(device.root, CONTROL_DIR, 'iTunes');
  for (const f of readdirSync(iTunes)) {
    try {
      const s = join(iTunes, f);
      if (statSync(s).isFile()) await copyFile(s, join(dbDir, f));
    } catch {
      /* skip unreadable */
    }
  }

  const tracks = await listTracks(device);
  let copied = 0;
  for (const t of tracks) {
    const src = toLocalPath(device, t.devicePath);
    const safe = `${t.artist ? `${t.artist} - ` : ''}${t.title}`.replace(/[<>:"/\\|?*]/g, '');
    const dest = join(destDir, `${safe}${extname(t.devicePath)}`);
    await copyFile(src, dest);
    if ((await sha256(src)) !== (await sha256(dest))) {
      throw new LibraryError(`Backup of "${t.title}" did not verify. Stopping.`);
    }
    copied++;
  }
  return copied;
}
