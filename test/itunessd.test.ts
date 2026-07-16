/**
 * The fixture is a real iTunesSD written by Apple's own software, pulled off an
 * iPod Shuffle (2nd-gen style, 19 tracks). It is the oracle: if we can
 * reproduce it byte-for-byte from parsed data, we understand the format. If
 * this test ever goes red, the writer is wrong and must not touch a device.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseSD,
  buildSD,
  buildEntry,
  fileTypeForPath,
  FileType,
  BadSD,
  ENTRY_LEN,
  HEADER_LEN,
} from '../src/main/formats/itunessd';

const FIXTURE = join(__dirname, 'fixtures', 'iTunesSD-shuffle2g-19tracks.bin');
const original = readFileSync(FIXTURE);

describe('iTunesSD round-trip against genuine Apple bytes', () => {
  it('parses the real file', () => {
    const entries = parseSD(original);
    expect(entries).toHaveLength(19);
    expect(original.length).toBe(HEADER_LEN + 19 * ENTRY_LEN); // 10620
  });

  it('rebuilds the real file byte-for-byte', () => {
    const rebuilt = buildSD(parseSD(original));
    expect(rebuilt.length).toBe(original.length);
    expect(rebuilt.equals(original)).toBe(true);
  });

  it('reads paths as UTF-16BE, not LE', () => {
    const entries = parseSD(original);
    // Decoding this file as UTF-16LE yields garbage rather than throwing,
    // so assert on real content to catch a byte-order regression.
    expect(entries[0].path).toBe('/iPod_Control/Music/F01/JLFO.mp3');
    for (const e of entries) {
      expect(e.path).toMatch(/^\/iPod_Control\/Music\/F\d{2}\/[A-Z]{4}\.(mp3|m4a)$/);
    }
  });

  it('assigns filetype 1 to MP3 and 2 to AAC, matching every original entry', () => {
    for (const e of parseSD(original)) {
      const ext = e.path.split('.').pop()!.toLowerCase();
      expect(e.fileType).toBe(ext === 'mp3' ? FileType.MP3 : FileType.AAC);
    }
  });
});

describe('writing', () => {
  it('emits an 18-byte header-only file for an empty library', () => {
    const sd = buildSD([]);
    expect(sd.length).toBe(HEADER_LEN);
    expect(sd.readUIntBE(0, 3)).toBe(0);
    expect(parseSD(sd)).toEqual([]);
  });

  it('round-trips a single synthetic entry', () => {
    const one = [{ path: '/iPod_Control/Music/F00/AAAA.mp3', fileType: FileType.MP3 }];
    expect(parseSD(buildSD(one))).toEqual(one);
  });

  it('rejects a path too long for the fixed 522-byte field', () => {
    const long = '/iPod_Control/Music/F00/' + 'x'.repeat(300) + '.mp3';
    expect(() => buildEntry({ path: long, fileType: FileType.MP3 })).toThrow(BadSD);
  });

  it('rejects formats the hardware cannot decode', () => {
    expect(() => fileTypeForPath('/x/song.flac')).toThrow(BadSD);
    expect(() => fileTypeForPath('/x/song.ogg')).toThrow(BadSD);
    expect(fileTypeForPath('/x/song.M4A')).toBe(FileType.AAC);
  });
});

describe('parsing rejects corruption instead of guessing', () => {
  it('throws when the count disagrees with the file size', () => {
    const bad = Buffer.from(original);
    bad.writeUIntBE(18, 0, 3); // claim 18 tracks in a 19-track file
    expect(() => parseSD(bad)).toThrow(BadSD);
  });

  it('throws on a truncated file', () => {
    expect(() => parseSD(original.subarray(0, 500))).toThrow(BadSD);
  });

  it('throws on a bad entry length prefix', () => {
    const bad = Buffer.from(original);
    bad.writeUIntBE(999, HEADER_LEN, 3);
    expect(() => parseSD(bad)).toThrow(BadSD);
  });
});
