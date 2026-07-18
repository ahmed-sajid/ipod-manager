/**
 * App configuration and snapshots, persisted as one JSON file in userData.
 *
 * Snapshots are the app's central promise -- "my Monday setup" must survive a
 * crash, so every mutation saves via temp-file + rename (atomic on NTFS/FAT).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * One song as a snapshot remembers it.
 *
 * Identity is the dedupe key (artist|title) when tagged; untagged songs fall
 * back to exact size matching. sourcePath records where the file lived locally
 * so an apply can copy it back -- but it's a hint, not a requirement; the song
 * may also simply still be on the device.
 */
export interface SnapshotSong {
  key: string | null;
  title: string;
  artist?: string;
  album?: string;
  sizeBytes: number;
  sourcePath?: string;
}

export interface Snapshot {
  id: string;
  name: string;
  createdAt: number;
  songs: SnapshotSong[];
}

export interface AppConfig {
  sourceFolders: string[];
  snapshots: Snapshot[];
  /**
   * DeepSeek API key, encrypted with the OS keystore (DPAPI on Windows) and
   * base64-encoded, prefixed "enc:". Plaintext with prefix "plain:" only when
   * OS encryption is unavailable. The renderer is never shown the key --
   * only whether one is set.
   */
  deepseekKey?: string;
  /**
   * Compression ceiling for songs going onto the device: 'off', 192, 160, 128
   * (kbps). 'off' still strips album art (useless on a screenless Shuffle);
   * a number also caps audio bitrate downward. Never touches source files.
   */
  compression?: 'off' | 192 | 160 | 128;
}

const DEFAULTS: AppConfig = { sourceFolders: [], snapshots: [], compression: 'off' };

export class Store {
  readonly path: string;
  data: AppConfig;

  constructor(path: string) {
    this.path = path;
    this.data = { ...DEFAULTS };
    try {
      if (existsSync(path)) {
        const raw = JSON.parse(readFileSync(path, 'utf8'));
        this.data = {
          sourceFolders: Array.isArray(raw.sourceFolders) ? raw.sourceFolders : [],
          snapshots: Array.isArray(raw.snapshots) ? raw.snapshots : [],
          deepseekKey: typeof raw.deepseekKey === 'string' ? raw.deepseekKey : undefined,
          compression: [192, 160, 128, 'off'].includes(raw.compression) ? raw.compression : 'off',
        };
      }
    } catch (e) {
      // A corrupt config must not brick the app; start fresh but say so.
      console.warn(`[store] could not read ${path}, starting fresh:`, e);
    }
  }

  save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path);
  }
}
