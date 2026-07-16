/**
 * iTunesSD -- the database an iPod Shuffle's firmware actually plays from.
 *
 * A track absent from this file does not exist as far as the device is
 * concerned, no matter what sits on the FAT filesystem. Conversely the
 * firmware trusts this file over iTunesDB: verified on real hardware by
 * writing a 1-track iTunesSD while iTunesDB still claimed 19, and the device
 * played exactly one song.
 *
 * Layout, read off real bytes and locked in by a byte-exact round-trip test
 * against a genuine Apple-written file (test/fixtures):
 *
 *   header, 18 bytes
 *     0x00  3  track count, BIG-endian
 *     0x03  3  constant 01 08 00
 *     0x06  3  header length, BIG-endian (18)
 *     0x09  9  zero
 *
 *   entry, 558 bytes each
 *     0x00    3  entry length, BIG-endian (558)
 *     0x03    3  constant 5a a5 01
 *     0x1d    1  filetype: 1=MP3, 2=AAC, 4=WAV
 *     0x1f    1  constant 02
 *     0x20  522  path, UTF-16 BIG-endian, NUL-padded
 *                e.g. /iPod_Control/Music/F00/XRYP.m4a
 *     0x22b   1  constant 01
 *
 * ENDIANNESS TRAP: paths here are UTF-16 BIG-endian, while every string in
 * iTunesDB is UTF-16 LITTLE-endian. Same device, two byte orders. Decoding
 * this file as LE yields silent garbage, not an error.
 */

export const HEADER_LEN = 18;
export const ENTRY_LEN = 558;
export const PATH_OFFSET = 0x20;
export const PATH_MAX_BYTES = 522;

export enum FileType {
  MP3 = 1,
  AAC = 2,
  WAV = 4,
}

/** Extensions the Shuffle hardware can actually decode. */
export const PLAYABLE: Record<string, FileType> = {
  mp3: FileType.MP3,
  m4a: FileType.AAC,
  m4b: FileType.AAC,
  aac: FileType.AAC,
  wav: FileType.WAV,
};

export interface SDEntry {
  /** Device-absolute POSIX path, e.g. /iPod_Control/Music/F00/XRYP.m4a */
  path: string;
  fileType: FileType;
}

export class BadSD extends Error {}

export function fileTypeForPath(path: string): FileType {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const t = PLAYABLE[ext];
  if (t === undefined) {
    throw new BadSD(`the Shuffle cannot play .${ext} files (${path})`);
  }
  return t;
}

function readU24BE(buf: Buffer, off: number): number {
  return buf.readUIntBE(off, 3);
}

/** Encode a JS string as UTF-16BE. Node gives us LE, so swap each pair. */
function encodeUtf16BE(s: string): Buffer {
  const le = Buffer.from(s, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1];
    be[i + 1] = le[i];
  }
  return be;
}

function decodeUtf16BE(buf: Buffer): string {
  const le = Buffer.alloc(buf.length);
  for (let i = 0; i < buf.length; i += 2) {
    le[i] = buf[i + 1];
    le[i + 1] = buf[i];
  }
  return le.toString('utf16le');
}

export function buildEntry(entry: SDEntry): Buffer {
  const encoded = encodeUtf16BE(entry.path);
  if (encoded.length > PATH_MAX_BYTES) {
    throw new BadSD(
      `path too long for iTunesSD (${encoded.length} > ${PATH_MAX_BYTES}): ${entry.path}`,
    );
  }

  const e = Buffer.alloc(ENTRY_LEN);
  e.writeUIntBE(ENTRY_LEN, 0, 3);
  Buffer.from([0x5a, 0xa5, 0x01]).copy(e, 3);
  e[0x1d] = entry.fileType;
  e[0x1f] = 0x02;
  encoded.copy(e, PATH_OFFSET);
  e[0x22b] = 0x01;
  return e;
}

export function buildSD(entries: SDEntry[]): Buffer {
  const header = Buffer.alloc(HEADER_LEN);
  header.writeUIntBE(entries.length, 0, 3);
  Buffer.from([0x01, 0x08, 0x00]).copy(header, 3);
  header.writeUIntBE(HEADER_LEN, 6, 3);
  return Buffer.concat([header, ...entries.map(buildEntry)]);
}

export function parseSD(data: Buffer): SDEntry[] {
  if (data.length < HEADER_LEN) {
    throw new BadSD(`iTunesSD is only ${data.length} bytes; too short to be valid`);
  }

  const count = readU24BE(data, 0);
  const headerLen = readU24BE(data, 6);
  const expected = headerLen + count * ENTRY_LEN;
  if (expected !== data.length) {
    throw new BadSD(
      `iTunesSD framing mismatch: header claims ${count} tracks ` +
        `(=${expected} bytes) but file is ${data.length}`,
    );
  }

  const out: SDEntry[] = [];
  for (let i = 0; i < count; i++) {
    const at = headerLen + i * ENTRY_LEN;
    const e = data.subarray(at, at + ENTRY_LEN);
    if (readU24BE(e, 0) !== ENTRY_LEN) {
      throw new BadSD(`iTunesSD entry ${i} has a bad length prefix`);
    }
    const path = decodeUtf16BE(
      e.subarray(PATH_OFFSET, PATH_OFFSET + PATH_MAX_BYTES),
    ).replace(/\0+$/, '');
    out.push({ path, fileType: e[0x1d] });
  }
  return out;
}
