/**
 * planFit answers "what will fit?" the moment the file dialog closes, before
 * anything is copied. We can't constrain Explorer's picker -- it's the OS's
 * window and we only learn the selection afterwards -- so this is where the
 * user gets warned instead of being told "5 songs didn't fit" at the end.
 *
 * It's explicitly an estimate: it can't know which picks are duplicates (free,
 * and only discovered while adding), and FAT32 rounds files up to a cluster.
 * So it must err PESSIMISTIC. Promising room that isn't there recreates the
 * exact surprise it exists to prevent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planFit, SPACE_RESERVE_BYTES } from '../src/main/library/library';

let dir: string;
const MB = 1024 * 1024;

/** A file of exactly `mb` megabytes. */
function song(name: string, mb: number): string {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(mb * MB));
  return p;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fit-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('when everything fits', () => {
  it('reports no overflow', () => {
    const files = [song('a.mp3', 5), song('b.mp3', 5)];
    const plan = planFit(files, 100 * MB);
    expect(plan.fits).toHaveLength(2);
    expect(plan.overflow).toHaveLength(0);
    expect(plan.shortfallBytes).toBe(0);
  });
});

describe('when it does not all fit', () => {
  it('splits the selection and says how much more room is needed', () => {
    const files = [song('a.mp3', 10), song('b.mp3', 10), song('c.mp3', 10)];
    // Room for ~2 of 3 once the reserve is taken out.
    const plan = planFit(files, 25 * MB + SPACE_RESERVE_BYTES);
    expect(plan.fits).toHaveLength(2);
    expect(plan.overflow).toHaveLength(1);
    expect(plan.shortfallBytes).toBeGreaterThan(0);
    expect(plan.totalBytes).toBe(30 * MB);
  });

  it('fits nothing when the iPod is full', () => {
    const files = [song('a.mp3', 10)];
    const plan = planFit(files, 0);
    expect(plan.fits).toHaveLength(0);
    expect(plan.overflow).toHaveLength(1);
  });

  it('keeps the reserve rather than filling the volume to the last byte', () => {
    const files = [song('a.mp3', 10)];
    // Exactly 10 MB free: without a reserve this "fits", but leaves no room for
    // iTunesSD or FAT overhead.
    expect(planFit(files, 10 * MB).fits).toHaveLength(0);
    expect(planFit(files, 10 * MB + SPACE_RESERVE_BYTES).fits).toHaveLength(1);
  });
});

describe('the estimate errs pessimistic', () => {
  it('never claims more fits than raw free space allows', () => {
    const files = [song('a.mp3', 4), song('b.mp3', 4), song('c.mp3', 4)];
    const plan = planFit(files, 9 * MB + SPACE_RESERVE_BYTES);
    const claimed = plan.fits.length * 4 * MB;
    expect(claimed).toBeLessThanOrEqual(9 * MB);
  });

  it('preserves the order the user picked', () => {
    const files = [song('a.mp3', 1), song('b.mp3', 1), song('c.mp3', 1)];
    const plan = planFit(files, 100 * MB);
    expect(plan.fits).toEqual(files);
  });

  it('takes later small songs after a big one is rejected', () => {
    // Greedy, not all-or-nothing: a 50 MB track that won't fit shouldn't block
    // the 1 MB track behind it.
    const big = song('big.mp3', 50);
    const small = song('small.mp3', 1);
    const plan = planFit([big, small], 10 * MB + SPACE_RESERVE_BYTES);
    expect(plan.fits).toEqual([small]);
    expect(plan.overflow.map((o) => o.path)).toEqual([big]);
  });
});

describe('bad input', () => {
  it('ignores files that cannot be read rather than throwing', () => {
    const plan = planFit([join(dir, 'ghost.mp3')], 100 * MB);
    expect(plan.fits).toHaveLength(0);
    expect(plan.overflow).toHaveLength(0);
  });

  it('handles an empty selection', () => {
    const plan = planFit([], 100 * MB);
    expect(plan.fits).toHaveLength(0);
    expect(plan.totalBytes).toBe(0);
    expect(plan.shortfallBytes).toBe(0);
  });
});
