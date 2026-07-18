/**
 * The Library tab: every song under the user's source folders, sortable and
 * filterable by metadata, with selection -> iPod, and the randomizer.
 *
 * The filters double as the randomizer's constraints: narrow the table to
 * "Pop, 2010-2015", and "Surprise me" draws from exactly what you're looking
 * at. One mental model instead of two.
 *
 * LAYOUT CONTRACT: this pane is a flex column inside a shell that never
 * scrolls. Exactly one thing here scrolls -- the table body. Every control in
 * the toolbar has a bounded width, because the previous version used native
 * <select>s that sized to their widest option and dragged the whole window
 * into horizontal scroll.
 */
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { UIFacets, UILocalSong } from '../preload';
import { filterPool, randomPick } from '../main/library/randomize';
import FacetFilter from './FacetFilter';

const fmtSize = (b: number) =>
  b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;
const fmtTime = (s?: number) =>
  s === undefined ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

type SortKey = 'title' | 'artist' | 'album' | 'year' | 'durationSec' | 'sizeBytes';

/**
 * Fixed row height so the table can be windowed: with thousands of songs,
 * rendering every row made each keystroke and checkbox re-render the whole
 * DOM. Only the rows near the viewport exist at any moment; spacer rows keep
 * the scrollbar honest.
 */
const ROW_H = 32;

const Row = memo(function Row({
  s,
  sel,
  onToggle,
}: {
  s: UILocalSong;
  sel: boolean;
  onToggle: (path: string) => void;
}) {
  return (
    <tr className={sel ? 'sel' : ''} onClick={() => onToggle(s.path)} style={{ height: ROW_H }}>
      <td className="c-check">
        <input
          type="checkbox"
          checked={sel}
          onChange={() => onToggle(s.path)}
          onClick={(e) => e.stopPropagation()}
          aria-label={`Select ${s.title}`}
        />
      </td>
      <td className="c-title" title={s.title}>
        {s.title}
      </td>
      <td className="c-artist" title={s.artist}>
        {s.artist ?? '—'}
      </td>
      <td className="c-album" title={s.album}>
        {s.album ?? '—'}
      </td>
      <td className="c-year">{s.year ?? '—'}</td>
      <td className="c-time">{fmtTime(s.durationSec)}</td>
      <td className="c-size">{fmtSize(s.sizeBytes)}</td>
      <td className="c-ondev">{s.onDevice ? <span title="Already on your iPod">✓</span> : ''}</td>
    </tr>
  );
});

interface Props {
  active: boolean;
  deviceReady: boolean;
  freeBytes: number;
  onDeviceChanged: () => void;
}

export default function LibraryTab({ active, deviceReady, freeBytes, onDeviceChanged }: Props) {
  const [sources, setSources] = useState<string[]>([]);
  const [songs, setSongs] = useState<UILocalSong[]>([]);
  const [facets, setFacets] = useState<UIFacets>({ artists: [], albums: [], genres: [], years: [] });
  const [enrichable, setEnrichable] = useState(0);
  const [enrichMode, setEnrichMode] = useState<'deepseek' | 'musicbrainz'>('musicbrainz');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Filters -- also the randomizer's constraints.
  const [search, setSearch] = useState('');
  const [artists, setArtists] = useState<string[]>([]);
  const [albums, setAlbums] = useState<string[]>([]);
  const [genres, setGenres] = useState<string[]>([]);
  const [yearMin, setYearMin] = useState<string>('');
  const [yearMax, setYearMax] = useState<string>('');

  const [sortKey, setSortKey] = useState<SortKey>('artist');
  const [sortAsc, setSortAsc] = useState(true);
  // Collapse duplicate songs by default -- a raw Downloads folder is full of them.
  const [hideDupes, setHideDupes] = useState(true);
  // Per-add compression, seeded from the saved setting so it's visible HERE.
  const [quality, setQuality] = useState<'off' | 192 | 160 | 128>('off');

  // Randomizer
  const [randOpen, setRandOpen] = useState(false);
  const [randMode, setRandMode] = useState<'songs' | 'mb'>('songs');
  const [randAmount, setRandAmount] = useState('25');
  const [randPicked, setRandPicked] = useState<UILocalSong[] | null>(null);
  const [snapName, setSnapName] = useState('');

  const load = useCallback(async () => {
    const [src, lib, settings] = await Promise.all([
      window.ipod.getSources(),
      window.ipod.getLibrary(),
      window.ipod.getSettings(),
    ]);
    setSources(src);
    setSongs(lib.songs);
    setFacets(lib.facets);
    setEnrichable(lib.enrichable);
    setEnrichMode(lib.enrichMode);
    setQuality(settings.compression);
  }, []);

  useEffect(() => {
    if (active) load();
  }, [active, load]);

  const rescan = async () => {
    setBusy(true);
    try {
      const r = await window.ipod.scanLibrary();
      setSongs(r.songs);
      setFacets(r.facets);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const addFolder = async () => {
    setSources(await window.ipod.addSource());
    await rescan();
  };

  const removeFolder = async (f: string) => {
    setSources(await window.ipod.removeSource(f));
    await rescan();
  };

  const enrich = async () => {
    setBusy(true);
    try {
      const r = await window.ipod.enrich();
      setNotice(
        r.checked
          ? `Checked ${r.checked} songs; filled in details for ${r.filled}.`
          : 'Nothing to look up.',
      );
      await load();
    } finally {
      setBusy(false);
    }
  };

  /** How many songs carry each facet value -- shown in the filter popovers so
   *  you can see a filter's weight before applying it. */
  const counts = useMemo(() => {
    const artist = new Map<string, number>();
    const album = new Map<string, number>();
    const genre = new Map<string, number>();
    for (const s of songs) {
      if (s.artist) artist.set(s.artist, (artist.get(s.artist) ?? 0) + 1);
      if (s.album) album.set(s.album, (album.get(s.album) ?? 0) + 1);
      if (s.genre) genre.set(s.genre, (genre.get(s.genre) ?? 0) + 1);
    }
    return { artist, album, genre };
  }, [songs]);

  const constrained = useMemo(
    () =>
      filterPool(songs, {
        artists,
        albums,
        genres,
        yearMin: yearMin ? parseInt(yearMin, 10) : undefined,
        yearMax: yearMax ? parseInt(yearMax, 10) : undefined,
      }),
    [songs, artists, albums, genres, yearMin, yearMax],
  );

  // Deferred: typing stays instant even while a large table re-filters.
  const deferredSearch = useDeferredValue(search);

  const visible = useMemo(() => {
    // A random pick takes over the table: it IS the result view. Showing the
    // picks in a separate preview list duplicated the table and stole the
    // space the table needed.
    let base = randPicked ?? constrained;

    // Collapse duplicate songs to one row each. A messy Downloads folder holds
    // the same track many times (different encodes); showing all six is noise,
    // and adding them just makes the pipeline skip five as duplicates anyway.
    // Keep the LARGEST copy -- it's the best-quality source, and the compressor
    // can shrink it on the way to the iPod. Untagged files (no key) are never
    // collapsed: we can't prove two "Track 01"s are the same song.
    if (hideDupes) {
      const byKey = new Map<string, (typeof base)[number]>();
      const kept: typeof base = [];
      for (const s of base) {
        if (!s.key) {
          kept.push(s);
          continue;
        }
        const prev = byKey.get(s.key);
        if (!prev) {
          byKey.set(s.key, s);
          kept.push(s);
        } else if (s.sizeBytes > prev.sizeBytes) {
          // Replace the representative with the bigger (better) copy in place.
          kept[kept.indexOf(prev)] = s;
          byKey.set(s.key, s);
        }
      }
      base = kept;
    }

    const q = deferredSearch.trim().toLowerCase();
    const searched = q
      ? base.filter((s) => [s.title, s.artist, s.album].some((v) => v?.toLowerCase().includes(q)))
      : base;
    const dir = sortAsc ? 1 : -1;
    return [...searched].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av === undefined && bv === undefined) return 0;
      if (av === undefined) return 1; // unknowns sink to the bottom
      if (bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv), undefined, { sensitivity: 'base' }) * dir;
    });
  }, [constrained, randPicked, deferredSearch, sortKey, sortAsc, hideDupes]);

  // How many rows the dedupe is hiding, for an honest count.
  const dupeCount = useMemo(() => {
    if (!hideDupes) return 0;
    const seen = new Set<string>();
    let dupes = 0;
    for (const s of constrained) {
      if (!s.key) continue;
      if (seen.has(s.key)) dupes++;
      else seen.add(s.key);
    }
    return dupes;
  }, [constrained, hideDupes]);

  /**
   * Windowing state.
   *
   * The scroll box and header are held as STATE, not refs, so the measuring
   * effects run when those nodes actually appear. A ref + [active] effect
   * silently never attached: on first render `sources` is empty and this
   * component early-returns the "where's your music" screen, so the table
   * didn't exist yet -- and the effect never re-ran once it did. `viewH` sat
   * on its default forever and the windower rendered rows into the footer.
   */
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null);
  const [headEl, setHeadEl] = useState<HTMLTableSectionElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(0);
  /** The sticky header eats the top of the scroll box; rows only get what's left. */
  const [headH, setHeadH] = useState(0);
  const rafPending = useRef(false);
  const onScroll = () => {
    if (rafPending.current) return;
    rafPending.current = true;
    requestAnimationFrame(() => {
      rafPending.current = false;
      if (wrapEl) setScrollTop(wrapEl.scrollTop);
    });
  };

  /** Track the scroll box's height for real -- including across window resizes. */
  useEffect(() => {
    if (!wrapEl) return;
    setViewH(wrapEl.clientHeight);
    const ro = new ResizeObserver(([entry]) => setViewH(entry.contentRect.height));
    ro.observe(wrapEl);
    return () => ro.disconnect();
  }, [wrapEl]);

  useEffect(() => {
    if (!headEl) return;
    setHeadH(headEl.offsetHeight);
    const ro = new ResizeObserver(() => setHeadH(headEl.offsetHeight));
    ro.observe(headEl);
    return () => ro.disconnect();
  }, [headEl]);

  /**
   * Which rows exist in the DOM.
   *
   * Two rules, both learned from the viewport battery:
   *
   * 1. Subtract the sticky header. `viewH` is the whole scroll box, but rows
   *    only get `viewH - headH` of it. Forgetting that rendered one row too
   *    many at every size.
   * 2. Never render a row whose midpoint is past the fold. Such a row is
   *    clipped by the scroll container and sits exactly where the footer is
   *    painted -- a checkbox nobody can click. Overscan upward only, where
   *    rows hide under the header and nothing else lives.
   *
   * At maximum scroll this still reaches the final row: scrollTop_max +
   * (viewH - headH) == content height, so `last` lands on visible.length.
   */
  const OVERSCAN_UP = 8;
  const rowsAreaH = Math.max(0, viewH - headH);
  const first = Math.floor(scrollTop / ROW_H);
  const last = Math.floor((scrollTop + rowsAreaH) / ROW_H);
  const start = Math.max(0, first - OVERSCAN_UP);
  // No floor of "at least one row": if there is genuinely no room, render
  // nothing rather than a row nobody can see or click.
  const end = Math.min(visible.length, Math.max(last, first));
  const windowed = visible.slice(start, end);

  const header = (key: SortKey, label: string, cls: string) => (
    <th
      className={cls}
      aria-sort={sortKey === key ? (sortAsc ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        className="th-btn"
        onClick={() => {
          if (sortKey === key) setSortAsc((v) => !v);
          else {
            setSortKey(key);
            setSortAsc(true);
          }
        }}
      >
        {label}
        <span className="th-arrow" aria-hidden>
          {sortKey === key ? (sortAsc ? '▲' : '▼') : ''}
        </span>
      </button>
    </th>
  );

  const toggle = useCallback(
    (p: string) =>
      setSelected((s) => {
        const n = new Set(s);
        n.has(p) ? n.delete(p) : n.add(p);
        return n;
      }),
    [],
  );

  const selectedSongs = useMemo(
    () => visible.filter((s) => selected.has(s.path)),
    [visible, selected],
  );
  const selectedBytes = selectedSongs.reduce((a, s) => a + s.sizeBytes, 0);

  const addSelected = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const r = (await window.ipod.addPaths([...selected], quality)) as {
        added: unknown[];
        skipped: { code: string }[];
      };
      const dupes = r.skipped.filter((s) => s.code === 'duplicate').length;
      const nospace = r.skipped.filter((s) => s.code === 'no-space').length;
      const other = r.skipped.length - dupes - nospace;
      let msg = `Added ${r.added.length} song${r.added.length === 1 ? '' : 's'}.`;
      if (dupes)
        msg += ` Skipped ${dupes} duplicate${dupes === 1 ? '' : 's'} (same song already added).`;
      if (nospace) msg += ` ${nospace} didn't fit — they're waiting under My iPod.`;
      if (other) msg += ` ${other} couldn't be read.`;
      setNotice(msg);
      setSelected(new Set());
      onDeviceChanged();
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** null while the field is empty or junk -- Pick stays disabled rather than
   *  silently picking zero songs. */
  const randTarget = useMemo(() => {
    const n = parseInt(randAmount, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return randMode === 'songs' ? { maxSongs: n } : { maxBytes: n * 1024 * 1024 };
  }, [randAmount, randMode]);

  const rollRandom = () => {
    if (!randTarget) return;
    setRandPicked(randomPick(constrained, randTarget));
    setSelected(new Set());
  };

  const randBytes = randPicked?.reduce((a, s) => a + s.sizeBytes, 0) ?? 0;

  // A pick is drawn from the current filters; changing them makes it stale.
  useEffect(() => {
    setRandPicked(null);
  }, [artists, albums, genres, yearMin, yearMax]);

  const putRandomOnIpod = async () => {
    if (!randPicked?.length) return;
    if (!window.confirm(`Replace everything on the iPod with these ${randPicked.length} songs?`))
      return;
    setBusy(true);
    try {
      const r = await window.ipod.replaceWith(randPicked.map((s) => s.path));
      setNotice(`iPod now has ${r.added.length} songs (${r.skipped.length} skipped).`);
      setRandPicked(null);
      setRandOpen(false);
      onDeviceChanged();
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveRandomAsSnapshot = async () => {
    if (!randPicked?.length || !snapName.trim()) return;
    await window.ipod.saveSnapshotFromPaths(
      snapName.trim(),
      randPicked.map((s) => s.path),
    );
    setNotice(`Saved "${snapName.trim()}" — apply it any time from the Snapshots tab.`);
    setSnapName('');
  };

  const activeFilters = artists.length + albums.length + genres.length + (yearMin ? 1 : 0) + (yearMax ? 1 : 0);
  const clearFilters = () => {
    setArtists([]);
    setAlbums([]);
    setGenres([]);
    setYearMin('');
    setYearMax('');
  };

  if (!sources.length) {
    return (
      <div className="center">
        <h1>Where's your music?</h1>
        <p className="muted measure">
          Point the app at the folders where your songs live — Downloads, Music, wherever. It reads
          them in place; nothing is moved or copied.
        </p>
        <button className="primary" onClick={addFolder}>
          Add a music folder
        </button>
      </div>
    );
  }

  return (
    <div className="library">
      <div className="lib-toolbar">
        <div className="lib-sources">
          {sources.map((f) => (
            <span key={f} className="chip" title={f}>
              <span className="chip-text">{f.split(/[\\/]/).pop()}</span>
              <button aria-label={`Stop using ${f}`} onClick={() => removeFolder(f)}>
                ×
              </button>
            </span>
          ))}
          <button className="ghost" onClick={addFolder}>
            + Folder
          </button>
          <button className="ghost" onClick={rescan} disabled={busy}>
            Rescan
          </button>
          {enrichable > 0 && (
            <button
              className="ghost"
              onClick={enrich}
              disabled={busy}
              title={
                enrichMode === 'deepseek'
                  ? 'Fill in missing year, album, genre and artist via DeepSeek (one quick pass)'
                  : 'Look up release years via MusicBrainz (about one song per second). Set a DeepSeek key in Settings for a full, fast sweep.'
              }
            >
              {enrichMode === 'deepseek' ? 'Fill in missing info' : 'Find missing years'}
              <span className="badge">{enrichable}</span>
            </button>
          )}
        </div>

        <div className="lib-filters">
          <input
            type="search"
            className="lib-search"
            placeholder="Search title, artist, album…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <FacetFilter
            label="Artist"
            options={facets.artists}
            selected={artists}
            onChange={setArtists}
            counts={counts.artist}
          />
          <FacetFilter
            label="Album"
            options={facets.albums}
            selected={albums}
            onChange={setAlbums}
            counts={counts.album}
          />
          <FacetFilter
            label="Genre"
            options={facets.genres}
            selected={genres}
            onChange={setGenres}
            counts={counts.genre}
          />
          <div className="year-range">
            <input
              type="number"
              inputMode="numeric"
              placeholder="Year"
              aria-label="Year from"
              value={yearMin}
              onChange={(e) => setYearMin(e.target.value)}
            />
            <span className="muted" aria-hidden>
              –
            </span>
            <input
              type="number"
              inputMode="numeric"
              placeholder="Year"
              aria-label="Year to"
              value={yearMax}
              onChange={(e) => setYearMax(e.target.value)}
            />
          </div>
          {activeFilters > 0 && (
            <button className="ghost" onClick={clearFilters}>
              Clear filters
            </button>
          )}
          <button
            className={hideDupes ? 'ghost active' : 'ghost'}
            onClick={() => setHideDupes((v) => !v)}
            aria-pressed={hideDupes}
            title="Collapse repeated songs (same artist + title) to one row"
          >
            {hideDupes ? 'Duplicates hidden' : 'Show duplicates'}
          </button>
          <button
            className={randOpen ? 'ghost active rand-toggle' : 'ghost rand-toggle'}
            onClick={() => setRandOpen((v) => !v)}
            aria-expanded={randOpen}
          >
            Surprise me
          </button>
        </div>
      </div>

      {randOpen && (
        <div className="rand-panel">
          <label className="rand-target">
            Pick
            <input
              type="number"
              inputMode="numeric"
              min={1}
              value={randAmount}
              onChange={(e) => setRandAmount(e.target.value)}
              aria-label="How many"
            />
            <select
              value={randMode}
              onChange={(e) => setRandMode(e.target.value as 'songs' | 'mb')}
              aria-label="Songs or megabytes"
            >
              <option value="songs">songs</option>
              <option value="mb">MB</option>
            </select>
          </label>
          <button className="primary" onClick={rollRandom} disabled={!randTarget}>
            {randPicked ? 'Shuffle again' : 'Pick'}
          </button>

          {randPicked && (
            <>
              <span className="rand-result">
                {fmtSize(randBytes)}
                {deviceReady && randBytes > freeBytes && (
                  <strong className="over"> · {fmtSize(randBytes - freeBytes)} too big</strong>
                )}
              </span>
              <button className="ghost" onClick={() => setRandPicked(null)}>
                Show all
              </button>
              <span className="rand-spacer" />
              <input
                className="rand-name"
                placeholder="Snapshot name…"
                value={snapName}
                onChange={(e) => setSnapName(e.target.value)}
                aria-label="Snapshot name"
              />
              <button onClick={saveRandomAsSnapshot} disabled={!snapName.trim()}>
                Save
              </button>
              <button className="primary" onClick={putRandomOnIpod} disabled={!deviceReady || busy}>
                Put on iPod
              </button>
            </>
          )}
        </div>
      )}

      {notice && (
        <div className="banner" onClick={() => setNotice(null)} role="status">
          {notice}
        </div>
      )}

      <div className="lib-tablewrap" ref={setWrapEl} onScroll={onScroll}>
        <table className="lib-table">
          <thead ref={setHeadEl}>
            <tr>
              <th className="c-check">
                <input
                  type="checkbox"
                  checked={visible.length > 0 && visible.every((s) => selected.has(s.path))}
                  onChange={(e) =>
                    setSelected(e.target.checked ? new Set(visible.map((s) => s.path)) : new Set())
                  }
                  aria-label="Select all shown"
                />
              </th>
              {header('title', 'Title', 'c-title')}
              {header('artist', 'Artist', 'c-artist')}
              {header('album', 'Album', 'c-album')}
              {header('year', 'Year', 'c-year')}
              {header('durationSec', 'Time', 'c-time')}
              {header('sizeBytes', 'Size', 'c-size')}
              <th className="c-ondev" title="Already on your iPod">
                On iPod
              </th>
            </tr>
          </thead>
          <tbody>
            {start > 0 && <tr style={{ height: start * ROW_H }} aria-hidden />}
            {windowed.map((s) => (
              <Row key={s.path} s={s} sel={selected.has(s.path)} onToggle={toggle} />
            ))}
            {end < visible.length && (
              <tr style={{ height: (visible.length - end) * ROW_H }} aria-hidden />
            )}
          </tbody>
        </table>
        {visible.length === 0 && (
          <div className="lib-empty">
            <p className="muted">
              {songs.length === 0
                ? 'No songs found in your folders yet.'
                : 'No songs match these filters.'}
            </p>
            {activeFilters > 0 && (
              <button className="ghost" onClick={clearFilters}>
                Clear filters
              </button>
            )}
          </div>
        )}
      </div>

      <div className="lib-footer">
        {/* One owner for "what is this table showing" -- the panel and a
            separate banner used to say it too, three times over. */}
        <span className="muted">
          {randPicked
            ? `${visible.length.toLocaleString()} picked at random from ${constrained.length.toLocaleString()}`
            : `${visible.length.toLocaleString()} of ${songs.length.toLocaleString()} songs`}
          {dupeCount > 0 && ` · ${dupeCount.toLocaleString()} duplicates hidden`}
          {selected.size > 0 && ` · ${selected.size} selected (${fmtSize(selectedBytes)})`}
        </span>
        <div className="footer-actions">
          <label className="quality-inline" title="Shrink songs as they're copied. High keeps most untouched; lower fits more.">
            Quality:
            <select
              value={String(quality)}
              onChange={(e) =>
                setQuality(e.target.value === 'off' ? 'off' : (Number(e.target.value) as 192 | 160 | 128))
              }
            >
              <option value="off">Original</option>
              <option value="192">High (~190k)</option>
              <option value="160">Balanced (~165k)</option>
              <option value="128">Space saver (~130k)</option>
            </select>
          </label>
          <button
            className="primary"
            onClick={addSelected}
            disabled={!deviceReady || busy || selected.size === 0}
            title={deviceReady ? '' : 'Plug in your iPod first'}
          >
            Add to iPod{selected.size > 0 ? ` (${selected.size})` : ''}
          </button>
        </div>
      </div>
    </div>
  );
}
