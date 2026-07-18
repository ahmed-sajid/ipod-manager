import { contextBridge, ipcRenderer } from 'electron';

export interface UITrack {
  devicePath: string;
  title: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  sizeBytes: number;
}

export interface UIDevice {
  kind: 'ready';
  name: string;
  root: string;
  writable: boolean;
  reason?: string;
  modelName?: string;
  capacityBytes: number;
  freeBytes: number;
  tracks: UITrack[];
}

/** Nothing plugged in -- the only state with no explanation to give. */
export interface UIEmpty {
  kind: 'empty';
}

/** Something IS there; these carry why we can't use it. */
export interface UIProblem {
  kind: 'wedged' | 'not-an-ipod' | 'unsupported' | 'mounting';
  title: string;
  detail: string;
}

export type UIStatus = UIDevice | UIEmpty | UIProblem;

/** Auto-update UI state pushed from main. */
export type UIUpdateStatus =
  | { state: 'downloading'; version?: string; percent?: number }
  | { state: 'ready'; version: string }
  | { state: 'manual'; version: string; url: string };

/** A song the user picked that didn't fit, still waiting for room. */
export interface UIPendingSong {
  sourcePath: string;
  file: string;
  title: string;
  artist?: string;
  sizeBytes: number;
}

export interface UIPending {
  songs: UIPendingSong[];
  neededBytes: number;
  freeBytes: number;
  /** Bytes to free before everything waiting would fit. 0 = there's room now. */
  shortfallBytes: number;
}

/** A song in the local library (source folders), as shown in the Library tab. */
export interface UILocalSong {
  path: string;
  sizeBytes: number;
  title: string;
  artist?: string;
  album?: string;
  genre?: string;
  year?: number;
  durationSec?: number;
  key: string | null;
  onDevice: boolean;
}

export interface UIFacets {
  artists: string[];
  albums: string[];
  genres: string[];
  years: number[];
}

export interface UISnapshot {
  id: string;
  name: string;
  createdAt: number;
  songCount: number;
  totalBytes: number;
}

export interface UISnapshotPlan {
  keep: number;
  remove: number;
  add: number;
  missing: string[];
  addBytes: number;
  removeBytes: number;
}

const api = {
  getDevice: (): Promise<UIStatus> => ipcRenderer.invoke('device:get'),
  // Local library
  getSources: (): Promise<string[]> => ipcRenderer.invoke('sources:get'),
  addSource: (): Promise<string[]> => ipcRenderer.invoke('sources:add'),
  removeSource: (folder: string): Promise<string[]> => ipcRenderer.invoke('sources:remove', folder),
  scanLibrary: (): Promise<{ songs: UILocalSong[]; facets: UIFacets }> =>
    ipcRenderer.invoke('local:scan'),
  getLibrary: (): Promise<{
    songs: UILocalSong[];
    facets: UIFacets;
    enrichMode: 'deepseek' | 'musicbrainz';
    enrichable: number;
  }> => ipcRenderer.invoke('local:get'),
  enrich: (): Promise<{ checked: number; filled: number }> => ipcRenderer.invoke('local:enrich'),
  // Settings
  getSettings: (): Promise<{
    deepseekKeySet: boolean;
    encryptionAvailable: boolean;
    logPath: string;
    compression: 'off' | 192 | 160 | 128;
  }> => ipcRenderer.invoke('settings:get'),
  setDeepseekKey: (key: string | null): Promise<{ deepseekKeySet: boolean }> =>
    ipcRenderer.invoke('settings:set-deepseek', key),
  setCompression: (level: 'off' | 192 | 160 | 128): Promise<{ compression: 'off' | 192 | 160 | 128 }> =>
    ipcRenderer.invoke('settings:set-compression', level),
  compressDevice: (
    level: 'off' | 192 | 160 | 128,
  ): Promise<{ processed: number; shrunk: number; freedBytes: number }> =>
    ipcRenderer.invoke('library:compress-device', level),
  showLogs: (): Promise<void> => ipcRenderer.invoke('settings:show-logs'),
  addPaths: (paths: string[], quality?: 'off' | 192 | 160 | 128) =>
    ipcRenderer.invoke('local:add-paths', paths, quality),
  replaceWith: (paths: string[]) => ipcRenderer.invoke('library:replace-with', paths),
  // Snapshots
  listSnapshots: (): Promise<UISnapshot[]> => ipcRenderer.invoke('snapshots:list'),
  saveCurrentSnapshot: (name: string): Promise<UISnapshot[]> =>
    ipcRenderer.invoke('snapshots:save-current', name),
  saveSnapshotFromPaths: (name: string, paths: string[]): Promise<UISnapshot[]> =>
    ipcRenderer.invoke('snapshots:save-paths', name, paths),
  deleteSnapshot: (id: string): Promise<UISnapshot[]> => ipcRenderer.invoke('snapshots:delete', id),
  exportSnapshot: (id: string): Promise<{ saved: boolean; path?: string }> =>
    ipcRenderer.invoke('snapshots:export', id),
  importSnapshot: (): Promise<{
    imported: boolean;
    name?: string;
    songCount?: number;
    summaries: UISnapshot[];
  }> => ipcRenderer.invoke('snapshots:import'),
  planSnapshot: (id: string): Promise<UISnapshotPlan> => ipcRenderer.invoke('snapshots:plan', id),
  applySnapshot: (
    id: string,
  ): Promise<{ kept: number; removed: number; added: number; skipped: number; missing: string[] }> =>
    ipcRenderer.invoke('snapshots:apply', id),
  addSongs: () => ipcRenderer.invoke('library:add'),
  removeSongs: (devicePaths: string[]) => ipcRenderer.invoke('library:remove', devicePaths),
  backup: () => ipcRenderer.invoke('library:backup'),
  getPending: (): Promise<UIPending> => ipcRenderer.invoke('pending:get'),
  addPending: () => ipcRenderer.invoke('pending:add'),
  clearPending: () => ipcRenderer.invoke('pending:clear'),
  onPendingChanged: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on('pending:changed', h);
    return () => ipcRenderer.removeListener('pending:changed', h);
  },
  onDeviceChanged: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on('device:changed', h);
    return () => ipcRenderer.removeListener('device:changed', h);
  },
  onProgress: (
    cb: (p: { done: number; total: number; name: string; freeBytes: number }) => void,
  ) => {
    const h = (
      _e: unknown,
      p: { done: number; total: number; name: string; freeBytes: number },
    ) => cb(p);
    ipcRenderer.on('library:progress', h);
    return () => ipcRenderer.removeListener('library:progress', h);
  },
  /** Long main-process work (e.g. the Edit > Remove Duplicates scan). */
  onBusy: (cb: (message: string | null) => void) => {
    const h = (_e: unknown, m: string | null) => cb(m);
    ipcRenderer.on('library:busy', h);
    return () => ipcRenderer.removeListener('library:busy', h);
  },
  // Auto-update
  onUpdateStatus: (cb: (s: UIUpdateStatus) => void) => {
    const h = (_e: unknown, s: UIUpdateStatus) => cb(s);
    ipcRenderer.on('update:status', h);
    return () => ipcRenderer.removeListener('update:status', h);
  },
  installUpdate: (): Promise<void> => ipcRenderer.invoke('update:install'),
  openReleases: (): Promise<void> => ipcRenderer.invoke('update:open-releases'),
};

contextBridge.exposeInMainWorld('ipod', api);

export type IpodApi = typeof api;
