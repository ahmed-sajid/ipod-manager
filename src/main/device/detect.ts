/**
 * Find a connected iPod and decide whether we may write to it.
 *
 * The safety gate is a PROOF, not a whitelist. On connect we read the device's
 * real iTunesSD, parse it, rebuild it from the parsed data, and require the
 * result to be byte-identical to what Apple wrote. If it matches, we have
 * demonstrated -- against the actual bytes on this specific device -- that we
 * understand its format. If it doesn't, we refuse to write, whatever the model
 * claims to be.
 *
 * This is deliberately stronger than checking a USB product ID. A product ID
 * asserts compatibility; a round-trip demonstrates it. It also means a device
 * we've never seen can qualify itself, and a device we thought we supported
 * can disqualify itself if Apple shipped a variant we don't know about.
 */

import { existsSync, readFileSync } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSD, buildSD, SDEntry } from '../formats/itunessd';
import { DeviceModel, MODELS } from './registry';

export interface Device {
  /** Mount root, e.g. "D:\\" or "/Volumes/MOM'S SHUFF" */
  root: string;
  /** Volume label, shown to the user as the iPod's name. */
  name: string;
  /** True only if the round-trip proof passed. */
  writable: boolean;
  /** Plain-language explanation when writable is false. */
  reason?: string;
  model?: DeviceModel;
  tracks: SDEntry[];
  capacityBytes: number;
  freeBytes: number;
}

export const CONTROL_DIR = 'iPod_Control';

function sdPath(root: string): string {
  return join(root, CONTROL_DIR, 'iTunes', 'iTunesSD');
}

/**
 * Does a path exist, with a hard deadline?
 *
 * A sleeping network share (or a dying USB device) can make a single stat
 * hang for many seconds. Racing a timeout means one bad mount can never
 * stall device detection -- and since these run in parallel, the whole
 * letter sweep costs max(slowest, 800ms), not the sum.
 */
async function pathExists(p: string, timeoutMs = 800): Promise<boolean> {
  return Promise.race([
    access(p).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs)),
  ]);
}

export function looksLikeIPod(root: string): Promise<boolean> {
  return pathExists(join(root, CONTROL_DIR, 'iTunes'));
}

/** Candidate mount points, per platform. Plain filesystem -- no native code. */
export async function candidateRoots(): Promise<string[]> {
  if (process.platform === 'darwin') {
    try {
      const names = await readdir('/Volumes');
      return names.map((v) => join('/Volumes', v));
    } catch {
      return [];
    }
  }

  // Windows: probe all drive letters in parallel, each with its own deadline.
  const letters: string[] = [];
  for (let c = 'A'.charCodeAt(0); c <= 'Z'.charCodeAt(0); c++) {
    letters.push(`${String.fromCharCode(c)}:\\`);
  }
  const alive = await Promise.all(letters.map((l) => pathExists(l)));
  return letters.filter((_, i) => alive[i]);
}

/**
 * The proof. Returns null on success, or a user-facing reason on failure.
 */
export function verifyFormat(root: string): { ok: true; tracks: SDEntry[] } | { ok: false; reason: string } {
  const sd = sdPath(root);
  if (!existsSync(sd)) {
    return { ok: false, reason: "This iPod doesn't have a music database we recognise." };
  }

  let original: Buffer;
  try {
    original = readFileSync(sd);
  } catch {
    return { ok: false, reason: "Couldn't read this iPod's music database." };
  }

  let tracks: SDEntry[];
  try {
    tracks = parseSD(original);
  } catch {
    return {
      ok: false,
      reason: "This iPod stores its music list in a format this app doesn't understand yet.",
    };
  }

  // The gate: reproduce Apple's bytes exactly, or don't touch it.
  const rebuilt = buildSD(tracks);
  if (!rebuilt.equals(original)) {
    return {
      ok: false,
      reason:
        "This iPod's music list is a variant this app can't safely rewrite yet. " +
        'Reading is fine; adding or removing songs is disabled to avoid damaging it.',
    };
  }

  return { ok: true, tracks };
}

export function inspect(root: string, capacityBytes = 0, freeBytes = 0): Device {
  const name = deriveName(root);
  const result = verifyFormat(root);

  if (!result.ok) {
    return { root, name, writable: false, reason: result.reason, tracks: [], capacityBytes, freeBytes };
  }

  return {
    root,
    name,
    writable: true,
    model: MODELS.find((m) => m.id === 'shuffle-2g'),
    tracks: result.tracks,
    capacityBytes,
    freeBytes,
  };
}

function deriveName(root: string): string {
  if (process.platform === 'darwin') {
    const parts = root.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? 'iPod';
  }
  return root.replace(/\\$/, '');
}

/** All connected iPods. Usually zero or one. */
export async function findDevices(): Promise<Device[]> {
  const roots = await candidateRoots();
  const isIpod = await Promise.all(roots.map(looksLikeIPod));
  // verifyFormat inside inspect() reads only iTunesSD (~10 KB) -- cheap enough
  // to stay synchronous once we know the root really is an iPod.
  return roots.filter((_, i) => isIpod[i]).map((root) => inspect(root));
}
