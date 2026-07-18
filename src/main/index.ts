import {
  app,
  BrowserWindow,
  Menu,
  MenuItemConstructorOptions,
  dialog,
  ipcMain,
  safeStorage,
  shell,
} from 'electron';
import { appendFile } from 'node:fs/promises';
import { statfsSync } from 'node:fs';
import { join } from 'node:path';
import { Device } from './device/detect';
import { currentStatus, Status } from './device/status';
import {
  addTracks,
  compressDevice,
  estimateSizes,
  findDuplicates,
  listTracks,
  planFit,
  removeTracks,
  backupLibrary,
  SPACE_RESERVE_BYTES,
  Skipped,
  Track,
  type FitPlan,
} from './library/library';
import type { Quality } from './library/transcode';
import { PLAYABLE } from './formats/itunessd';
import { Store } from './store';
import { LocalLibrary } from './library/local';
import { enrichYears, sweepMetadata } from './library/enrich';
import {
  captureSnapshot,
  planApply,
  serializeSnapshot,
  parseSnapshotFile,
  InvalidSnapshotFile,
} from './library/snapshots';
import { initUpdater, installUpdate, openReleasesPage } from './updater';
import { readFile, writeFile } from 'node:fs/promises';

let win: BrowserWindow | null = null;
let current: Device | null = null;
let store: Store;
let library: LocalLibrary;

// ---------------------------------------------------------------------------
// Stability plumbing
// ---------------------------------------------------------------------------

/** Persistent log, so the next "it crashed" comes with evidence. */
function log(msg: string): void {
  const line = `${new Date().toISOString()} ${msg}\n`;
  console.log(line.trim());
  try {
    void appendFile(join(app.getPath('userData'), 'ipod-manager.log'), line);
  } catch {
    /* logging must never be the thing that breaks */
  }
}

process.on('uncaughtException', (e) => {
  log(`UNCAUGHT ${e.stack ?? e.message}`);
});
process.on('unhandledRejection', (r) => {
  log(`UNHANDLED REJECTION ${r instanceof Error ? r.stack : String(r)}`);
});

/**
 * One mutating operation at a time.
 *
 * Adds, removals, snapshot applies and scans all touch the same device and
 * caches; two at once corrupt each other's view (and an earlier bug had the
 * device poll re-reading the iPod over USB WHILE songs were copying to it,
 * so every add ran against its own I/O contention). The poll checks this
 * flag and stays quiet while an operation runs.
 */
let opLock: string | null = null;

async function runExclusive<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (opLock) throw new Error(`Still busy ${opLock} — try again when it finishes.`);
  opLock = label;
  log(`op start: ${label}`);
  try {
    return await fn();
  } catch (e) {
    log(`op FAILED: ${label}: ${e instanceof Error ? e.message : e}`);
    throw e;
  } finally {
    opLock = null;
    log(`op end: ${label}`);
  }
}

/** Rate-limit progress IPC: hundreds of events per second just melt the UI. */
function throttled<T>(ms: number, send: (v: T) => void): (v: T, force?: boolean) => void {
  let last = 0;
  return (v, force = false) => {
    const now = Date.now();
    if (force || now - last >= ms) {
      last = now;
      send(v);
    }
  };
}

/**
 * The last track list we read, with tags.
 *
 * Reading tags means reading from the iPod over USB 2.0 -- ~9 s cold for a
 * 440 MB library. The list only changes when we change it, so hold onto it and
 * hand it to operations that would otherwise re-read the whole device.
 */
let cachedTracks: { root: string; paths: string; tracks: Track[] } | null = null;

/**
 * Songs the user picked that didn't fit.
 *
 * Kept so "5 songs didn't fit" is a state you can act on rather than a message
 * that scrolls away. Free up room and they go on -- no re-picking them out of
 * Explorer.
 */
let pending: Skipped[] = [];

const fmtMB = (b: number) =>
  b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;

function trackSignature(d: Device): string {
  return d.tracks.map((t) => t.path).join('|');
}

async function tracksFor(d: Device): Promise<Track[]> {
  const paths = trackSignature(d);
  if (cachedTracks && cachedTracks.root === d.root && cachedTracks.paths === paths) {
    return cachedTracks.tracks;
  }
  const tracks = await listTracks(d);
  cachedTracks = { root: d.root, paths, tracks };
  return tracks;
}

function withSpace(device: Device): Device {
  try {
    const s = statfsSync(device.root);
    device.capacityBytes = s.blocks * s.bsize;
    device.freeBytes = s.bfree * s.bsize;
  } catch {
    /* space is cosmetic; don't fail the whole scan over it */
  }
  return device;
}

/**
 * The USB explanation probe (PowerShell shell-out) costs ~300-500 ms, so the
 * poll only runs it every USB_PROBE_GAP_MS and reuses the last explanation in
 * between. An explicit device:get (user-initiated) always probes.
 */
const USB_PROBE_GAP_MS = 8000;
let lastUsbProbeAt = 0;
let lastProblemStatus: Status | null = null;

async function scan(forceProbe = false): Promise<Status> {
  const probe = forceProbe || Date.now() - lastUsbProbeAt >= USB_PROBE_GAP_MS;
  let status = await currentStatus(probe);

  if (status.kind === 'ready') {
    lastProblemStatus = null;
    current = withSpace(status.device);
    return status;
  }

  current = null;
  if (probe) {
    lastUsbProbeAt = Date.now();
    lastProblemStatus = status.kind === 'empty' ? null : status;
  } else if (status.kind === 'empty' && lastProblemStatus) {
    // Between probes, keep telling the truth we last established (e.g. the
    // wedge message) instead of flickering to "plug in your iPod".
    status = lastProblemStatus;
  }
  return status;
}

/** A short signature of what we see, so we only redraw when it truly changes. */
function signature(s: Status): string {
  return s.kind === 'ready' ? `ready:${s.device.root}:${s.device.tracks.length}` : s.kind;
}

/**
 * Scan for duplicates already on the device and offer to remove them.
 *
 * Deleting is never automatic: we say exactly how many and what we'd keep, and
 * the user confirms. "Remove Duplicates" that silently eats files is how an app
 * loses someone's trust the first time it guesses wrong.
 */
async function runDedupe(): Promise<void> {
  if (!win) return;

  if (!current) {
    await dialog.showMessageBox(win, {
      type: 'info',
      message: 'No iPod connected',
      detail: 'Plug in your iPod and try again.',
      buttons: ['OK'],
    });
    return;
  }

  if (!current.writable) {
    await dialog.showMessageBox(win, {
      type: 'info',
      message: "This iPod is read-only",
      detail: current.reason ?? "This app can't safely change this iPod.",
      buttons: ['OK'],
    });
    return;
  }

  // Hashing the library takes seconds. Tell the window, or the app just sits
  // there looking dead while a menu action runs.
  win.webContents.send('library:busy', 'Looking for duplicates…');

  let groups: Awaited<ReturnType<typeof findDuplicates>>;
  try {
    groups = await findDuplicates(current, await tracksFor(current));
  } catch (e) {
    await dialog.showMessageBox(win, {
      type: 'error',
      message: "Couldn't check for duplicates",
      detail: e instanceof Error ? e.message : String(e),
      buttons: ['OK'],
    });
    return;
  } finally {
    win.webContents.send('library:busy', null);
  }

  const doomed = groups.flatMap((g) => g.remove);
  if (doomed.length === 0) {
    await dialog.showMessageBox(win, {
      type: 'info',
      message: 'No duplicates found',
      detail: 'Every song on your iPod is already unique.',
      buttons: ['OK'],
    });
    return;
  }

  // Show what we'd remove, so a wrong guess is visible BEFORE it happens.
  const preview = groups
    .slice(0, 8)
    .map((g) => {
      const who = g.keep.artist ? `${g.keep.artist} — ${g.keep.title}` : g.keep.title;
      const copies = g.remove.length === 1 ? 'extra copy' : `${g.remove.length} extra copies`;
      return `• ${who}  (${copies})`;
    })
    .join('\n');

  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    message: `Remove ${doomed.length} duplicate ${doomed.length === 1 ? 'song' : 'songs'}?`,
    detail:
      `One copy of each song stays on your iPod.\n\n${preview}` +
      (groups.length > 8 ? `\n…and ${groups.length - 8} more` : ''),
    buttons: ['Remove duplicates', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) return;

  try {
    await runExclusive('removing duplicates', () =>
      removeTracks(current!, doomed.map((t) => t.devicePath)),
    );
  } catch (e) {
    await dialog.showMessageBox(win, {
      type: 'error',
      message: "Couldn't remove the duplicates",
      detail: e instanceof Error ? e.message : String(e),
      buttons: ['OK'],
    });
    return;
  }

  win.webContents.send('device:changed');
  await dialog.showMessageBox(win, {
    type: 'info',
    message: `Removed ${doomed.length} duplicate ${doomed.length === 1 ? 'song' : 'songs'}`,
    detail: 'One copy of each song is still on your iPod.',
    buttons: ['OK'],
  });
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [{ role: 'appMenu' as const }]
      : []),
    { role: 'fileMenu' },
    {
      label: 'Edit',
      submenu: [
        { label: 'Remove Duplicate Songs…', click: () => void runDedupe() },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
      ],
    },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 820,
    height: 620,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: 'iPod Manager',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.once('ready-to-show', () => win?.show());

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  // Poll for plug/unplug. Fully async, throttled, and SILENT while an
  // operation runs -- an earlier version re-read the iPod over USB while
  // songs were copying to it, so every add fought its own poll for the cable.
  let last = '';
  let polling = false;
  setInterval(async () => {
    if (opLock || polling) return;
    polling = true;
    try {
      const sig = signature(await scan());
      if (sig !== last) {
        last = sig;
        win?.webContents.send('device:changed');
      }
    } catch (e) {
      log(`poll error: ${e instanceof Error ? e.message : e}`);
    } finally {
      polling = false;
    }
  }, 2500);
}

ipcMain.handle('device:get', async () => {
  // A user-initiated refresh always gets a fresh look, including USB. But if
  // an operation is mid-flight, answer from what we know rather than reading
  // the device out from under it.
  const status: Status = opLock && current ? { kind: 'ready', device: current } : await scan(!opLock);

  if (status.kind !== 'ready') {
    // Every non-ready state carries its own explanation. Never fall through to
    // an implied "nothing is plugged in".
    return status.kind === 'empty'
      ? { kind: 'empty' as const }
      : { kind: status.kind, title: status.title, detail: status.detail };
  }

  const d = status.device;
  return {
    kind: 'ready' as const,
    name: d.name,
    root: d.root,
    writable: d.writable,
    reason: d.reason,
    modelName: d.model?.name,
    capacityBytes: d.capacityBytes,
    freeBytes: d.freeBytes,
    tracks: await tracksFor(d),
  };
});

/** Copy `files`, streaming progress, and remember anything that didn't fit. */
async function runAdd(files: string[], quality?: Quality) {
  const q = quality ?? store.data.compression ?? 'off';
  const known = await tracksFor(current!);
  // Drive the global indicator: this label shows on whatever tab you're on.
  win?.webContents.send(
    'library:busy',
    q === 'off' ? 'Adding songs…' : `Adding songs (compressing to ${q}k)…`,
  );
  const sendProgress = throttled(120, (p: unknown) =>
    win?.webContents.send('library:progress', p),
  );
  let result;
  try {
    result = await addTracks(
      current!,
      files,
      (p) => sendProgress(p, p.done === p.total),
      known,
      q,
    );
  } finally {
    win?.webContents.send('library:busy', null);
  }

  // Space failures become pending work; other skips are just reported.
  const didntFit = result.skipped.filter((s) => s.code === 'no-space');
  const byPath = new Set(pending.map((p) => p.sourcePath));
  pending.push(...didntFit.filter((s) => !byPath.has(s.sourcePath)));

  win?.webContents.send('pending:changed');
  return result;
}

ipcMain.handle('library:add', async () => {
  if (!current) throw new Error('No iPod connected.');
  const res = await dialog.showOpenDialog(win!, {
    title: 'Add songs to your iPod',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Music', extensions: Object.keys(PLAYABLE) }],
  });
  if (res.canceled || !res.filePaths.length) return { added: [], skipped: [] };

  // We cannot constrain the OS file dialog -- it's Explorer's window, and we
  // only learn the selection after it closes. So check the moment it does,
  // BEFORE copying, rather than reporting "N didn't fit" at the end.
  let quality = store.data.compression ?? 'off';

  // Estimate at the CURRENT quality (also warms the tag cache for the add).
  win?.webContents.send('library:busy', 'Checking sizes…');
  let sizes = await estimateSizes(res.filePaths, quality);
  win?.webContents.send('library:busy', null);
  let plan = planFit(res.filePaths, current.freeBytes, (f) => sizes.get(f) ?? 0);

  if (plan.overflow.length > 0) {
    // The real lever for "fit more songs" is compression. If it isn't already
    // on, offer it FIRST -- and compute whether 128 kbps would make everything
    // fit, so the offer is concrete, not hopeful.
    if (quality === 'off') {
      // Pick the HIGHEST quality that makes everything fit -- prefer keeping
      // songs untouched. Only drop toward 128 if the higher tiers can't fit.
      const ladder: Quality[] = [192, 160, 128];
      let chosen: { q: Quality; sizes: Map<string, number>; plan: FitPlan } | null = null;
      let best: { q: Quality; sizes: Map<string, number>; plan: FitPlan } | null = null;
      for (const q of ladder) {
        const est = await estimateSizes(res.filePaths, q);
        const p = planFit(res.filePaths, current.freeBytes, (f) => est.get(f) ?? 0);
        best = { q, sizes: est, plan: p }; // remember the lowest tier tried
        if (p.overflow.length === 0) {
          chosen = best;
          break;
        }
      }

      const fitAll = !!chosen;
      const use = chosen ?? best!; // if none fit fully, offer the most-fitting
      const qLabel = use.q === 192 ? 'High (~190k)' : use.q === 160 ? 'Balanced (~165k)' : 'Space saver (~130k)';

      const { response } = await dialog.showMessageBox(win!, {
        type: 'question',
        message: `Your ${res.filePaths.length} songs won't all fit`,
        detail:
          `They need about ${fmtMB(plan.totalBytes)}, but your iPod has ${fmtMB(current.freeBytes)} free.\n\n` +
          (fitAll
            ? `Compressing at "${qLabel}" makes ALL ${res.filePaths.length} fit — and most of your songs stay untouched at that setting. Album art is removed; your original files aren't changed.`
            : `Even compressed, they won't all fit. "${qLabel}" fits about ${use.plan.fits.length} of them (vs ${plan.fits.length} at full size). The rest wait in a list. Your originals aren't changed.`),
        buttons: [
          fitAll ? `Compress & add all (${qLabel})` : `Compress & add ~${use.plan.fits.length}`,
          `Add the ${plan.fits.length} that fit now`,
          'Cancel',
        ],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 2) return { added: [], skipped: [] };
      if (response === 0) {
        quality = use.q;
        sizes = use.sizes;
        plan = use.plan;
      }
    } else {
      // Compression already on and still overflowing: just confirm the split.
      const { response } = await dialog.showMessageBox(win!, {
        type: 'warning',
        message: `${plan.overflow.length} of ${res.filePaths.length} songs won't fit`,
        detail:
          `Even compressed to ${quality} kbps, they need more room than the ` +
          `${fmtMB(current.freeBytes)} free.\n\nAbout ${plan.fits.length} will fit; the rest go ` +
          `to a waiting list so you can make room and add them without re-picking.`,
        buttons: [`Add the ${plan.fits.length} that fit`, 'Cancel'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response !== 0) return { added: [], skipped: [] };
    }
  }

  return runExclusive('adding songs', () => runAdd(res.filePaths, quality));
});

ipcMain.handle('pending:get', async () => {
  // Re-read free space: the whole point of this view is to watch it grow as
  // the user removes songs, so a cached number would defeat it.
  if (current) withSpace(current);
  const neededBytes = pending.reduce((a, p) => a + p.sizeBytes, 0);
  const usable = current ? Math.max(0, current.freeBytes - SPACE_RESERVE_BYTES) : 0;
  return {
    songs: pending.map((p) => ({
      sourcePath: p.sourcePath,
      file: p.file,
      title: p.title ?? p.file,
      artist: p.artist,
      sizeBytes: p.sizeBytes,
    })),
    neededBytes,
    freeBytes: current?.freeBytes ?? 0,
    /** How much to free before everything waiting would fit. */
    shortfallBytes: Math.max(0, neededBytes - usable),
  };
});

ipcMain.handle('pending:add', async () => {
  if (!current) throw new Error('No iPod connected.');
  return runExclusive('adding waiting songs', () => {
    const files = pending.map((p) => p.sourcePath);
    pending = []; // runAdd re-adds anything that still doesn't fit
    return runAdd(files);
  });
});

ipcMain.handle('pending:clear', async () => {
  pending = [];
  win?.webContents.send('pending:changed');
  return { ok: true };
});

// ---------------------------------------------------------------------------
// Settings: DeepSeek key (encrypted at rest, never sent to the renderer)
// ---------------------------------------------------------------------------

function getDeepseekKey(): string | null {
  const stored = store.data.deepseekKey;
  if (stored?.startsWith('enc:')) {
    try {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
    } catch (e) {
      log(`could not decrypt DeepSeek key: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }
  if (stored?.startsWith('plain:')) return stored.slice(6);
  return process.env.DEEPSEEK_API_KEY ?? null;
}

ipcMain.handle('settings:get', async () => ({
  deepseekKeySet: !!getDeepseekKey(),
  encryptionAvailable: safeStorage.isEncryptionAvailable(),
  logPath: join(app.getPath('userData'), 'ipod-manager.log'),
  compression: store.data.compression ?? 'off',
}));

ipcMain.handle('settings:set-compression', async (_e, level: Quality) => {
  store.data.compression = level;
  store.save();
  return { compression: level };
});

ipcMain.handle('settings:set-deepseek', async (_e, key: string | null) => {
  if (!key?.trim()) {
    delete store.data.deepseekKey;
  } else if (safeStorage.isEncryptionAvailable()) {
    store.data.deepseekKey = 'enc:' + safeStorage.encryptString(key.trim()).toString('base64');
  } else {
    // No OS keystore (rare): store plainly rather than refuse, but say so.
    log('WARNING: OS encryption unavailable, DeepSeek key stored unencrypted');
    store.data.deepseekKey = 'plain:' + key.trim();
  }
  store.save();
  return { deepseekKeySet: !!getDeepseekKey() };
});

ipcMain.handle('settings:show-logs', async () => {
  shell.showItemInFolder(join(app.getPath('userData'), 'ipod-manager.log'));
});

// ---------------------------------------------------------------------------
// Local library: source folders, scanning, enrichment
// ---------------------------------------------------------------------------

ipcMain.handle('sources:get', async () => store.data.sourceFolders);

ipcMain.handle('sources:add', async () => {
  const res = await dialog.showOpenDialog(win!, {
    title: 'Add a music folder',
    properties: ['openDirectory', 'multiSelections'],
  });
  for (const p of res.filePaths ?? []) {
    if (!store.data.sourceFolders.some((f) => f.toLowerCase() === p.toLowerCase())) {
      store.data.sourceFolders.push(p);
    }
  }
  store.save();
  return store.data.sourceFolders;
});

ipcMain.handle('sources:remove', async (_e, folder: string) => {
  store.data.sourceFolders = store.data.sourceFolders.filter((f) => f !== folder);
  store.save();
  return store.data.sourceFolders;
});

/** Mark which library songs are currently on the device. */
function withOnDevice(songs: LocalLibrary['songs']) {
  const keys = new Set<string>();
  const sizes = new Set<number>();
  if (current && cachedTracks?.root === current.root) {
    for (const t of cachedTracks.tracks) {
      const k = t.artist && t.title ? `${t.artist.trim().toLowerCase()}|${t.title.trim().toLowerCase()}` : null;
      if (k) keys.add(k.replace(/\s+/g, ' '));
      sizes.add(t.sizeBytes);
    }
  }
  return songs.map((s) => ({
    ...s,
    onDevice: s.key ? keys.has(s.key) : sizes.has(s.sizeBytes),
  }));
}

ipcMain.handle('local:scan', async () =>
  runExclusive('scanning music folders', async () => {
    win?.webContents.send('library:busy', 'Scanning your music folders…');
    const sendBusy = throttled(250, (m: string) => win?.webContents.send('library:busy', m));
    try {
      await library.scan(store.data.sourceFolders, (done, total, name) => {
        if (total > 0) sendBusy(`Reading tags… ${done}/${total} ${name}`, done === total);
      });
    } finally {
      win?.webContents.send('library:busy', null);
    }
    return { songs: withOnDevice(library.songs), facets: library.facets() };
  }),
);

ipcMain.handle('local:get', async () => {
  const mode = getDeepseekKey() ? ('deepseek' as const) : ('musicbrainz' as const);
  return {
    songs: withOnDevice(library.songs),
    facets: library.facets(),
    enrichMode: mode,
    enrichable: mode === 'deepseek' ? library.missingMeta().length : library.missingYear().length,
  };
});

/**
 * Fill in missing metadata. With a DeepSeek key: one batched sweep completes
 * whatever's missing (year, album, genre, artist) from whatever's known.
 * Without: MusicBrainz fills years only, one lookup per second.
 */
ipcMain.handle('local:enrich', async () =>
  runExclusive('filling in song info', async () => {
    const key = getDeepseekKey();
    const sendBusy = throttled(250, (m: string | null) => win?.webContents.send('library:busy', m));
    let result = { checked: 0, filled: 0 };

    try {
      if (key) {
        const targets = library.missingMeta();
        if (!targets.length) return result;
        sendBusy(`Asking DeepSeek about ${targets.length} songs…`, true);
        const answers = await sweepMetadata(
          targets.map((s) => ({
            path: s.path,
            title: s.title,
            artist: s.artist,
            album: s.album,
            genre: s.genre,
            year: s.year,
          })),
          key,
        );
        for (const [path, fields] of answers) {
          library.applyEnrichment(path, fields);
          if (Object.keys(fields).length) result.filled++;
        }
        result.checked = answers.size;
      } else {
        const targets = library.missingYear().map((s) => ({
          path: s.path,
          artist: s.artist!,
          title: s.title,
        }));
        if (!targets.length) return result;
        const r = await enrichYears(
          targets,
          (x) => library.setYear(x.path, x.year),
          (done, total, name) => {
            if (name) sendBusy(`Looking up years… ${done}/${total} · ${name}`);
          },
        );
        result = { checked: r.checked, filled: r.found };
      }
    } catch (e) {
      // Network trouble mid-run: keep what we learned, report how far we got.
      log(`enrich stopped early: ${e instanceof Error ? e.message : e}`);
    } finally {
      library.flush();
      win?.webContents.send('library:busy', null);
    }
    return result;
  }),
);

/** Add specific local files to the iPod (from the Library tab or a snapshot). */
ipcMain.handle('local:add-paths', async (_e, paths: string[], quality?: Quality) => {
  if (!current) throw new Error('No iPod connected.');
  // Remember the chosen quality as the new default, so the Library dropdown and
  // Settings agree and the choice sticks.
  if (quality !== undefined && quality !== store.data.compression) {
    store.data.compression = quality;
    store.save();
  }
  return runExclusive('adding songs', () => runAdd(paths, quality));
});

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

function snapshotSummaries() {
  return store.data.snapshots.map((s) => ({
    id: s.id,
    name: s.name,
    createdAt: s.createdAt,
    songCount: s.songs.length,
    totalBytes: s.songs.reduce((a, x) => a + x.sizeBytes, 0),
  }));
}

ipcMain.handle('snapshots:list', async () => snapshotSummaries());

ipcMain.handle('snapshots:save-current', async (_e, name: string) => {
  if (!current) throw new Error('No iPod connected.');
  const tracks = await tracksFor(current);
  const snap = captureSnapshot(name, tracks, library.songs);
  store.data.snapshots.push(snap);
  store.save();
  return snapshotSummaries();
});

/** Save a snapshot from local file paths (the randomizer uses this). */
ipcMain.handle('snapshots:save-paths', async (_e, name: string, paths: string[]) => {
  const byPath = new Map(library.songs.map((s) => [s.path, s]));
  const songs = paths.flatMap((p) => {
    const s = byPath.get(p);
    return s
      ? [{ key: s.key, title: s.title, artist: s.artist, album: s.album, sizeBytes: s.sizeBytes, sourcePath: s.path }]
      : [];
  });
  store.data.snapshots.push({
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    createdAt: Date.now(),
    songs,
  });
  store.save();
  return snapshotSummaries();
});

ipcMain.handle('snapshots:delete', async (_e, id: string) => {
  store.data.snapshots = store.data.snapshots.filter((s) => s.id !== id);
  store.save();
  return snapshotSummaries();
});

/** Export a snapshot to a portable .ipodsnap file (metadata only, a few KB). */
ipcMain.handle('snapshots:export', async (_e, id: string) => {
  const snap = store.data.snapshots.find((s) => s.id === id);
  if (!snap) throw new Error('Snapshot not found.');
  const safe = snap.name.replace(/[<>:"/\\|?*]/g, '').trim() || 'snapshot';
  const res = await dialog.showSaveDialog(win!, {
    title: 'Export snapshot',
    defaultPath: `${safe}.ipodsnap`,
    filters: [{ name: 'iPod Manager snapshot', extensions: ['ipodsnap'] }],
  });
  if (res.canceled || !res.filePath) return { saved: false };
  await writeFile(res.filePath, serializeSnapshot(snap, Date.now()));
  return { saved: true, path: res.filePath };
});

/** Import a .ipodsnap file exported on another machine. */
ipcMain.handle('snapshots:import', async () => {
  const res = await dialog.showOpenDialog(win!, {
    title: 'Import snapshot',
    properties: ['openFile'],
    filters: [{ name: 'iPod Manager snapshot', extensions: ['ipodsnap', 'json'] }],
  });
  if (res.canceled || !res.filePaths.length) return { imported: false, summaries: snapshotSummaries() };

  let text: string;
  try {
    text = await readFile(res.filePaths[0], 'utf8');
  } catch {
    throw new Error("Couldn't read that file.");
  }

  let snap;
  try {
    snap = parseSnapshotFile(text, Date.now());
  } catch (e) {
    if (e instanceof InvalidSnapshotFile) throw e;
    throw new Error('That file could not be imported as a snapshot.');
  }

  store.data.snapshots.push(snap);
  store.save();
  return { imported: true, name: snap.name, songCount: snap.songs.length, summaries: snapshotSummaries() };
});

// ---------------------------------------------------------------------------
// Auto-update
// ---------------------------------------------------------------------------

ipcMain.handle('update:install', async () => installUpdate());
ipcMain.handle('update:open-releases', async () => openReleasesPage());

ipcMain.handle('snapshots:plan', async (_e, id: string) => {
  if (!current) throw new Error('No iPod connected.');
  const snap = store.data.snapshots.find((s) => s.id === id);
  if (!snap) throw new Error('Snapshot not found.');
  // Pass the local library so songs re-resolve by identity -- this is what
  // lets an imported snapshot restore on a machine with different file paths.
  const plan = planApply(snap, await tracksFor(current), library.songs);
  return {
    keep: plan.keep.length,
    remove: plan.remove.length,
    add: plan.add.length,
    missing: plan.missing.map((m) => (m.artist ? `${m.artist} — ${m.title}` : m.title)),
    addBytes: plan.addBytes,
    removeBytes: plan.removeBytes,
  };
});

ipcMain.handle('snapshots:apply', async (_e, id: string) => {
  if (!current) throw new Error('No iPod connected.');
  if (!current.writable) throw new Error(current.reason ?? 'This iPod is read-only.');
  const snap = store.data.snapshots.find((s) => s.id === id);
  if (!snap) throw new Error('Snapshot not found.');

  return runExclusive(`applying "${snap.name}"`, async () => {
    const plan = planApply(snap, await tracksFor(current!), library.songs);

    // Remove first: it frees the space the adds are about to need.
    if (plan.remove.length) {
      win?.webContents.send('library:busy', `Removing ${plan.remove.length} songs…`);
      await removeTracks(current!, plan.remove.map((t) => t.devicePath));
      withSpace(current!);
    }

    let result = { added: [] as Track[], skipped: [] as Skipped[] };
    try {
      if (plan.add.length) {
        result = await runAdd(plan.add.map((a) => a.sourcePath));
      }
    } finally {
      win?.webContents.send('library:busy', null);
      win?.webContents.send('device:changed');
    }

    return {
      kept: plan.keep.length,
      removed: plan.remove.length,
      added: result.added.length,
      skipped: result.skipped.length,
      missing: plan.missing.map((m) => (m.artist ? `${m.artist} — ${m.title}` : m.title)),
    };
  });
});

/** Replace the whole device with these local files (randomizer "replace"). */
ipcMain.handle('library:replace-with', async (_e, paths: string[]) => {
  if (!current) throw new Error('No iPod connected.');
  if (!current.writable) throw new Error(current.reason ?? 'This iPod is read-only.');

  return runExclusive('replacing iPod contents', async () => {
    const existing = current!.tracks.map((t) => t.path);
    if (existing.length) {
      win?.webContents.send('library:busy', `Removing ${existing.length} songs…`);
      await removeTracks(current!, existing);
      withSpace(current!);
      win?.webContents.send('library:busy', null);
    }
    return runAdd(paths);
  });
});

ipcMain.handle('library:remove', async (_e, devicePaths: string[]) => {
  if (!current) throw new Error('No iPod connected.');
  return runExclusive('removing songs', async () => {
    await removeTracks(current!, devicePaths);
    withSpace(current!); // free space just changed; the pending view watches it
    win?.webContents.send('pending:changed');
    return { ok: true };
  });
});

ipcMain.handle('library:compress-device', async (_e, level: Quality) => {
  if (!current) throw new Error('No iPod connected.');
  if (!current.writable) throw new Error(current.reason ?? 'This iPod is read-only.');
  return runExclusive('compressing songs on the iPod', async () => {
    const sendBusy = throttled(200, (m: string | null) => win?.webContents.send('library:busy', m));
    let r = { processed: 0, shrunk: 0, freedBytes: 0 };
    try {
      r = await compressDevice(current!, level, (done, total, name) => {
        if (name) sendBusy(`Compressing… ${done}/${total} · ${name}`);
      });
    } finally {
      win?.webContents.send('library:busy', null);
      withSpace(current!);
      cachedTracks = null; // sizes changed
      win?.webContents.send('device:changed');
    }
    return r;
  });
});

ipcMain.handle('library:backup', async () => {
  if (!current) throw new Error('No iPod connected.');
  const res = await dialog.showOpenDialog(win!, {
    title: 'Choose where to save a copy of your songs',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return { copied: 0 };
  const dest = join(res.filePaths[0], current.name.replace(/[<>:"/\\|?*]/g, '') || 'iPod Backup');
  return runExclusive('backing up', async () => ({
    copied: await backupLibrary(current!, dest),
    dest,
  }));
});

// Two instances would double-poll the device and fight over iTunesSD writes.
// (It also happened in practice: repeated dev launches left ghosts running.)
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(() => {
  // Windows groups taskbar icons and toast notifications by this id; without
  // it an installed Electron app shows as generic "Electron".
  if (process.platform === 'win32') app.setAppUserModelId('cc.harmonizerlabs.ipodmanager');

  const userData = app.getPath('userData');
  log('app start');
  store = new Store(join(userData, 'ipod-manager.json'));
  library = new LocalLibrary(join(userData, 'library-cache.json'));
  // Serve cached library immediately; the renderer triggers a rescan when the
  // Library tab opens, so startup never waits on a folder walk.
  library.scan(store.data.sourceFolders).catch((e) => console.warn('[library] initial scan:', e));

  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // Check for a newer release shortly after launch (packaged builds only).
  // Delayed so it never competes with first paint or the initial scan.
  setTimeout(() => {
    initUpdater(win, log, {
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    });
  }, 4000);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
