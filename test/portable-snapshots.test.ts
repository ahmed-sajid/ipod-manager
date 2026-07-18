/**
 * Snapshots must survive a trip between machines: made on the laptop (which may
 * not even have the audio files), carried as a small .ipodsnap, applied on the
 * desktop that has the music. That only works if songs re-resolve by IDENTITY
 * against the local library rather than by the paths baked in on the other
 * machine — and if a song genuinely isn't on this machine, it's reported so the
 * user knows to download it or move the snapshot, not silently dropped.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveLocally,
  planApply,
  serializeSnapshot,
  parseSnapshotFile,
  InvalidSnapshotFile,
} from '../src/main/library/snapshots';
import type { Snapshot, SnapshotSong } from '../src/main/store';
import type { LocalSong } from '../src/main/library/local';
import type { Track } from '../src/main/library/library';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'portsnap-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function realFile(name: string): string {
  const p = join(dir, name);
  writeFileSync(p, 'x');
  return p;
}

const song = (over: Partial<SnapshotSong> = {}): SnapshotSong => ({
  key: 'xxxtentacion|hope',
  title: 'Hope',
  artist: 'XXXTENTACION',
  album: '?',
  sizeBytes: 4513896,
  ...over,
});

const local = (path: string, over: Partial<LocalSong> = {}): LocalSong => ({
  path,
  sizeBytes: 4513896,
  title: 'Hope',
  artist: 'XXXTENTACION',
  key: 'xxxtentacion|hope',
  ...over,
});

describe('resolveLocally', () => {
  it('uses the stored path when it still exists (same machine)', () => {
    const p = realFile('here.mp3');
    expect(resolveLocally(song({ sourcePath: p }), [])).toBe(p);
  });

  it('re-resolves by artist|title when the stored path is from another machine', () => {
    const here = realFile('HOPE.mp3');
    const s = song({ sourcePath: 'D:\\some\\other\\pc\\XRYP.mp3' }); // nonexistent here
    expect(resolveLocally(s, [local(here)])).toBe(here);
  });

  it('prefers a same-size match when several bitrates share a key', () => {
    const small = realFile('hope-128.mp3');
    const exact = realFile('hope-256.mp3');
    const s = song({ sourcePath: 'X:\\gone.mp3', sizeBytes: 9000 });
    const lib = [local(small, { sizeBytes: 4000 }), local(exact, { sizeBytes: 9000 })];
    expect(resolveLocally(s, lib)).toBe(exact);
  });

  it('matches untagged songs by exact size', () => {
    const here = realFile('track01.m4a');
    const s = song({ key: null, artist: undefined, title: 'Track 01', sizeBytes: 123456, sourcePath: 'X:\\gone' });
    expect(resolveLocally(s, [local(here, { key: null, artist: undefined, sizeBytes: 123456 })])).toBe(here);
  });

  it('returns null when the song is nowhere on this machine', () => {
    const s = song({ sourcePath: 'X:\\gone.mp3' });
    expect(resolveLocally(s, [local(realFile('other.mp3'), { key: 'daftpunk|one more time' })])).toBeNull();
  });
});

describe('planApply on a different machine', () => {
  const snap = (songs: SnapshotSong[]): Snapshot => ({
    id: 's1',
    name: 'Monday',
    createdAt: 0,
    songs,
  });

  it('resolves imported songs against the local library, not the foreign paths', () => {
    const here = realFile('HOPE.mp3');
    const imported = snap([song({ sourcePath: 'D:\\laptop\\XRYP.mp3' })]);
    const plan = planApply(imported, [], [local(here)]);
    expect(plan.missing).toHaveLength(0);
    expect(plan.add).toHaveLength(1);
    expect(plan.add[0].sourcePath).toBe(here);
  });

  it('reports songs that this machine does not have', () => {
    const imported = snap([song({ sourcePath: 'D:\\laptop\\XRYP.mp3' })]);
    const plan = planApply(imported, [], []); // empty library here
    expect(plan.add).toHaveLength(0);
    expect(plan.missing.map((m) => m.title)).toEqual(['Hope']);
  });

  it('still keeps songs already on the device without needing the library', () => {
    const track: Track = { devicePath: '/iPod_Control/Music/F00/XRYP.mp3', title: 'Hope', artist: 'XXXTENTACION', sizeBytes: 4513896 };
    const plan = planApply(snap([song()]), [track], []);
    expect(plan.keep).toHaveLength(1);
    expect(plan.missing).toHaveLength(0);
    expect(plan.add).toHaveLength(0);
  });
});

describe('.ipodsnap file round-trip', () => {
  const snap: Snapshot = {
    id: 'abc',
    name: 'Monday mix',
    createdAt: 1700000000000,
    songs: [song(), song({ key: null, artist: undefined, title: 'Track 01', sizeBytes: 999 })],
  };

  it('serializes and parses back to the same songs', () => {
    const parsed = parseSnapshotFile(serializeSnapshot(snap, 123), 456);
    expect(parsed.name).toBe('Monday mix');
    expect(parsed.songs).toHaveLength(2);
    expect(parsed.songs[0].artist).toBe('XXXTENTACION');
    expect(parsed.songs[1].key).toBeNull();
  });

  it('assigns a fresh id so imports never collide with the source machine', () => {
    const parsed = parseSnapshotFile(serializeSnapshot(snap, 123), 456);
    expect(parsed.id).not.toBe('abc');
  });

  it('rejects non-JSON', () => {
    expect(() => parseSnapshotFile('not json {', 1)).toThrow(InvalidSnapshotFile);
  });

  it('rejects a JSON file that is not a snapshot', () => {
    expect(() => parseSnapshotFile('{"hello":"world"}', 1)).toThrow(InvalidSnapshotFile);
  });

  it('rejects a snapshot from a newer app version', () => {
    const future = JSON.stringify({ format: 'ipod-manager-snapshot', version: 999, snapshot: snap });
    expect(() => parseSnapshotFile(future, 1)).toThrow(/newer version/i);
  });

  it('gives plain-language errors, no stack-trace jargon', () => {
    try {
      parseSnapshotFile('garbage', 1);
    } catch (e) {
      expect((e as Error).message).toMatch(/snapshot/i);
      expect((e as Error).message).not.toMatch(/JSON\.parse|undefined|0x/);
    }
  });
});
