/**
 * Snapshots: save the iPod's current line-up under a name, switch between
 * saved line-ups ("Monday" / "Tuesday"), delete old ones.
 *
 * Apply is two-step on purpose: first a dry-run plan (kept / removed / added /
 * missing) rendered as a confirmation, then the actual rewrite. Nothing
 * touches the device until the user has seen the diff.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UISnapshot, UISnapshotPlan } from '../preload';

/** How long a prewarmed plan stays trustworthy. */
const PLAN_TTL_MS = 5000;

const fmtSize = (b: number) =>
  b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;

const fmtDate = (ts: number) =>
  new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

interface Props {
  active: boolean;
  deviceReady: boolean;
  writable: boolean;
  songCount: number;
  onDeviceChanged: () => void;
}

export default function SnapshotsTab({ active, deviceReady, writable, songCount, onDeviceChanged }: Props) {
  const [snaps, setSnaps] = useState<UISnapshot[]>([]);
  const [name, setName] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Snapshot whose plan is showing, awaiting confirm. */
  const [confirming, setConfirming] = useState<{ snap: UISnapshot; plan: UISnapshotPlan } | null>(null);

  const load = useCallback(async () => {
    setSnaps(await window.ipod.listSnapshots());
  }, []);

  // Reload when the tab becomes visible -- snapshots can be created from the
  // Library tab's randomizer, and this picks those up without a manual refresh.
  useEffect(() => {
    if (active) load();
  }, [active, load]);

  const saveCurrent = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      setSnaps(await window.ipod.saveCurrentSnapshot(name.trim()));
      setNotice(`Saved "${name.trim()}" — ${songCount} songs.`);
      setName('');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const exportSnap = async (snap: UISnapshot) => {
    try {
      const r = await window.ipod.exportSnapshot(snap.id);
      if (r.saved) {
        setNotice(
          `Exported "${snap.name}". Copy that file to the computer with your music, then Import it there.`,
        );
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  };

  const importSnap = async () => {
    try {
      const r = await window.ipod.importSnapshot();
      if (r.imported) {
        setSnaps(r.summaries);
        setNotice(`Imported "${r.name}" (${r.songCount} songs). Apply it to load those songs onto your iPod.`);
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  };

  // Prewarm: hovering Apply computes the diff before the click, so the
  // confirmation appears instantly. Plans age out fast -- a stale diff
  // against a changed device must never be shown.
  const planCache = useRef(new Map<string, { at: number; plan: Promise<UISnapshotPlan> }>());

  const prewarmPlan = (snap: UISnapshot) => {
    if (!deviceReady || busy) return;
    const hit = planCache.current.get(snap.id);
    if (hit && Date.now() - hit.at < PLAN_TTL_MS) return;
    const plan = window.ipod.planSnapshot(snap.id);
    plan.catch(() => planCache.current.delete(snap.id)); // don't cache failures
    planCache.current.set(snap.id, { at: Date.now(), plan });
  };

  const startApply = async (snap: UISnapshot) => {
    setBusy(true);
    setNotice(null);
    try {
      const hit = planCache.current.get(snap.id);
      const plan =
        hit && Date.now() - hit.at < PLAN_TTL_MS
          ? await hit.plan
          : await window.ipod.planSnapshot(snap.id);
      setConfirming({ snap, plan });
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmApply = async () => {
    if (!confirming) return;
    setBusy(true);
    try {
      const r = await window.ipod.applySnapshot(confirming.snap.id);
      let msg = `"${confirming.snap.name}" applied: ${r.kept} kept, ${r.removed} removed, ${r.added} added.`;
      if (r.missing.length) {
        msg += ` ${r.missing.length} song${r.missing.length === 1 ? " isn't" : "s aren't"} on this computer — ` +
          `download them into your music folders (Library tab), or move this snapshot to the computer that has the songs.`;
      }
      setNotice(msg);
      setConfirming(null);
      onDeviceChanged();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const del = async (snap: UISnapshot) => {
    if (!window.confirm(`Delete the snapshot "${snap.name}"? The songs themselves aren't touched.`)) return;
    setSnaps(await window.ipod.deleteSnapshot(snap.id));
  };

  return (
    <div className="snapshots">
      <div className="snap-save">
        <input
          placeholder='Name this line-up… e.g. "Monday mix"'
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && saveCurrent()}
          disabled={!deviceReady}
        />
        <button
          className="primary"
          onClick={saveCurrent}
          disabled={!deviceReady || busy || !name.trim() || songCount === 0}
          title={deviceReady ? '' : 'Plug in your iPod first'}
        >
          Save current iPod ({songCount} songs)
        </button>
        <button className="small" onClick={importSnap} disabled={busy} title="Import a snapshot exported from another computer">
          Import…
        </button>
      </div>

      {notice && (
        <div className="banner" onClick={() => setNotice(null)} role="status">
          {notice}
        </div>
      )}

      {confirming && (
        <div className="banner warn snap-confirm">
          <div>
            <strong>Switch to "{confirming.snap.name}"?</strong>{' '}
            {confirming.plan.keep} songs stay · {confirming.plan.remove} will be removed (
            {fmtSize(confirming.plan.removeBytes)}) · {confirming.plan.add} will be copied on (
            {fmtSize(confirming.plan.addBytes)})
            {confirming.plan.missing.length > 0 && (
              <>
                <br />
                <span className="muted">
                  {confirming.plan.missing.length} can't be found in your music folders and will be
                  skipped: {confirming.plan.missing.slice(0, 3).join(', ')}
                  {confirming.plan.missing.length > 3 ? '…' : ''}
                </span>
              </>
            )}
          </div>
          <span className="banner-actions">
            <button className="primary small" onClick={confirmApply} disabled={busy}>
              Switch
            </button>
            <button className="small" onClick={() => setConfirming(null)}>
              Cancel
            </button>
          </span>
        </div>
      )}

      {snaps.length === 0 ? (
        <div className="center grow">
          <div className="empty-icon" aria-hidden>◎</div>
          <h1>No snapshots yet</h1>
          <p className="muted detail">
            A snapshot remembers exactly which songs are on your iPod. Load it up for Monday, save
            it, load it up for Tuesday, save that — then switch between them in one click.
          </p>
        </div>
      ) : (
        <ul className="snap-list">
          {snaps.map((s) => (
            <li key={s.id}>
              <div className="snap-meta">
                {/* overflow-wrap:anywhere in CSS: snapshot names are user input
                    and may be one long unbroken string. */}
                <div className="snap-name">{s.name}</div>
                <div className="muted snap-sub">
                  {s.songCount} songs · {fmtSize(s.totalBytes)} · saved {fmtDate(s.createdAt)}
                </div>
              </div>
              <span className="banner-actions">
                <button
                  className="primary small"
                  onClick={() => startApply(s)}
                  onMouseEnter={() => prewarmPlan(s)}
                  onFocus={() => prewarmPlan(s)}
                  disabled={!deviceReady || !writable || busy}
                  title={deviceReady ? '' : 'Plug in your iPod first'}
                >
                  Apply
                </button>
                <button className="small" onClick={() => exportSnap(s)} disabled={busy} title="Save this snapshot as a file to move to another computer">
                  Export
                </button>
                <button className="small" onClick={() => del(s)} disabled={busy}>
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
