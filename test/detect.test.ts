/**
 * The write gate must let a real device through and turn away anything whose
 * bytes we can't reproduce. The "refuse" cases matter more than the "allow"
 * case: a false allow means writing a guessed format onto someone's music.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyFormat, looksLikeIPod } from '../src/main/device/detect';

const FIXTURE = readFileSync(
  join(__dirname, 'fixtures', 'iTunesSD-shuffle2g-19tracks.bin'),
);

let tmp: string;

/** Build a fake iPod mount whose iTunesSD contains `sd`. */
function fakeIPod(label: string, sd: Buffer | null): string {
  const root = join(tmp, label);
  mkdirSync(join(root, 'iPod_Control', 'iTunes'), { recursive: true });
  mkdirSync(join(root, 'iPod_Control', 'Music', 'F00'), { recursive: true });
  if (sd) writeFileSync(join(root, 'iPod_Control', 'iTunes', 'iTunesSD'), sd);
  return root;
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ipodtest-'));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('recognising an iPod', () => {
  it('accepts a tree with iPod_Control/iTunes', async () => {
    expect(await looksLikeIPod(fakeIPod('real', FIXTURE))).toBe(true);
  });

  it('rejects an ordinary USB stick', async () => {
    const plain = join(tmp, 'usb-stick');
    mkdirSync(join(plain, 'Photos'), { recursive: true });
    expect(await looksLikeIPod(plain)).toBe(false);
  });
});

describe('the write gate', () => {
  it('allows a device whose database we can reproduce byte-for-byte', () => {
    const r = verifyFormat(fakeIPod('good', FIXTURE));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.tracks).toHaveLength(19);
  });

  it('allows an empty but well-formed database', () => {
    const empty = Buffer.alloc(18);
    empty.writeUIntBE(0, 0, 3);
    Buffer.from([0x01, 0x08, 0x00]).copy(empty, 3);
    empty.writeUIntBE(18, 6, 3);
    const r = verifyFormat(fakeIPod('empty', empty));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.tracks).toHaveLength(0);
  });

  it('refuses when there is no database at all', () => {
    const r = verifyFormat(fakeIPod('nodb', null));
    expect(r.ok).toBe(false);
  });

  it('refuses a corrupt database rather than guessing', () => {
    const bad = Buffer.from(FIXTURE);
    bad.writeUIntBE(5, 0, 3); // count no longer matches the file size
    const r = verifyFormat(fakeIPod('corrupt', bad));
    expect(r.ok).toBe(false);
  });

  it('refuses a well-framed variant we cannot reproduce exactly', () => {
    // Same framing, but an unknown constant we would not emit. This models an
    // iPod variant that parses fine yet is NOT one we understand -- exactly the
    // case a product-ID whitelist would wave through.
    const variant = Buffer.from(FIXTURE);
    variant[18 + 0x03] = 0x77; // entry 0: constant 5a a5 01 -> 77 a5 01
    const r = verifyFormat(fakeIPod('variant', variant));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/can't safely rewrite|doesn't understand/i);
  });

  it('gives a plain-language reason, not a stack trace', () => {
    const r = verifyFormat(fakeIPod('nodb2', null));
    if (!r.ok) {
      expect(r.reason).not.toMatch(/iTunesSD|0x|byte|Error:/);
      expect(r.reason.length).toBeGreaterThan(10);
    }
  });
});
