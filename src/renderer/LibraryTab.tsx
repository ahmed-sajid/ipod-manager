/**
 * The Library tab: every song under the user's source folders, sortable and
 * filterable by metadata, with selection -> iPod, and the randomizer.
 *
 * The filters double as the randomizer's constraints: narrow the table to
 * "Pop, 2010-2015", and "Surprise me" draws from exactly what you're looking
 * at. One mental model instead of two.
 */
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { UIFacets, UILocalSong } from '../preload';
import { filterPool, randomPick } from '../main/library/randomize';

const fmtSize = (b: number) =>
  b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;
const fmtTime = (s?: number) =>
  s === undefined ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

type SortKey = 'title' | 'artist' | 'album' | 'year' | 'durationSec' | 'sizeBytes';

/**
 * Fixed row height so the table can be windowed: with thousands of songs,
 * rendering every row made each keystroke and checkbox re-render the whole
 * DOM. Only the ~40 rows near the viewport exist at any moment; spacer rows
 * keep the scrollbar honest.
 */
const ROW_H = 33;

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
      <td className="check">
        <input
          type="checkbox"
          checked={sel}
          onChange={() => onToggle(s.path)}
          onClick={(e) => e.stopPropagation()}
          aria-label={`Select ${s.title}`}
        />
      </td>
      <td className="tt">{s.title}</td>
      <td>{s.artist ?? '—'}</td>
      <td>{s.album ?? '—'}</td>
      <td>{s.year ?? '—'}</td>
      <td className="num">{fmtTime(s.durationSec)}</td>
      <td className="num">{fmtSize(s.sizeBytes)}</td>
      <td className="ondev">{s.onDevice ? '✓' : ''}</td>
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

  // Randomizer
  const [randOpen, setRandOpen] = useState(false);
  const [randMode, setRandMode] = useState<'songs' | 'mb'>('songs');
  const [randAmount, setRandAmount] = useState('25');
  const [randPicked, setRandPicked] = useState<UILocalSong[] | null>(null);
  const [snapName, setSnapName] = useState('');

  const load = useCallback(async () => {
    const [src, lib] = await Promise.all([window.ipod.getSources(), window.ipod.getLibrary()]);
    setSources(src);
    setSongs(lib.songs);
    setFacets(lib.facets);
    setEnrichable(lib.enrichable);
    setEnrichMode(lib.enrichMode);
  }, []);

  // Refresh whenever the tab becomes visible: cheap (all cached in main), and
  // it picks up device changes and a key set in Settings without a rescan.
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

  // The constraint pool: filters applied, before search (search is for finding
  // things by eye; constraints are about what KIND of music).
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
    const q = deferredSearch.trim().toLowerCase();
    const searched = q
      ? constrained.filter((s) =>
          [s.title, s.artist, s.album].some((v) => v?.toLowerCase().includes(q)),
        )
      : constrained;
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
  }, [constrained, deferredSearch, sortKey, sortAsc]);

  // Windowing state: which slice of `visible` actually exists in the DOM.
  const wrapRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);
  const rafPending = useRef(false);
  const onScroll = () => {
    if (rafPending.current) return;
    rafPending.current = true;
    requestAnimationFrame(() => {
      rafPending.current = false;
      const el = wrapRef.current;
      if (el) {
        setScrollTop(el.scrollTop);
        setViewH(el.clientHeight);
      }
    });
  };
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - 8);
  const end = Math.min(visible.length, start + Math.ceil(viewH / ROW_H) + 16);
  const windowed = visible.slice(start, end);

  const header = (key: SortKey, label: string) => (
    <th
      onClick={() => {
        if (sortKey === key) setSortAsc((v) => !v);
        else {
          setSortKey(key);
          setSortAsc(true);
        }
      }}
    >
      {label}
      {sortKey === key ? (sortAsc ? ' ▲' : ' ▼') : ''}
    </th>
  );

  const chip = (list: string[], set: (v: string[]) => void, value: string) => (
    <span key={value} className="chip">
      {value}
      <button aria-label={`Remove ${value}`} onClick={() => set(list.filter((x) => x !== value))}>
        ×
      </button>
    </span>
  );

  const facetPicker = (
    label: string,
    options: string[],
    picked: string[],
    set: (v: string[]) => void,
  ) => (
    <select
      value=""
      onChange={(e) => {
        if (e.target.value && !picked.includes(e.target.value)) set([...picked, e.target.value]);
      }}
    >
      <option value="">{label}</option>
      {options.map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </select>
  );

  // Stable identity so memoized rows don't re-render on unrelated changes.
  const toggle = useCallback(
    (p: string) =>
      setSelected((s) => {
        const n = new Set(s);
        n.has(p) ? n.delete(p) : n.add(p);
        return n;
      }),
    [],
  );

  const selectedSongs = visible.filter((s) => selected.has(s.path));
  const selectedBytes = selectedSongs.reduce((a, s) => a + s.sizeBytes, 0);

  const addSelected = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await window.ipod.addPaths([...selected]);
      setNotice(`${r.added.length} added, ${r.skipped.length} skipped.`);
      setSelected(new Set());
      onDeviceChanged();
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const rollRandom = () => {
    const target =
      randMode === 'songs'
        ? { maxSongs: parseInt(randAmount, 10) || 0 }
        : { maxBytes: (parseInt(randAmount, 10) || 0) * 1024 * 1024 };
    setRandPicked(randomPick(constrained, target));
  };

  const randBytes = randPicked?.reduce((a, s) => a + s.sizeBytes, 0) ?? 0;

  const putRandomOnIpod = async () => {
    if (!randPicked?.length) return;
    if (!window.confirm(`Replace everything on the iPod with these ${randPicked.length} songs?`)) return;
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
    await window.ipod.saveSnapshotFromPaths(snapName.trim(), randPicked.map((s) => s.path));
    setNotice(`Saved "${snapName.trim()}" — apply it any time from the Snapshots tab.`);
    setSnapName('');
  };

  if (!sources.length) {
    return (
      <div className="center grow">
        <h1>Where's your music?</h1>
        <p className="muted detail">
          Point the app at the folders where your songs live — Downloads, Music, wherever. It
          reads them in place; nothing is moved or copied.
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
        <div className="chips">
          {sources.map((f) => (
            <span key={f} className="chip folder" title={f}>
              {f.split(/[\\/]/).pop()}
              <button aria-label={`Remove ${f}`} onClick={() => removeFolder(f)}>
                ×
              </button>
            </span>
          ))}
          <button className="small" onClick={addFolder}>+ folder</button>
          <button className="small" onClick={rescan} disabled={busy}>Rescan</button>
          {enrichable > 0 && (
            <button
              className="small"
              onClick={enrich}
              disabled={busy}
              title={
                enrichMode === 'deepseek'
                  ? 'Fill in missing year, album, genre and artist via DeepSeek (one quick pass)'
                  : 'Look up release years via MusicBrainz (about one song per second). Set a DeepSeek key in Settings for a full, fast sweep.'
              }
            >
              {enrichMode === 'deepseek'
                ? `Fill in missing info (${enrichable})`
                : `Find missing years (${enrichable})`}
            </button>
          )}
        </div>
        <div className="filters">
          <input
            type="search"
            placeholder="Search…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {facetPicker('Artist…', facets.artists, artists, setArtists)}
          {facetPicker('Album…', facets.albums, albums, setAlbums)}
          {facetPicker('Genre…', facets.genres, genres, setGenres)}
          <input className="year" type="number" placeholder="from" value={yearMin}
            onChange={(e) => setYearMin(e.target.value)} />
          <input className="year" type="number" placeholder="to" value={yearMax}
            onChange={(e) => setYearMax(e.target.value)} />
          <button className="small" onClick={() => setRandOpen((v) => !v)}>
            🎲 Surprise me
          </button>
        </div>
        {(artists.length || albums.length || genres.length) > 0 && (
          <div className="chips">
            {artists.map((a) => chip(artists, setArtists, a))}
            {albums.map((a) => chip(albums, setAlbums, a))}
            {genres.map((g) => chip(genres, setGenres, g))}
          </div>
        )}
      </div>

      {randOpen && (
        <div className="rand-panel">
          <div className="rand-controls">
            <span>
              Pick{' '}
              <input
                className="year"
                type="number"
                value={randAmount}
                onChange={(e) => setRandAmount(e.target.value)}
              />{' '}
              <select value={randMode} onChange={(e) => setRandMode(e.target.value as 'songs' | 'mb')}>
                <option value="songs">songs</option>
                <option value="mb">MB</option>
              </select>{' '}
              at random from the {constrained.length} songs matching your filters.
            </span>
            <button className="primary small" onClick={rollRandom}>
              {randPicked ? 'Shuffle again' : 'Pick'}
            </button>
          </div>
          {randPicked && (
            <>
              <p className="muted">
                {randPicked.length} songs · {fmtSize(randBytes)}
                {deviceReady && randBytes > 0 && ` (iPod has ${fmtSize(freeBytes)} free now, more after replacing)`}
              </p>
              <ul className="rand-list">
                {randPicked.slice(0, 12).map((s) => (
                  <li key={s.path}>
                    {s.artist ? `${s.artist} — ` : ''}{s.title}
                  </li>
                ))}
                {randPicked.length > 12 && <li className="muted">…and {randPicked.length - 12} more</li>}
              </ul>
              <div className="rand-actions">
                <button className="primary small" onClick={putRandomOnIpod} disabled={!deviceReady || busy}>
                  Put on iPod (replaces contents)
                </button>
                <input
                  placeholder="Snapshot name…"
                  value={snapName}
                  onChange={(e) => setSnapName(e.target.value)}
                />
                <button className="small" onClick={saveRandomAsSnapshot} disabled={!snapName.trim()}>
                  Save as snapshot
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {notice && (
        <div className="banner" onClick={() => setNotice(null)} role="status">
          {notice}
        </div>
      )}

      <div className="lib-tablewrap" ref={wrapRef} onScroll={onScroll}>
        <table className="lib-table">
          <thead>
            <tr>
              <th className="check">
                <input
                  type="checkbox"
                  checked={visible.length > 0 && visible.every((s) => selected.has(s.path))}
                  onChange={(e) =>
                    setSelected(e.target.checked ? new Set(visible.map((s) => s.path)) : new Set())
                  }
                  aria-label="Select all"
                />
              </th>
              {header('title', 'Title')}
              {header('artist', 'Artist')}
              {header('album', 'Album')}
              {header('year', 'Year')}
              {header('durationSec', 'Time')}
              {header('sizeBytes', 'Size')}
              <th>On iPod</th>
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
        {visible.length === 0 && <p className="center muted">No songs match.</p>}
      </div>

      <div className="lib-footer">
        <span className="muted">
          {visible.length} of {songs.length} songs
          {selected.size > 0 && ` · ${selected.size} selected (${fmtSize(selectedBytes)})`}
        </span>
        <button
          className="primary"
          onClick={addSelected}
          disabled={!deviceReady || busy || selected.size === 0}
          title={deviceReady ? '' : 'Plug in your iPod first'}
        >
          Add {selected.size || ''} to iPod
        </button>
      </div>
    </div>
  );
}
