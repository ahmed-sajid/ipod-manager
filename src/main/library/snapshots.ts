/**
 * Snapshots: named iPod configurations you can switch between.
 *
 * "Monday's 140 songs" is a snapshot. Applying one makes the device contain
 * exactly those songs: tracks that match stay put (no copying), tracks that
 * don't belong are removed, and songs that are missing get copied back from
 * the local library.
 *
 * Matching device tracks to snapshot songs uses the same identity rules as
 * dedupe, so the two can never disagree: artist|title key when tagged, exact
 * size for untagged files. Matches CONSUME -- a snapshot wanting one copy of a
 * song keeps one copy, even if the device somehow has two.
 */
import { existsSync } from 'node:fs';
import { Snapshot, SnapshotSong } from '../store';
import { dedupeKey, Track } from './library';
import { LocalSong } from './local';

/** Freeze the device's current contents as a snapshot. */
export function captureSnapshot(
  name: string,
  deviceTracks: Track[],
  library: LocalSong[],
  now: number = Date.now(),
): Snapshot {
  const songs: SnapshotSong[] = deviceTracks.map((t) => {
    const key = dedupeKey(t.artist, t.title);

    // Remember where this song lives locally, so a later apply can copy it
    // back after it's been removed from the device. Prefer a key match with
    // the same size; fall back to size-only for untagged files.
    let source: LocalSong | undefined;
    if (key) {
      const candidates = library.filter((l) => l.key === key);
      source = candidates.find((l) => l.sizeBytes === t.sizeBytes) ?? candidates[0];
    } else {
      source = library.find((l) => !l.key && l.sizeBytes === t.sizeBytes);
    }

    return {
      key,
      title: t.title,
      artist: t.artist,
      album: t.album,
      sizeBytes: t.sizeBytes,
      sourcePath: source?.path,
    };
  });

  return {
    id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    createdAt: now,
    songs,
  };
}

export interface ApplyPlan {
  /** Device tracks that match the snapshot -- untouched. */
  keep: Track[];
  /** Device tracks the snapshot doesn't contain -- to be removed. */
  remove: Track[];
  /** Snapshot songs not on the device, with a local file to copy from. */
  add: (SnapshotSong & { sourcePath: string })[];
  /** Snapshot songs not on the device and nowhere to be found locally. */
  missing: SnapshotSong[];
  addBytes: number;
  removeBytes: number;
}

/**
 * Find a snapshot song's audio file in THIS machine's library.
 *
 * This is what makes snapshots portable. A snapshot made on the laptop records
 * that laptop's file paths, which are meaningless on the desktop. So we resolve
 * by IDENTITY against the local library, not by the stored path:
 *
 *   1. the stored path, if it still exists (same machine -- the fast, exact case)
 *   2. a library song with the same artist|title key (preferring an exact size
 *      match, since the same track can exist at several bitrates)
 *   3. for untagged songs, a library song of the exact same byte size
 *
 * Returns null when the song simply isn't on this machine -- the caller reports
 * it as missing rather than pretending it can be copied.
 */
export function resolveLocally(song: SnapshotSong, library: LocalSong[]): string | null {
  if (song.sourcePath && existsSync(song.sourcePath)) return song.sourcePath;

  if (song.key) {
    const byKey = library.filter((l) => l.key === song.key);
    const exact = byKey.find((l) => l.sizeBytes === song.sizeBytes);
    if (exact) return exact.path;
    if (byKey.length) return byKey[0].path;
  }

  const bySize = library.find((l) => !l.key && l.sizeBytes === song.sizeBytes);
  return bySize ? bySize.path : null;
}

/**
 * Diff a snapshot against what's on the device now.
 * Pure planning -- nothing is touched until the user confirms.
 *
 * `library` lets songs be re-resolved on a different machine (see
 * resolveLocally). Pass [] to fall back to stored paths only.
 */
export function planApply(
  snapshot: Snapshot,
  deviceTracks: Track[],
  library: LocalSong[] = [],
): ApplyPlan {
  // Wanted songs, indexed for consumption.
  const wantByKey = new Map<string, SnapshotSong[]>();
  const wantBySize = new Map<number, SnapshotSong[]>();
  for (const s of snapshot.songs) {
    if (s.key) {
      const l = wantByKey.get(s.key);
      l ? l.push(s) : wantByKey.set(s.key, [s]);
    } else {
      const l = wantBySize.get(s.sizeBytes);
      l ? l.push(s) : wantBySize.set(s.sizeBytes, [s]);
    }
  }

  const keep: Track[] = [];
  const remove: Track[] = [];
  const satisfied = new Set<SnapshotSong>();

  for (const t of deviceTracks) {
    const key = dedupeKey(t.artist, t.title);
    let match: SnapshotSong | undefined;

    if (key) {
      const l = wantByKey.get(key);
      if (l?.length) match = l.shift();
    } else {
      const l = wantBySize.get(t.sizeBytes);
      if (l?.length) match = l.shift();
    }

    if (match) {
      satisfied.add(match);
      keep.push(t);
    } else {
      remove.push(t);
    }
  }

  const add: ApplyPlan['add'] = [];
  const missing: SnapshotSong[] = [];
  for (const s of snapshot.songs) {
    if (satisfied.has(s)) continue;
    const localPath = resolveLocally(s, library);
    if (localPath) {
      add.push({ ...s, sourcePath: localPath });
    } else {
      missing.push(s);
    }
  }

  return {
    keep,
    remove,
    add,
    missing,
    addBytes: add.reduce((a, s) => a + s.sizeBytes, 0),
    removeBytes: remove.reduce((a, t) => a + t.sizeBytes, 0),
  };
}

// ---------------------------------------------------------------------------
// Portable snapshot files (.ipodsnap)
// ---------------------------------------------------------------------------

/**
 * A snapshot is portable BECAUSE it carries only metadata, never audio: a few
 * KB of titles/artists/sizes. Export on the machine that has your iPod, move
 * the little file to the machine that has your music library, import + apply
 * there. Songs re-resolve by identity (resolveLocally), so the paths inside
 * being wrong on the new machine doesn't matter.
 */
const FILE_MAGIC = 'ipod-manager-snapshot';
const FILE_VERSION = 1;

export interface SnapshotFile {
  format: typeof FILE_MAGIC;
  version: number;
  exportedAt: number;
  snapshot: Snapshot;
}

export function serializeSnapshot(snapshot: Snapshot, now: number): string {
  const file: SnapshotFile = {
    format: FILE_MAGIC,
    version: FILE_VERSION,
    exportedAt: now,
    snapshot,
  };
  return JSON.stringify(file, null, 2);
}

export class InvalidSnapshotFile extends Error {}

/**
 * Parse an imported .ipodsnap. Validates shape so a wrong or corrupt file gives
 * a clear message instead of a broken snapshot. Assigns a fresh id (the source
 * machine's id could collide) and re-stamps createdAt, but keeps the name.
 */
export function parseSnapshotFile(text: string, now: number): Snapshot {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new InvalidSnapshotFile("This file isn't a valid snapshot (not readable JSON).");
  }

  const f = data as Partial<SnapshotFile>;
  if (f?.format !== FILE_MAGIC || !f.snapshot || !Array.isArray(f.snapshot.songs)) {
    throw new InvalidSnapshotFile("This file isn't an iPod Manager snapshot.");
  }
  if ((f.version ?? 0) > FILE_VERSION) {
    throw new InvalidSnapshotFile(
      'This snapshot was made by a newer version of iPod Manager. Update the app to open it.',
    );
  }

  // Keep only the fields we trust; drop anything extraneous in the file.
  const songs: SnapshotSong[] = f.snapshot.songs.map((s) => ({
    key: typeof s.key === 'string' ? s.key : null,
    title: String(s.title ?? 'Unknown'),
    artist: s.artist ? String(s.artist) : undefined,
    album: s.album ? String(s.album) : undefined,
    sizeBytes: Number(s.sizeBytes) || 0,
    sourcePath: typeof s.sourcePath === 'string' ? s.sourcePath : undefined,
  }));

  return {
    id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: String(f.snapshot.name ?? 'Imported snapshot'),
    createdAt: now,
    songs,
  };
}
