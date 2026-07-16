/**
 * Adding a song that's already there must be a no-op, whether it's the same
 * file byte-for-byte or the same track re-downloaded with different bytes.
 *
 * The false-positive direction matters just as much: silently refusing to add
 * a song the user asked for is worse than a stray duplicate, so anything we
 * can't confidently identify has to get through.
 */
import { describe, it, expect } from 'vitest';
import { dedupeKey } from '../src/main/library/library';

describe('identifying the same track across different files', () => {
  it('matches the same artist and title', () => {
    expect(dedupeKey('XXXTENTACION', 'Hope')).toBe(dedupeKey('XXXTENTACION', 'Hope'));
  });

  it('ignores case and stray whitespace', () => {
    expect(dedupeKey('  xxxtentacion ', 'HOPE')).toBe(dedupeKey('XXXTENTACION', 'Hope'));
    expect(dedupeKey('Daft   Punk', 'One  More  Time')).toBe(
      dedupeKey('Daft Punk', 'One More Time'),
    );
  });

  it('keeps different songs by the same artist apart', () => {
    expect(dedupeKey('XXXTENTACION', 'Hope')).not.toBe(dedupeKey('XXXTENTACION', 'changes'));
  });

  it('keeps the same title by different artists apart', () => {
    expect(dedupeKey('Haze', 'enmu')).not.toBe(dedupeKey('SEAPOOL', 'enmu'));
  });

  it('handles non-ASCII titles', () => {
    expect(dedupeKey('SEAPOOL', 'サマースクール')).toBe(dedupeKey('SEAPOOL', 'サマースクール'));
    expect(dedupeKey('SEAPOOL', 'サマースクール')).not.toBe(dedupeKey('SEAPOOL', 'スイート Q ラブ'));
  });
});

describe('refusing to guess', () => {
  // An untagged file gets no key, so it is never deduped by metadata -- only a
  // byte-identical hash match can stop it. Otherwise every "Track 01" ripped
  // from a different CD would collide with every other.
  it('gives no key when the artist is missing', () => {
    expect(dedupeKey(undefined, 'Track 01')).toBeNull();
    expect(dedupeKey('', 'Track 01')).toBeNull();
    expect(dedupeKey('   ', 'Track 01')).toBeNull();
  });

  it('gives no key when the title is missing', () => {
    expect(dedupeKey('Some Artist', undefined)).toBeNull();
    expect(dedupeKey('Some Artist', '  ')).toBeNull();
  });

  it('gives no key for a completely untagged file', () => {
    expect(dedupeKey(undefined, undefined)).toBeNull();
  });
});
