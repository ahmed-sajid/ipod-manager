/**
 * Edit > Remove Duplicate Songs cleans up copies that got on before dedupe
 * existed. It proposes deletions, so the dangerous direction is over-matching:
 * every group must keep one copy, no file may be proposed twice, and anything
 * we can't identify must be left alone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Tag lookups are stubbed; the real parser is covered elsewhere. */
const tags = new Map<string, { title?: string; artist?: string }>();
vi.mock('music-metadata', () => ({
  parseFile: async (f: string) => ({
    common: tags.get(f) ?? {},
    format: { duration: 100 },
  }),
}));

const { findDuplicates, listTracks } = await import('../src/main/library/library');
const { FileType } = await import('../src/main/formats/itunessd');
import type { Device } from '../src/main/device/detect';
import type { SDEntry } from '../src/main/formats/itunessd';

let root: string;

function put(
  folder: string,
  name: string,
  bytes: string,
  tag?: { title?: string; artist?: string },
): SDEntry {
  const dir = join(root, 'iPod_Control', 'Music', folder);
  mkdirSync(dir, { recursive: true });
  const local = join(dir, name);
  writeFileSync(local, bytes);
  if (tag) tags.set(local, tag);
  return { path: `/iPod_Control/Music/${folder}/${name}`, fileType: FileType.MP3 };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dupes-'));
  tags.clear();
});

const device = (tracks: SDEntry[]): Device => ({
  root,
  name: 'iPod',
  writable: true,
  capacityBytes: 0,
  freeBytes: 0,
  tracks,
});

describe('byte-identical copies', () => {
  it('groups them and keeps exactly one', async () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'same-bytes', { artist: 'Haze', title: 'enmu' }),
      put('F01', 'BBBB.mp3', 'same-bytes', { artist: 'Haze', title: 'enmu' }),
      put('F02', 'CCCC.mp3', 'same-bytes', { artist: 'Haze', title: 'enmu' }),
    ];
    const groups = await findDuplicates(device(tracks), await listTracks(device(tracks)));
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe('identical');
    expect(groups[0].remove).toHaveLength(2); // 3 copies -> keep 1, drop 2
  });

  it('finds nothing when every file differs', async () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'one', { artist: 'A', title: 'x' }),
      put('F01', 'BBBB.mp3', 'two', { artist: 'B', title: 'y' }),
    ];
    expect(await findDuplicates(device(tracks), await listTracks(device(tracks)))).toHaveLength(0);
  });
});

describe('the same song with different bytes', () => {
  it('matches on artist and title, which hashing alone would miss', async () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'encode-v1--------', { artist: 'XXXTENTACION', title: 'Hope' }),
      put('F01', 'BBBB.mp3', 'encode-v2 totally different', { artist: 'xxxtentacion', title: 'HOPE' }),
    ];
    const groups = await findDuplicates(device(tracks), await listTracks(device(tracks)));
    expect(groups).toHaveLength(1);
    expect(groups[0].kind).toBe('same-song');
    expect(groups[0].remove).toHaveLength(1);
  });
});

describe('not over-matching', () => {
  it('never proposes removing the same file twice', async () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'dup', { artist: 'Haze', title: 'enmu' }),
      put('F01', 'BBBB.mp3', 'dup', { artist: 'Haze', title: 'enmu' }),
      put('F02', 'CCCC.mp3', 'other-bytes', { artist: 'Haze', title: 'enmu' }),
    ];
    const groups = await findDuplicates(device(tracks), await listTracks(device(tracks)));
    const doomed = groups.flatMap((g) => g.remove.map((t) => t.devicePath));
    expect(new Set(doomed).size).toBe(doomed.length);
    // One copy of the song survives everything we propose.
    expect(doomed.length).toBeLessThan(tracks.length);
  });

  it('leaves untagged files alone unless byte-identical', async () => {
    // Mom's CD rip: 18 tracks all "Track NN" with no artist. Different songs.
    const tracks = [
      put('F00', 'AAAA.m4a', 'song-one', { title: 'Track 01' }),
      put('F01', 'BBBB.m4a', 'song-two', { title: 'Track 01' }),
    ];
    expect(await findDuplicates(device(tracks), await listTracks(device(tracks)))).toHaveLength(0);
  });

  it('does not group different songs by the same artist', async () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'a', { artist: 'XXXTENTACION', title: 'Hope' }),
      put('F01', 'BBBB.mp3', 'b', { artist: 'XXXTENTACION', title: 'changes' }),
    ];
    expect(await findDuplicates(device(tracks), await listTracks(device(tracks)))).toHaveLength(0);
  });

  it('keeps a live version separate from a studio version', async () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'studio', { artist: 'Daft Punk', title: 'One More Time' }),
      put('F01', 'BBBB.mp3', 'live', { artist: 'Daft Punk', title: 'One More Time (Live)' }),
    ];
    expect(await findDuplicates(device(tracks), await listTracks(device(tracks)))).toHaveLength(0);
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
