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
 * Diff a snapshot against what's on the device now.
 * Pure planning -- nothing is touched until the user confirms.
 */
export function planApply(snapshot: Snapshot, deviceTracks: Track[]): ApplyPlan {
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
    if (s.sourcePath && existsSync(s.sourcePath)) {
      add.push({ ...s, sourcePath: s.sourcePath });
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
