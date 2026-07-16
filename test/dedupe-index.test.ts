/**
 * The dedupe index must not read audio files.
 *
 * The naive version hashed every track on the device before copying could
 * start. Measured on the real Shuffle: 440 MB at ~20 MB/s = 21.5 s of dead
 * time. statSync over the same 58 files takes 2 ms.
 *
 * These tests pin the property that makes it fast AND correct: byte-identical
 * files must have identical sizes, so a size that matches nothing on the device
 * proves "not a duplicate" without reading anything. Hashing happens only
 * inside a size collision.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Wrap node:fs so we can prove the index never reads a file's CONTENTS.
// (fs is an ESM namespace -- vi.spyOn can't redefine its exports.)
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDedupeIndex } from '../src/main/library/library';
import type { Device } from '../src/main/device/detect';
import type { Track } from '../src/main/library/library';
import { FileType } from '../src/main/formats/itunessd';

let root: string;

function put(folder: string, name: string, bytes: string) {
  const dir = join(root, 'iPod_Control', 'Music', folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
  return { path: `/iPod_Control/Music/${folder}/${name}`, fileType: FileType.MP3 };
}

const device = (tracks: ReturnType<typeof put>[]): Device => ({
  root,
  name: 'iPod',
  writable: true,
  capacityBytes: 0,
  freeBytes: 0,
  tracks,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'idx-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('building the index', () => {
  it('reads no audio file contents at all', () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'aaaa'),
      put('F01', 'BBBB.mp3', 'bbbbbbbb'),
      put('F02', 'CCCC.mp3', 'cc'),
    ];
    // Any content read here means we're back to dragging the whole library
    // over USB before the user sees a single byte copied.
    vi.mocked(readFileSync).mockClear();
    buildDedupeIndex(device(tracks), []);
    expect(vi.mocked(readFileSync)).not.toHaveBeenCalled();
  });

  it('indexes device files by size', () => {
    const tracks = [put('F00', 'AAAA.mp3', 'aaaa'), put('F01', 'BBBB.mp3', 'bbbbbbbb')];
    const idx = buildDedupeIndex(device(tracks), []);
    expect(idx.bySize.get(4)).toHaveLength(1);
    expect(idx.bySize.get(8)).toHaveLength(1);
  });

  it('groups same-size files together, since only those can be identical', () => {
    const tracks = [put('F00', 'AAAA.mp3', 'same'), put('F01', 'BBBB.mp3', 'diff')];
    const idx = buildDedupeIndex(device(tracks), []);
    expect(idx.bySize.get(4)).toHaveLength(2);
  });

  it('starts with no hashes computed -- they are lazy', () => {
    const tracks = [put('F00', 'AAAA.mp3', 'aaaa')];
    expect(buildDedupeIndex(device(tracks), []).hashes.size).toBe(0);
  });

  it('takes tags from the caller rather than re-reading the device', () => {
    const tracks = [put('F00', 'AAAA.mp3', 'aaaa')];
    const known: Track[] = [
      { devicePath: tracks[0].path, title: 'Hope', artist: 'XXXTENTACION', sizeBytes: 4 },
    ];
    const idx = buildDedupeIndex(device(tracks), known);
    expect(idx.keys.has('xxxtentacion|hope')).toBe(true);
  });

  it('survives a track indexed but missing from disk', () => {
    const tracks = [
      put('F00', 'AAAA.mp3', 'aaaa'),
      { path: '/iPod_Control/Music/F00/GONE.mp3', fileType: FileType.MP3 },
    ];
    expect(() => buildDedupeIndex(device(tracks), [])).not.toThrow();
    expect(buildDedupeIndex(device(tracks), []).bySize.size).toBe(1);
  });
});
