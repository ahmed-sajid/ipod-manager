/**
 * The DeepSeek sweep fills missing metadata by inference, which means its
 * failure mode is confident nonsense. Two defenses under test here:
 * implausible answers are discarded at the parse boundary, and enrichment can
 * only fill EMPTY fields -- a real tag always outranks an inference.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepMetadata } from '../src/main/library/enrich';
import { LocalLibrary } from '../src/main/library/local';

function fakeFetch(results: Record<string, unknown>): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ results }) } }],
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
}

describe('sweepMetadata', () => {
  const song = { path: 'C:\\m\\hope.mp3', title: 'Hope', artist: 'XXXTENTACION' };

  it('returns the fields the model filled', async () => {
    const got = await sweepMetadata(
      [song],
      'key',
      fakeFetch({ '0': { album: '? (Deluxe)', year: 2018, genre: 'Hip-Hop', artist: null } }),
    );
    expect(got.get(song.path)).toEqual({ album: '? (Deluxe)', year: 2018, genre: 'Hip-Hop' });
  });

  it('discards implausible years and junk values', async () => {
    const got = await sweepMetadata(
      [song],
      'key',
      fakeFetch({ '0': { year: 3024, album: '', genre: 'x'.repeat(500), artist: 42 } }),
    );
    expect(got.get(song.path)).toEqual({});
  });

  it('survives a malformed model answer', async () => {
    const bad = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), {
        status: 200,
      })) as unknown as typeof fetch;
    const got = await sweepMetadata([song], 'key', bad);
    expect(got.size).toBe(0);
  });

  it('throws on an API error rather than caching silence', async () => {
    const err = (async () => new Response('', { status: 401 })) as unknown as typeof fetch;
    await expect(sweepMetadata([song], 'key', err)).rejects.toThrow('401');
  });
});

describe('applying enrichment to the library', () => {
  let dir: string;
  let lib: LocalLibrary;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sweep-'));
    writeFileSync(join(dir, 'song.mp3'), 'not really audio');
    lib = new LocalLibrary(join(dir, 'cache.json'));
    await lib.scan([dir]); // tags unreadable -> all fields empty, title from filename
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fills empty fields', () => {
    const p = lib.songs[0].path;
    lib.applyEnrichment(p, { artist: 'Haze', year: 2020 });
    expect(lib.songs[0].artist).toBe('Haze');
    expect(lib.songs[0].year).toBe(2020);
  });

  it('never overwrites a real tag with an inference', () => {
    const p = lib.songs[0].path;
    lib.applyEnrichment(p, { artist: 'Right Artist' });
    // A second sweep answer disagrees; the existing value must win.
    lib.applyEnrichment(p, { artist: 'Wrong Artist', album: 'New Album' });
    expect(lib.songs[0].artist).toBe('Right Artist');
    expect(lib.songs[0].album).toBe('New Album');
  });

  it('marks a song as asked-about even when nothing was learned', () => {
    const p = lib.songs[0].path;
    // Untagged title "song" with no other clues is not identifiable anyway,
    // but the sweepDone flag must stick regardless of outcome.
    lib.applyEnrichment(p, {});
    expect(lib.missingMeta().find((s) => s.path === p)).toBeUndefined();
  });

  it('refuses to nominate unidentifiable songs for a sweep', async () => {
    // "Track 01" with nothing else known: asking would only invite guesses.
    writeFileSync(join(dir, 'Track 01.mp3'), 'x');
    await lib.scan([dir]);
    const generic = lib.missingMeta().filter((s) => /^track\s*\d+$/i.test(s.title));
    expect(generic).toHaveLength(0);
  });
});
