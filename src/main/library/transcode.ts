/**
 * Shrink songs before they go on the iPod, so far more fit.
 *
 * Two levers, discovered by measuring real downloads:
 *
 *  1. STRIP ARTWORK. Songs routinely carry a 1-4 MB embedded cover -- one real
 *     download was 96 kbps audio (~2.3 MB) under a 3.7 MB 1280x1280 PNG. The
 *     Shuffle has no screen, so the art is pure dead weight. Dropping it alone
 *     took that file to 37% of its size with ZERO audio change.
 *
 *  2. CAP BITRATE DOWNWARD ONLY. Target a ceiling; a file already at or below
 *     it keeps its audio bytes untouched (stream copy, no quality loss and no
 *     re-encode artifacts). Only files ABOVE the ceiling are re-encoded down.
 *     Never raise a low-bitrate file -- that's bigger AND worse, and it happens
 *     silently if you blindly force one bitrate.
 *
 * Originals are never modified: we always write a new temp file and copy THAT.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** Bitrate ceiling in kbps, or 'off' to copy songs unchanged. */
export type Quality = 'off' | 192 | 160 | 128;

export const QUALITY_LABELS: Record<string, string> = {
  off: 'Original quality (no shrinking)',
  '192': 'High — 192 kbps',
  '160': 'Balanced — 160 kbps (recommended)',
  '128': 'Space saver — 128 kbps',
};

/**
 * Resolve the ffmpeg/ffprobe binaries.
 *
 * Prefer the bundled ffmpeg-static/ffprobe-static (works on a clean install),
 * fall back to whatever is on PATH. In a packaged app the binary is unpacked
 * from the asar, so rewrite that path segment.
 */
function resolveBinary(mod: string, exe: string): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const p = require(mod) as string | { path?: string };
    const raw = typeof p === 'string' ? p : p?.path;
    if (raw) return raw.replace('app.asar', 'app.asar.unpacked');
  } catch {
    /* not installed; fall through to PATH */
  }
  return exe;
}

let _ffmpeg: string | null = null;
let _ffprobe: string | null = null;
const ffmpegBin = () => (_ffmpeg ??= resolveBinary('ffmpeg-static', 'ffmpeg'));
const ffprobeBin = () =>
  (_ffprobe ??= resolveBinary('ffprobe-static', 'ffprobe').replace(/index\.js$/, ''));

export interface ProbeInfo {
  durationSec: number;
  audioBitrateKbps: number;
  hasCover: boolean;
  codec: string;
}

/** Read the real audio bitrate and whether a cover stream is present. */
export async function probe(file: string): Promise<ProbeInfo> {
  const { stdout } = await execFileP(ffprobeBin(), [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    file,
  ]);
  const data = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: { codec_type?: string; codec_name?: string; bit_rate?: string }[];
  };

  const audio = data.streams?.find((s) => s.codec_type === 'audio');
  const cover = data.streams?.some((s) => s.codec_type === 'video');
  return {
    durationSec: parseFloat(data.format?.duration ?? '0') || 0,
    audioBitrateKbps: Math.round((parseInt(audio?.bit_rate ?? '0', 10) || 0) / 1000),
    hasCover: !!cover,
    codec: audio?.codec_name ?? 'unknown',
  };
}

export interface TranscodePlan {
  /** True if we'll produce a smaller file (re-encode and/or strip art). */
  willShrink: boolean;
  /** True if audio is re-encoded (quality loss); false if only art is stripped. */
  reencodes: boolean;
  targetKbps: number | null;
}

/** Decide what to do with one file at a given quality, from its probe. */
export function decide(info: ProbeInfo, quality: Quality): TranscodePlan {
  if (quality === 'off') {
    // Even at "off" we still strip pointless cover art -- it's free space with
    // no audio cost, and the device can't show it anyway.
    return { willShrink: info.hasCover, reencodes: false, targetKbps: null };
  }
  // Re-encode only when the source is meaningfully above the ceiling; a small
  // margin avoids re-encoding a 165 kbps file down to 160 for nothing.
  const reencodes = info.audioBitrateKbps > quality + 8;
  return {
    willShrink: reencodes || info.hasCover,
    reencodes,
    targetKbps: reencodes ? quality : null,
  };
}

/**
 * Estimate the on-device size WITHOUT running ffmpeg, for the pre-add fit
 * warning. Deliberately rough and slightly pessimistic; the real per-file
 * size is known during the actual add, and the space guard there is the true
 * gate.
 */
export function estimateSize(
  currentBytes: number,
  durationSec: number,
  audioBitrateKbps: number,
  quality: Quality,
): number {
  const target =
    quality === 'off' ? audioBitrateKbps : Math.min(audioBitrateKbps || 320, quality);
  // Audio bytes at the effective bitrate + ~40 KB tag overhead, no art.
  const audioBytes = durationSec > 0 ? (target * 1000 * durationSec) / 8 : currentBytes;
  const est = Math.round(audioBytes) + 40 * 1024;
  // Never predict bigger than the original -- we only ever shrink.
  return Math.min(est, currentBytes);
}

export interface TranscodeResult {
  /** Path to the produced file (in a temp dir the caller must clean up). */
  path: string;
  sizeBytes: number;
  shrunk: boolean;
}

/**
 * Encoder args for re-encoding to roughly `targetKbps`.
 *
 * MP3 uses LAME VBR (`-q:a`), not CBR (`-b:a`). VBR spends bits where the music
 * needs them, so at a given average it sounds clearly better -- and often comes
 * out SMALLER too (measured: V5 ~= 2880 KB vs 128 CBR 3036 KB on a real track).
 * This matters doubly here because we re-encode already-lossy MP3s, a second
 * lossy generation where CBR's uniform starvation is most audible.
 *
 * LAME quality scale: V0 (~245k) best ... V9 (~65k) worst. We map the target
 * average to the nearest V level.
 */
export function encodeArgs(ext: string, targetKbps: number): string[] {
  if (ext === '.m4a' || ext === '.aac' || ext === '.m4b') {
    // AAC is already efficient at a given bitrate; CBR is fine and predictable.
    return ['-c:a', 'aac', '-b:a', `${targetKbps}k`];
  }
  // MP3 -> VBR. Approximate average bitrate per LAME V level.
  const V: [number, number][] = [
    [245, 0], [225, 1], [190, 2], [175, 3], [165, 4], [130, 5], [115, 6], [100, 7],
  ];
  let q = 4;
  for (const [avg, level] of V) {
    if (targetKbps >= avg) {
      q = level;
      break;
    }
    q = level; // fall through to the smallest level once target is below all
  }
  return ['-c:a', 'libmp3lame', '-q:a', String(q)];
}

let _dir: string | null = null;
async function workDir(): Promise<string> {
  if (!_dir) _dir = await mkdtemp(join(tmpdir(), 'ipodmgr-transcode-'));
  return _dir;
}

/** Remove the temp workspace (call when a whole add finishes). */
export async function cleanup(): Promise<void> {
  if (_dir) {
    await rm(_dir, { recursive: true, force: true }).catch(() => {});
    _dir = null;
  }
}

/**
 * Produce the file to actually copy onto the device. If nothing would shrink,
 * returns the original path untouched (no wasted ffmpeg pass). Otherwise writes
 * a stripped/re-encoded temp file and returns that.
 *
 * `info` lets the caller skip the ffprobe spawn (~72ms/song) by passing what
 * it already knows -- the add pipeline gets bitrate and cover presence from the
 * one music-metadata parse it does for tags. Only when a file actually needs
 * re-encoding AND we don't yet know its duration do we probe, and even then
 * only for that file.
 */
export async function transcodeForDevice(
  src: string,
  quality: Quality,
  info?: Partial<ProbeInfo>,
): Promise<TranscodeResult> {
  // Decide from whatever we know. Missing fields default to "no reason to act":
  // bitrate 0 won't trip the re-encode threshold, hasCover false won't strip.
  const known: ProbeInfo = {
    durationSec: info?.durationSec ?? 0,
    audioBitrateKbps: info?.audioBitrateKbps ?? 0,
    hasCover: info?.hasCover ?? false,
    codec: info?.codec ?? 'unknown',
  };
  const plan = decide(known, quality);

  if (!plan.willShrink) {
    const s = await stat(src);
    return { path: src, sizeBytes: s.size, shrunk: false };
  }

  const ext = extname(src).toLowerCase() || '.mp3';
  const out = join(await workDir(), `${basename(src, extname(src))}-${Date.now().toString(36)}${ext}`);

  const args = ['-y', '-i', src, '-vn', '-map_metadata', '0'];
  if (plan.reencodes && plan.targetKbps) {
    args.push(...encodeArgs(ext, plan.targetKbps));
  } else {
    args.push('-c:a', 'copy'); // strip art only; audio bytes preserved exactly
  }
  if (ext === '.mp3') args.push('-id3v2_version', '3');
  args.push(out);

  await execFileP(ffmpegBin(), args, { timeout: 120_000 });
  const s = await stat(out);
  return { path: out, sizeBytes: s.size, shrunk: true };
}
