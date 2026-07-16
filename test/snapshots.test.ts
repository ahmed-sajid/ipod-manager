/**
 * Applying a snapshot removes songs from the device, so the diff has to be
 * provably right. The properties: matching songs stay (no pointless copy),
 * matches consume (want one copy -> keep one copy), untagged songs match by
 * size only, and a song with no local source is reported missing rather than
 * silently dropped.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureSnapshot, planApply } from '../src/main/library/snapshots';
import type { Track } from '../src/main/library/library';
import type { LocalSong } from '../src/main/library/local';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'snap-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A real local file, so existsSync checks in planApply see it. */
function localFile(name: string, sizeBytes: number): string {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(sizeBytes));
  return p;
}

const track = (title: string, artist: string | undefined, sizeBytes: number): Track => ({
  devicePath: `/iPod_Control/Music/F00/${title.slice(0, 4).toUpperCase()}.mp3`,
  title,
  artist,
  sizeBytes,
});

const local = (
  title: string,
  artist: string | undefined,
  sizeBytes: number,
  path: string,
): LocalSong => ({
  path,
  sizeBytes,
  title,
  artist,
  key: artist ? `${artist.trim().toLowerCase()}|${title.trim().toLowerCase()}` : null,
});

describe('capturing the current iPod', () => {
  it('records every track and remembers where it lives locally', () => {
    const src = localFile('hope.mp3', 100);
    const snap = captureSnapshot(
      'Monday',
      [track('Hope', 'XXXTENTACION', 100)],
      [local('Hope', 'XXXTENTACION', 100, src)],
      1700000000000,
    );
    expect(snap.name).toBe('Monday');
    expect(snap.songs).toHaveLength(1);
    expect(snap.songs[0].sourcePath).toBe(src);
  });

  it('matches untagged tracks to local files by exact size', () => {
    const src = localFile('track01.m4a', 4513896);
    const snap = captureSnapshot(
      'rip',
      [track('XRYP', undefined, 4513896)],
      [local('Track 01', undefined, 4513896, src)],
    );
    expect(snap.songs[0].sourcePath).toBe(src);
  });

  it('leaves sourcePath empty when the song exists nowhere locally', () => {
    const snap = captureSnapshot('x', [track('Hope', 'XXXTENTACION', 100)], []);
    expect(snap.songs[0].sourcePath).toBeUndefined();
  });
});

describe('planning an apply', () => {
  it('keeps matching tracks instead of re-copying them', () => {
    const snap = captureSnapshot('s', [track('Hope', 'XXXTENTACION', 100)], []);
    const plan = planApply(snap, [track('Hope', 'XXXTENTACION', 100)]);
    expect(plan.keep).toHaveLength(1);
    expect(plan.remove).toHaveLength(0);
    expect(plan.add).toHaveLength(0);
    expect(plan.missing).toHaveLength(0);
  });

  it('removes tracks the snapshot does not contain', () => {
    const snap = captureSnapshot('s', [track('Hope', 'XXXTENTACION', 100)], []);
    const plan = planApply(snap, [
      track('Hope', 'XXXTENTACION', 100),
      track('enmu', 'Haze', 200),
    ]);
    expect(plan.remove.map((t) => t.title)).toEqual(['enmu']);
    expect(plan.removeBytes).toBe(200);
  });

  it('adds songs that are in the snapshot but not on the device', () => {
    const src = localFile('hope.mp3', 100);
    const snap = captureSnapshot(
      's',
      [track('Hope', 'XXXTENTACION', 100)],
      [local('Hope', 'XXXTENTACION', 100, src)],
    );
    const plan = planApply(snap, []); // device wiped since
    expect(plan.add).toHaveLength(1);
    expect(plan.add[0].sourcePath).toBe(src);
    expect(plan.addBytes).toBe(100);
  });

  it('reports a song as missing when its local file has vanished', () => {
    const src = localFile('hope.mp3', 100);
    const snap = captureSnapshot(
      's',
      [track('Hope', 'XXXTENTACION', 100)],
      [local('Hope', 'XXXTENTACION', 100, src)],
    );
    rmSync(src); // the download got deleted since the snapshot was saved
    const plan = planApply(snap, []);
    expect(plan.add).toHaveLength(0);
    expect(plan.missing.map((m) => m.title)).toEqual(['Hope']);
  });

  it('consumes matches: one wanted copy keeps one device copy', () => {
    const snap = captureSnapshot('s', [track('Hope', 'XXXTENTACION', 100)], []);
    // Device somehow has the song twice.
    const plan = planApply(snap, [
      track('Hope', 'XXXTENTACION', 100),
      track('Hope', 'XXXTENTACION', 100),
    ]);
    expect(plan.keep).toHaveLength(1);
    expect(plan.remove).toHaveLength(1);
  });

  it('matches untagged device tracks by size', () => {
    const snap = captureSnapshot('s', [track('XRYP', undefined, 4513896)], []);
    const plan = planApply(snap, [track('QQQQ', undefined, 4513896)]);
    expect(plan.keep).toHaveLength(1);
    expect(plan.remove).toHaveLength(0);
  });

  it('an empty snapshot empties the device', () => {
    const snap = captureSnapshot('empty', [], []);
    const plan = planApply(snap, [track('Hope', 'XXXTENTACION', 100)]);
    expect(plan.remove).toHaveLength(1);
    expect(plan.keep).toHaveLength(0);
  });
});
