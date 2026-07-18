import { useCallback, useEffect, useState } from 'react';
import type { IpodApi, UIDevice, UIPending, UIStatus, UITrack, UIUpdateStatus } from '../preload';
import LibraryTab from './LibraryTab';
import SnapshotsTab from './SnapshotsTab';
import SettingsTab from './SettingsTab';

// The single source of truth for what the preload exposes. Deriving it keeps
// this file honest: a hand-copied method list here silently went stale once.
declare global {
  interface Window {
    ipod: IpodApi;
  }
}

const fmtTime = (s?: number) =>
  s === undefined ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const fmtSize = (b: number) =>
  b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One readable sentence, not a list of 39 reasons. Duplicates are the expected,
 * boring case when someone re-adds a folder, so they get a calm count; the
 * problems that need attention get named.
 */
function summarise(
  added: UITrack[],
  skipped: { file: string; code: string; reason: string }[],
): string {
  const parts: string[] = [];
  parts.push(added.length ? `${plural(added.length, 'song')} added.` : 'Nothing new to add.');

  const dupes = skipped.filter((s) => s.code === 'duplicate').length;
  if (dupes) parts.push(`${plural(dupes, 'song was', 'songs were')} already on your iPod.`);

  const unplayable = skipped.filter((s) => s.code === 'unplayable');
  if (unplayable.length) {
    parts.push(`${plural(unplayable.length, 'file')} can't be played by an iPod: ${unplayable
      .slice(0, 3)
      .map((s) => s.file)
      .join(', ')}${unplayable.length > 3 ? '…' : ''}`);
  }

  const nospace = skipped.filter((s) => s.code === 'no-space').length;
  if (nospace) parts.push(`${plural(nospace, 'song')} didn't fit — the iPod is full.`);

  const unreadable = skipped.filter((s) => s.code === 'unreadable').length;
  if (unreadable) parts.push(`${plural(unreadable, 'file')} couldn't be read.`);

  return parts.join(' ');
}

/** Icon per state. A wedged iPod should not look like an empty dock. */
const STATE_ICON: Record<string, string> = {
  empty: '♪',
  wedged: '⟳',
  mounting: '⋯',
  unsupported: '!',
  'not-an-ipod': '?',
};

export type Tab = 'ipod' | 'library' | 'snapshots' | 'settings';

/** `initialTab` exists so the UI harness can address each screen directly. */
export default function App({ initialTab = 'ipod' }: { initialTab?: Tab } = {}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [status, setStatus] = useState<UIStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [menuBusy, setMenuBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
    name: string;
    freeBytes: number;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<UIPending | null>(null);
  const [showPending, setShowPending] = useState(false);
  const [update, setUpdate] = useState<UIUpdateStatus | null>(null);

  const refreshPending = useCallback(async () => {
    const p = await window.ipod.getPending();
    setPending(p.songs.length ? p : null);
    if (!p.songs.length) setShowPending(false);
  }, []);

  const refresh = useCallback(async () => {
    const s = await window.ipod.getDevice();
    setStatus(s);
    setSelected(new Set());
    setLoading(false);
    await refreshPending();
  }, [refreshPending]);

  useEffect(() => {
    refresh();
    const offDev = window.ipod.onDeviceChanged(refresh);
    const offProg = window.ipod.onProgress(setProgress);
    // Work kicked off from the menu bar, not from a button in here.
    const offBusy = window.ipod.onBusy(setMenuBusy);
    const offPend = window.ipod.onPendingChanged(refreshPending);
    const offUpd = window.ipod.onUpdateStatus(setUpdate);
    return () => {
      offDev();
      offProg();
      offBusy();
      offPend();
      offUpd();
    };
  }, [refresh, refreshPending]);

  const add = async () => {
    setBusy('Copying songs to your iPod…');
    setNotice(null);
    try {
      const r = await window.ipod.addSongs();
      await refresh();
      if (r.added.length || r.skipped.length) {
        setNotice(summarise(r.added, r.skipped));
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const addPending = async () => {
    setBusy('Adding the songs that were waiting…');
    setNotice(null);
    try {
      const r = await window.ipod.addPending();
      await refresh();
      setNotice(summarise(r.added, r.skipped));
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const emptyIpod = async () => {
    const dev = status?.kind === 'ready' ? status : null;
    if (!dev?.tracks.length) return;
    if (
      !window.confirm(
        `Remove all ${dev.tracks.length} songs from your iPod?\n\n` +
          `This clears the device so you can add a fresh set. Your original files and any ` +
          `snapshots aren't touched — you can re-add or apply a snapshot afterwards.`,
      )
    )
      return;
    setBusy('Emptying your iPod…');
    setNotice(null);
    try {
      await window.ipod.removeSongs(dev.tracks.map((t) => t.devicePath));
      setSelected(new Set());
      await refresh();
      setNotice('iPod emptied. Add songs or apply a snapshot to fill it back up.');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!selected.size) return;
    setBusy('Removing…');
    try {
      await window.ipod.removeSongs([...selected]);
      await refresh();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const backup = async () => {
    setBusy('Saving a copy of your songs…');
    try {
      const r = await window.ipod.backup();
      if (r.copied) setNotice(`Saved ${r.copied} songs to ${r.dest}`);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const compressIpod = async () => {
    const s = await window.ipod.getSettings();
    const level = s.compression === 'off' ? 160 : s.compression;
    if (
      !window.confirm(
        `Shrink the songs already on your iPod to ${level} kbps and remove album art?\n\n` +
          `This makes room for more songs. It only changes the copies on the iPod — your ` +
          `original files aren't touched. It can't be undone on the device (re-add from your ` +
          `library to restore full quality).`,
      )
    )
      return;
    setBusy('Compressing songs on your iPod…');
    setNotice(null);
    try {
      const r = await window.ipod.compressDevice(level);
      const mb = Math.round(r.freedBytes / 1e6);
      setNotice(
        r.shrunk
          ? `Compressed ${r.shrunk} of ${r.processed} songs and freed ${mb} MB. There's now room for more.`
          : `Nothing to shrink — these songs are already compact.`,
      );
      await refresh();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const toggle = (p: string) =>
    setSelected((s) => {
      const n = new Set(s);
      n.has(p) ? n.delete(p) : n.add(p);
      return n;
    });

  const ipodView = () => {
  if (loading) return <div className="center muted">Looking for your iPod…</div>;

  // Narrow on `status` rather than a derived flag, so the compiler enforces
  // that every non-ready state is handled with a real message.
  if (!status || status.kind !== 'ready') {
    // "Plug in your iPod" is a lie when the iPod is already plugged in.
    if (!status || status.kind === 'empty') {
      return (
        <div className="center">
          <div className="empty-icon" aria-hidden>♪</div>
          <h1>Plug in your iPod</h1>
          <p className="muted">Connect it with a USB cable and it'll show up here.</p>
        </div>
      );
    }

    return (
      <div className="center">
        <div className={`empty-icon ${status.kind}`} aria-hidden>
          {STATE_ICON[status.kind] ?? '!'}
        </div>
        <h1>{status.title}</h1>
        <p className="muted detail">{status.detail}</p>
        {status.kind === 'wedged' && (
          <button className="primary" onClick={refresh}>
            Check again
          </button>
        )}
      </div>
    );
  }

  const device: UIDevice = status;

  const usedPct = device.capacityBytes
    ? Math.round(((device.capacityBytes - device.freeBytes) / device.capacityBytes) * 100)
    : 0;

  return (
    <div className="ipod-view">
      <header>
        <div>
          <h1>{device.name}</h1>
          <p className="muted">
            {plural(device.tracks.length, 'song')}
            {device.capacityBytes > 0 && (
              <>
                {' · '}
                {/* During a copy, count down live so "how much room is left"
                    is answerable while it matters, not only afterwards. */}
                <strong className="free">
                  {fmtSize(progress ? progress.freeBytes : device.freeBytes)} free
                </strong>
              </>
            )}
          </p>
        </div>
        <div className="actions">
          <button onClick={backup} disabled={!!busy || !device.tracks.length}>
            Save a copy
          </button>
          <button
            onClick={compressIpod}
            disabled={!!busy || !device.writable || !device.tracks.length}
            title="Shrink the songs already on your iPod to make room for more"
          >
            Compress iPod
          </button>
          <button onClick={remove} disabled={!!busy || !selected.size || !device.writable}>
            Remove{selected.size ? ` (${selected.size})` : ''}
          </button>
          <button
            onClick={emptyIpod}
            disabled={!!busy || !device.writable || !device.tracks.length}
            title="Remove every song, to start fresh"
          >
            Empty iPod
          </button>
          <button className="primary" onClick={add} disabled={!!busy || !device.writable}>
            Add Songs
          </button>
        </div>
      </header>

      {device.capacityBytes > 0 && (
        <div className="meter" role="img" aria-label={`${usedPct}% full`}>
          <div className="meter-fill" style={{ width: `${usedPct}%` }} />
        </div>
      )}

      {!device.writable && (
        <div className="banner warn">
          <strong>This iPod is read-only.</strong> {device.reason}
        </div>
      )}

      {pending && (
        <div className="banner pending">
          <span>
            <strong>{plural(pending.songs.length, 'song')} waiting for space.</strong>{' '}
            {pending.shortfallBytes > 0
              ? `Free up about ${fmtSize(pending.shortfallBytes)} and they'll go on.`
              : "There's room now."}
          </span>
          <span className="banner-actions">
            {pending.shortfallBytes === 0 && (
              <button className="primary small" onClick={addPending} disabled={!!busy}>
                Add them now
              </button>
            )}
            <button className="small" onClick={() => setShowPending((v) => !v)}>
              {showPending ? 'Hide' : 'Review'}
            </button>
            <button
              className="small"
              onClick={async () => {
                await window.ipod.clearPending();
                await refreshPending();
              }}
            >
              Discard
            </button>
          </span>
        </div>
      )}

      {showPending && pending && (
        <div className="pending-panel">
          <p className="muted">
            These didn't fit. Remove songs below to make room — this list updates as you go.
          </p>
          <ul>
            {pending.songs.map((s) => (
              <li key={s.sourcePath}>
                <span className="title">{s.title}</span>
                <span className="artist muted">{s.artist ?? '—'}</span>
                <span className="time muted">{fmtSize(s.sizeBytes)}</span>
              </li>
            ))}
          </ul>
          <p className="muted foot">
            Needs {fmtSize(pending.neededBytes)} · {fmtSize(pending.freeBytes)} free
          </p>
        </div>
      )}

      {notice && (
        <div className="banner" onClick={() => setNotice(null)} role="status">
          {notice}
        </div>
      )}

      {device.tracks.length === 0 ? (
        <div className="center grow">
          <p className="muted">This iPod is empty.</p>
          {device.writable && (
            <button className="primary" onClick={add}>
              Add Songs
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="tracks-head">
            <input
              type="checkbox"
              checked={selected.size === device.tracks.length && device.tracks.length > 0}
              ref={(el) => {
                // Indeterminate when some (not all) are selected -- a clearer
                // signal than an empty box when a partial selection exists.
                if (el) el.indeterminate = selected.size > 0 && selected.size < device.tracks.length;
              }}
              onChange={(e) =>
                setSelected(
                  e.target.checked ? new Set(device.tracks.map((t) => t.devicePath)) : new Set(),
                )
              }
              disabled={!device.writable}
              aria-label="Select all songs"
            />
            <span className="muted">
              {selected.size ? `${selected.size} selected` : 'Select all'}
            </span>
          </div>
          <ul className="tracks">
          {device.tracks.map((t) => (
            <li
              key={t.devicePath}
              className={selected.has(t.devicePath) ? 'sel' : ''}
              onClick={() => device.writable && toggle(t.devicePath)}
            >
              <input
                type="checkbox"
                checked={selected.has(t.devicePath)}
                onChange={() => toggle(t.devicePath)}
                disabled={!device.writable}
                onClick={(e) => e.stopPropagation()}
                aria-label={`Select ${t.title}`}
              />
              <span className="title">{t.title}</span>
              <span className="artist muted">{t.artist ?? '—'}</span>
              <span className="time muted">{fmtTime(t.durationSec)}</span>
            </li>
          ))}
          </ul>
        </>
      )}
    </div>
  );
  };

  const dev = status?.kind === 'ready' ? status : null;

  return (
    <div className="app">
      {update && (
        <div className="banner update">
          {update.state === 'ready' && (
            <>
              <span>A new version{update.version ? ` (${update.version})` : ''} is ready to install.</span>
              <span className="banner-actions">
                <button className="primary small" onClick={() => window.ipod.installUpdate()}>
                  Restart &amp; update
                </button>
                <button className="small" onClick={() => setUpdate(null)}>Later</button>
              </span>
            </>
          )}
          {update.state === 'downloading' && (
            <span>
              Downloading update{update.version ? ` ${update.version}` : ''}
              {update.percent !== undefined ? ` — ${update.percent}%` : '…'}
            </span>
          )}
          {update.state === 'manual' && (
            <>
              <span>A new version ({update.version}) is available.</span>
              <span className="banner-actions">
                <button className="primary small" onClick={() => window.ipod.openReleases()}>
                  Download
                </button>
                <button className="small" onClick={() => setUpdate(null)}>Later</button>
              </span>
            </>
          )}
        </div>
      )}
      <nav className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'ipod'} className={tab === 'ipod' ? 'active' : ''}
          onClick={() => setTab('ipod')}>
          My iPod
        </button>
        <button role="tab" aria-selected={tab === 'library'} className={tab === 'library' ? 'active' : ''}
          onClick={() => setTab('library')}>
          Library
        </button>
        <button role="tab" aria-selected={tab === 'snapshots'} className={tab === 'snapshots' ? 'active' : ''}
          onClick={() => setTab('snapshots')}>
          Snapshots
        </button>
        <button role="tab" aria-selected={tab === 'settings'} className={tab === 'settings' ? 'active' : ''}
          onClick={() => setTab('settings')}>
          Settings
        </button>
      </nav>

      {/* Global operation indicator. Lives here, not inside a tab, so an add
          started from the Library tab is visible while you're still on it --
          the whole point of "can't tell if it's working". Driven purely by the
          main process (library:busy + library:progress), so any operation from
          any tab drives the same bar. */}
      {(busy || menuBusy) && (
        <div className="op-indicator" role="status" aria-live="polite">
          <div className="op-line">
            <span className="busy-spinner" aria-hidden />
            <span className="op-text">
              {busy ?? menuBusy}
              {progress && progress.total > 1 && (
                <>
                  {' '}
                  <strong>
                    {progress.done}/{progress.total}
                  </strong>
                  {progress.name && <span className="muted"> · {progress.name}</span>}
                </>
              )}
            </span>
          </div>
          {progress && progress.total > 1 && (
            <div
              className="op-bar"
              role="progressbar"
              aria-valuenow={progress.done}
              aria-valuemax={progress.total}
            >
              <div
                className="op-bar-fill"
                style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }}
              />
            </div>
          )}
        </div>
      )}
      {/* Panes stay mounted and are hidden with CSS: switching tabs preserves
          scroll position, selection and loaded data instead of refetching and
          rebuilding the DOM every time. */}
      <div className="tabpane" hidden={tab !== 'ipod'}>
        {ipodView()}
      </div>
      <div className="tabpane" hidden={tab !== 'library'}>
        <LibraryTab
          active={tab === 'library'}
          deviceReady={!!dev?.writable}
          freeBytes={dev?.freeBytes ?? 0}
          onDeviceChanged={refresh}
        />
      </div>
      <div className="tabpane" hidden={tab !== 'snapshots'}>
        <SnapshotsTab
          active={tab === 'snapshots'}
          deviceReady={!!dev}
          writable={!!dev?.writable}
          songCount={dev?.tracks.length ?? 0}
          onDeviceChanged={refresh}
        />
      </div>
      <div className="tabpane" hidden={tab !== 'settings'}>
        <SettingsTab active={tab === 'settings'} />
      </div>
    </div>
  );
}
