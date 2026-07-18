/**
 * A searchable multi-select filter for one metadata facet (artist/album/genre).
 *
 * This replaces a native <select>, which was the wrong control twice over at
 * this data scale:
 *   - a <select> sizes itself to its WIDEST option, so one long album name
 *     stretched the control across the window and forced the whole page to
 *     scroll horizontally (measured: 524px of content in a 390px viewport)
 *   - opened, it dumps hundreds of options in a flat list that escapes the app
 *     window, with no search and nothing to scan by
 *
 * So: a fixed-width button, and a popover that searches, counts, and scrolls
 * inside itself. Counts matter -- "Discovery (12)" tells you whether a filter
 * is worth applying before you apply it.
 *
 * Overlay contract (ui-craft): closed means NOT RENDERED, so nothing inside is
 * focusable or reachable by Tab. Open moves focus to the search box, Escape
 * closes and returns focus to the button, and clicking outside closes.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Should a click at `target` keep the popover open?
 *
 * True when the click is inside the trigger OR the popover. The popover is
 * portaled to <body>, so BOTH must be checked -- checking only the trigger
 * (its DOM subtree) treats every option click as "outside" and dismisses the
 * menu before the option registers. Exported so that contract is tested
 * directly, without a full DOM render.
 */
export function clickIsInside(
  target: Node | null,
  trigger: { contains(n: Node | null): boolean } | null,
  popover: { contains(n: Node | null): boolean } | null,
): boolean {
  if (!target) return false;
  return !!trigger?.contains(target) || !!popover?.contains(target);
}

interface Props {
  label: string;
  /** Every value present in the data, in display order. */
  options: string[];
  /** Currently applied values. */
  selected: string[];
  onChange: (next: string[]) => void;
  /** value -> how many songs carry it. */
  counts: Map<string, number>;
}

export default function FacetFilter({ label, options, selected, onChange, counts }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // The popover is portaled to <body>, OUTSIDE wrapRef's subtree. The
  // outside-click guard must know about it too, or clicking any option counts
  // as "outside", closes the popover on mousedown, and the checkbox's click
  // never registers -- the menu appears to dismiss itself the instant you pick.
  const popRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  /**
   * Where the popover actually goes.
   *
   * Anchoring it with plain CSS (`left: 0` on the button) ran it off the right
   * edge whenever its button sat near the window edge -- measured 280px wide
   * starting at x=218 in a 390px window. CSS can't know how much room is left,
   * so measure and clamp: position: fixed escapes the shell's clipping, and
   * the box is pinned inside the viewport with an 8px margin on every side.
   */
  const [box, setBox] = useState<{ left: number; top: number; width: number; maxH: number } | null>(
    null,
  );

  useLayoutEffect(() => {
    if (!open || !buttonRef.current) return;
    const place = () => {
      const b = buttonRef.current?.getBoundingClientRect();
      if (!b) return;
      const M = 8;
      const width = Math.min(280, window.innerWidth - M * 2);
      const left = Math.max(M, Math.min(b.left, window.innerWidth - width - M));
      const below = window.innerHeight - b.bottom - M - 4;
      const above = b.top - M - 4;
      // Prefer opening downward; flip up when there's meaningfully more room.
      const flip = below < 180 && above > below;
      const maxH = Math.max(120, flip ? above : below);
      const top = flip ? Math.max(M, b.top - 4 - maxH) : b.bottom + 4;
      setBox({ left, top, width, maxH });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  // Close on outside click / Escape. Escape returns focus to the trigger so
  // keyboard users aren't dumped at the top of the document.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!clickIsInside(e.target as Node, wrapRef.current, popRef.current)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false); // focus returns to the trigger via the effect below
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (open) searchRef.current?.focus();
    else setQuery('');
  }, [open]);

  /**
   * While open, the rest of the app is inert.
   *
   * The popover floats over the table, so without this it sits on top of live,
   * tabbable controls: Tab would walk behind it and a click would land on
   * whatever it covers. Inert is the accessible answer AND what makes the
   * overlay honest -- nothing underneath pretends to be clickable while it's
   * up. The popover itself is portaled to <body>, outside the inert subtree.
   */
  useEffect(() => {
    if (!open) return;
    const app = document.querySelector('.app');
    app?.setAttribute('inert', '');
    return () => app?.removeAttribute('inert');
  }, [open]);

  // Restore focus to the trigger after close (runs after inert is removed --
  // you cannot focus into an inert subtree).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) buttonRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
    // Selected values stay visible even when they don't match the search, so
    // you can always see and undo what you've applied.
    const chosen = new Set(selected);
    return [...matched].sort((a, b) => {
      const av = chosen.has(a) ? 0 : 1;
      const bv = chosen.has(b) ? 0 : 1;
      return av - bv || (counts.get(b) ?? 0) - (counts.get(a) ?? 0);
    });
  }, [options, query, selected, counts]);

  const toggle = (value: string) =>
    onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);

  return (
    <div className="facet" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className={selected.length ? 'facet-btn active' : 'facet-btn'}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="facet-label">{label}</span>
        {selected.length > 0 && <span className="facet-count">{selected.length}</span>}
        <span className="facet-caret" aria-hidden>
          ▾
        </span>
      </button>

      {open && box && createPortal(
        <div
          ref={popRef}
          className="facet-pop"
          id={listId}
          role="dialog"
          aria-label={`Filter by ${label}`}
          style={{ left: box.left, top: box.top, width: box.width, maxHeight: box.maxH }}
        >
          <input
            ref={searchRef}
            type="search"
            className="facet-search"
            placeholder={`Search ${label.toLowerCase()}…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="facet-list">
            {visible.length === 0 && <p className="facet-none muted">No matches</p>}
            {visible.map((o) => (
              <label key={o} className="facet-opt" title={o}>
                <input
                  type="checkbox"
                  checked={selected.includes(o)}
                  onChange={() => toggle(o)}
                />
                <span className="facet-opt-name">{o}</span>
                <span className="facet-opt-count muted">{counts.get(o) ?? 0}</span>
              </label>
            ))}
          </div>
          {selected.length > 0 && (
            <button type="button" className="facet-clear" onClick={() => onChange([])}>
              Clear {selected.length} selected
            </button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
