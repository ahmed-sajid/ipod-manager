/**
 * Auto-update: detect a newer release and reinstall it.
 *
 * Windows: full self-update. electron-updater downloads the new NSIS installer
 * from the GitHub Release and installs it on quit, replacing the old version in
 * place -- this is the "detect an old version and reinstall properly" path.
 *
 * macOS: an UNSIGNED app cannot self-install (Squirrel.Mac refuses without a
 * code signature), so we only DETECT the new version and point the user at the
 * download. Auto-install would need a paid signing certificate.
 *
 * Dev builds have no installer to replace, so the whole thing is skipped.
 *
 * The update feed (owner/repo) is baked into app-update.yml at build time from
 * the electron-builder `publish` config, so this works identically on whichever
 * account published the build.
 */
import { BrowserWindow, shell } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { autoUpdater } from 'electron-updater';

export type UpdateStatus =
  | { state: 'downloading'; version?: string; percent?: number }
  | { state: 'ready'; version: string } // downloaded, restart to install (Windows)
  | { state: 'manual'; version: string; url: string }; // macOS: go download it

let releasesPageUrl = 'https://github.com/ahmed-sajid/ipod-manager/releases';

/** Read owner/repo from the bundled app-update.yml so the link is correct
 *  regardless of which account built the release. */
function resolveReleasesUrl(resourcesPath: string): string {
  try {
    const yml = readFileSync(join(resourcesPath, 'app-update.yml'), 'utf8');
    const owner = /^owner:\s*(.+)$/m.exec(yml)?.[1]?.trim();
    const repo = /^repo:\s*(.+)$/m.exec(yml)?.[1]?.trim();
    if (owner && repo) return `https://github.com/${owner}/${repo}/releases`;
  } catch {
    /* not packaged, or no feed config -- keep the default */
  }
  return releasesPageUrl;
}

export function initUpdater(
  win: BrowserWindow | null,
  log: (m: string) => void,
  opts: { isPackaged: boolean; resourcesPath: string },
): void {
  if (!opts.isPackaged) return; // nothing installed to replace in dev

  releasesPageUrl = resolveReleasesUrl(opts.resourcesPath);
  const isWin = process.platform === 'win32';

  // Only auto-download where we can actually install the result.
  autoUpdater.autoDownload = isWin;
  autoUpdater.autoInstallOnAppQuit = isWin;
  autoUpdater.logger = {
    info: (m: unknown) => log(`[updater] ${m}`),
    warn: (m: unknown) => log(`[updater] ${m}`),
    error: (m: unknown) => log(`[updater] ${m}`),
    debug: () => {},
  };

  autoUpdater.on('update-available', (info) => {
    log(`update available: ${info.version}`);
    if (isWin) {
      win?.webContents.send('update:status', { state: 'downloading', version: info.version });
    } else {
      win?.webContents.send('update:status', {
        state: 'manual',
        version: info.version,
        url: releasesPageUrl,
      });
    }
  });

  autoUpdater.on('download-progress', (p) => {
    win?.webContents.send('update:status', { state: 'downloading', percent: Math.round(p.percent) });
  });

  autoUpdater.on('update-downloaded', (info) => {
    log(`update downloaded: ${info.version}`);
    win?.webContents.send('update:status', { state: 'ready', version: info.version });
  });

  // An update failure must never take the app down -- it just means no update.
  autoUpdater.on('error', (e) => log(`update error: ${e instanceof Error ? e.message : e}`));

  autoUpdater
    .checkForUpdates()
    .catch((e) => log(`update check failed: ${e instanceof Error ? e.message : e}`));
}

/** Windows: quit and run the downloaded installer (replaces the old version). */
export function installUpdate(): void {
  autoUpdater.quitAndInstall();
}

/** macOS / fallback: open the Releases page to download the new version. */
export function openReleasesPage(): void {
  void shell.openExternal(releasesPageUrl);
}
