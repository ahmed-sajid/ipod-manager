/**
 * The randomizer fills a budget from a constrained pool. The properties that
 * matter: constraints are hard (nothing outside them ever appears), budgets
 * are never exceeded, and the byte-budget fill doesn't give up at the first
 * song that's too big.
 */
import { describe, it, expect } from 'vitest';
import { filterPool, randomPick } from '../src/main/library/randomize';

const MB = 1024 * 1024;

const song = (
  title: string,
  opts: Partial<{ artist: string; album: string; genre: string; year: number; sizeMB: number }> = {},
) => ({
  path: `C:\\music\\${title}.mp3`,
  title,
  artist: opts.artist,
  album: opts.album,
  genre: opts.genre,
  year: opts.year,
  sizeBytes: (opts.sizeMB ?? 5) * MB,
  key: opts.artist ? `${opts.artist.toLowerCase()}|${title.toLowerCase()}` : null,
});

const POOL = [
  song('Hope', { artist: 'XXXTENTACION', genre: 'Hip-Hop', year: 2018 }),
  song('changes', { artist: 'XXXTENTACION', genre: 'Hip-Hop', year: 2018 }),
  song('enmu', { artist: 'Haze', genre: 'Rock', year: 2020 }),
  song('One More Time', { artist: 'Daft Punk', album: 'Discovery', genre: 'Electronic', year: 2001 }),
  song('Aerodynamic', { artist: 'Daft Punk', album: 'Discovery', genre: 'Electronic', year: 2001 }),
  song('Track 01', {}), // untagged: no artist, no year
];

describe('constraints are hard filters', () => {
  it('artist constraint keeps only that artist', () => {
    const got = filterPool(POOL, { artists: ['daft punk'] });
    expect(got.map((s) => s.title).sort()).toEqual(['Aerodynamic', 'One More Time']);
  });

  it('constraints combine with AND', () => {
    const got = filterPool(POOL, { genres: ['Hip-Hop'], yearMin: 2018, yearMax: 2018 });
    expect(got).toHaveLength(2);
  });

  it('a year range excludes songs with no year -- they cannot prove they match', () => {
    const got = filterPool(POOL, { yearMin: 1990 });
    expect(got.find((s) => s.title === 'Track 01')).toBeUndefined();
  });

  it('no constraints means the whole pool', () => {
    expect(filterPool(POOL, {})).toHaveLength(POOL.length);
  });
});

describe('budget limits', () => {
  const rng = () => 0.42; // fixed, so tests are deterministic

  it('never exceeds the song count', () => {
    expect(randomPick(POOL, { maxSongs: 3 }, rng)).toHaveLength(3);
  });

  it('never exceeds the byte budget', () => {
    const picked = randomPick(POOL, { maxBytes: 12 * MB }, rng);
    const bytes = picked.reduce((a, s) => a + s.sizeBytes, 0);
    expect(bytes).toBeLessThanOrEqual(12 * MB);
    expect(picked.length).toBeGreaterThan(0);
  });

  it('skips an oversized song instead of stopping the fill', () => {
    const pool = [
      { sizeBytes: 100 * MB, title: 'huge' },
      { sizeBytes: 1 * MB, title: 'tiny1' },
      { sizeBytes: 1 * MB, title: 'tiny2' },
    ];
    // rng that keeps original order (never swaps)
    const keepOrder = () => 0.999999;
    const picked = randomPick(pool, { maxBytes: 3 * MB }, keepOrder);
    expect(picked.map((s) => s.title).sort()).toEqual(['tiny1', 'tiny2']);
  });

  it('takes everything when there is no budget', () => {
    expect(randomPick(POOL, {}, rng)).toHaveLength(POOL.length);
  });

  it('does not mutate the pool', () => {
    const before = [...POOL];
    randomPick(POOL, { maxSongs: 2 }, rng);
    expect(POOL).toEqual(before);
  });
});
