/**
 * Fill in missing release years via MusicBrainz.
 *
 * Some rips carry no year tag at all. MusicBrainz's free API can usually name
 * one from artist+title, at a hard etiquette limit of ~1 request/second with a
 * meaningful User-Agent. So this is an on-demand, background action with
 * visible progress -- never part of a normal scan -- and every answer
 * (including "no idea") is cached so a song is asked about at most once ever.
 */

export interface YearResult {
  path: string;
  year: number | null;
}

const API = 'https://musicbrainz.org/ws/2/recording';
const USER_AGENT = 'ipod-manager/0.1.0 (personal iPod library tool)';
export const REQUEST_GAP_MS = 1100; // MusicBrainz asks for <=1/sec; stay under

/** Lucene-escape a quoted term. */
function esc(s: string): string {
  return s.replace(/(["\\])/g, '\\$1');
}

/**
 * Ask MusicBrainz for the earliest release year of (artist, title).
 * Returns null for "couldn't identify it" -- a cacheable answer, not an error.
 */
export async function findYear(
  artist: string,
  title: string,
  fetchFn: typeof fetch = fetch,
): Promise<number | null> {
  const query = `artist:"${esc(artist)}" AND recording:"${esc(title)}"`;
  const url = `${API}?query=${encodeURIComponent(query)}&fmt=json&limit=3`;

  const res = await fetchFn(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`MusicBrainz answered ${res.status}`);

  const data = (await res.json()) as {
    recordings?: { 'first-release-date'?: string; score?: number }[];
  };

  // Take the earliest year among strong matches: recordings get re-released,
  // and the user almost certainly means the original.
  let best: number | null = null;
  for (const r of data.recordings ?? []) {
    if ((r.score ?? 0) < 90) continue;
    const m = /^(\d{4})/.exec(r['first-release-date'] ?? '');
    if (!m) continue;
    const y = parseInt(m[1], 10);
    if (best === null || y < best) best = y;
  }
  return best;
}

// ---------------------------------------------------------------------------
// DeepSeek sweep: fill in whatever metadata is missing, from whatever exists
// ---------------------------------------------------------------------------

export interface SweepInput {
  path: string;
  title: string;
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
}

export interface SweepFields {
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
}

const plausibleYear = (y: unknown): y is number =>
  typeof y === 'number' && y >= 1900 && y <= 2030;
const plausibleText = (s: unknown): s is string =>
  typeof s === 'string' && s.trim().length > 0 && s.length <= 200;

/**
 * One batched LLM call fills the gaps for many songs at once: year+album from
 * title+artist, artist from title+year, genre from anything -- straight
 * knowledge lookup. The model is told to answer null rather than guess, and
 * implausible answers are discarded here anyway; a wrong field is worse than
 * a missing one, because it silently corrupts filters and snapshots.
 */
export async function sweepMetadata(
  songs: SweepInput[],
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<Map<string, SweepFields>> {
  const out = new Map<string, SweepFields>();
  const BATCH = 50;

  for (let i = 0; i < songs.length; i += BATCH) {
    const batch = songs.slice(i, i + BATCH);
    const list = batch
      .map((s, j) => {
        const known: string[] = [`title=${JSON.stringify(s.title)}`];
        if (s.artist) known.push(`artist=${JSON.stringify(s.artist)}`);
        if (s.album) known.push(`album=${JSON.stringify(s.album)}`);
        if (s.year) known.push(`year=${s.year}`);
        if (s.genre) known.push(`genre=${JSON.stringify(s.genre)}`);
        const missing = (['artist', 'album', 'genre', 'year'] as const).filter((k) => !s[k]);
        return `${j}. known: ${known.join(', ')} | fill: ${missing.join(', ')}`;
      })
      .join('\n');

    const res = await fetchFn('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You identify commercially released songs and fill in missing metadata. ' +
              'For each numbered song, use the known fields to identify it, then supply ' +
              'ONLY the requested missing fields. Respond with JSON: ' +
              '{"results": {"<index>": {"artist": string|null, "album": string|null, ' +
              '"genre": string|null, "year": number|null}}}. ' +
              'Use null for any field you are not confident about -- a wrong answer is ' +
              'worse than no answer. Genre should be a single broad label like Pop, ' +
              'Rock, Hip-Hop, Electronic, R&B, Country, Jazz, Classical.',
          },
          { role: 'user', content: list },
        ],
      }),
    });
    if (!res.ok) throw new Error(`DeepSeek answered ${res.status}`);

    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    let results: Record<string, Record<string, unknown>> = {};
    try {
      results = JSON.parse(data.choices?.[0]?.message?.content ?? '{}').results ?? {};
    } catch {
      /* malformed answer: whole batch stays unknown */
    }

    for (let j = 0; j < batch.length; j++) {
      const r = results[String(j)];
      if (!r) continue;
      const fields: SweepFields = {};
      if (plausibleText(r.artist)) fields.artist = r.artist.trim();
      if (plausibleText(r.album)) fields.album = r.album.trim();
      if (plausibleText(r.genre)) fields.genre = r.genre.trim();
      if (plausibleYear(r.year)) fields.year = r.year;
      out.set(batch[j].path, fields);
    }
  }
  return out;
}

/**
 * DeepSeek path: one cheap LLM call answers a whole batch, versus one
 * MusicBrainz request per song per second. The tradeoff is hallucination on
 * obscure tracks, so the prompt demands null when unsure and anything outside
 * a sane year range is discarded. Used when a DEEPSEEK_API_KEY is available;
 * MusicBrainz remains the no-key fallback.
 */
export async function findYearsDeepSeek(
  songs: { path: string; artist: string; title: string }[],
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<YearResult[]> {
  const out: YearResult[] = [];
  const BATCH = 80;

  for (let i = 0; i < songs.length; i += BATCH) {
    const batch = songs.slice(i, i + BATCH);
    const list = batch.map((s, j) => `${j}. ${s.artist} — ${s.title}`).join('\n');

    const res = await fetchFn('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You identify the original release year of songs. Respond with JSON: ' +
              '{"years": {"<index>": <year or null>, ...}}. Use null whenever you are ' +
              'not confident -- a wrong year is worse than no year.',
          },
          { role: 'user', content: list },
        ],
      }),
    });
    if (!res.ok) throw new Error(`DeepSeek answered ${res.status}`);

    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    let years: Record<string, number | null> = {};
    try {
      years = JSON.parse(data.choices?.[0]?.message?.content ?? '{}').years ?? {};
    } catch {
      /* malformed answer: treat the whole batch as unknown */
    }

    for (let j = 0; j < batch.length; j++) {
      const y = years[String(j)];
      // Only accept plausible years; an LLM asserting 3024 is noise.
      out.push({
        path: batch[j].path,
        year: typeof y === 'number' && y >= 1900 && y <= 2030 ? y : null,
      });
    }
  }
  return out;
}

/**
 * Enrich a batch, one lookup per song, throttled. Failures (network down,
 * 503) stop the run and report how far it got -- they are NOT cached as
 * "no year", so those songs get asked again next time.
 */
export async function enrichYears(
  songs: { path: string; artist: string; title: string }[],
  onResult: (r: YearResult) => void,
  onProgress?: (done: number, total: number, name: string) => void,
  fetchFn: typeof fetch = fetch,
  gapMs: number = REQUEST_GAP_MS,
): Promise<{ checked: number; found: number }> {
  let checked = 0;
  let found = 0;
  for (const s of songs) {
    onProgress?.(checked, songs.length, s.title);
    const year = await findYear(s.artist, s.title, fetchFn);
    onResult({ path: s.path, year });
    checked++;
    if (year) found++;
    if (checked < songs.length) await new Promise((r) => setTimeout(r, gapMs));
  }
  onProgress?.(checked, songs.length, '');
  return { checked, found };
}
