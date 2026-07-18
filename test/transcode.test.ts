/**
 * The compressor's whole value rests on two rules, and its danger is silently
 * doing the wrong one: re-encoding a low-bitrate file UP (bigger and worse) or
 * dragging a multi-MB cover onto a screenless device. These pin the decision
 * logic; the ffmpeg run itself is exercised by an integration test when the
 * bundled binary is present.
 */
import { describe, it, expect } from 'vitest';
import { decide, encodeArgs, estimateSize, type ProbeInfo } from '../src/main/library/transcode';

const info = (over: Partial<ProbeInfo>): ProbeInfo => ({
  durationSec: 200,
  audioBitrateKbps: 320,
  hasCover: false,
  codec: 'mp3',
  ...over,
});

describe('cap downward, never raise', () => {
  it('re-encodes a 320 kbps song down to a 160 ceiling', () => {
    const p = decide(info({ audioBitrateKbps: 320 }), 160);
    expect(p.reencodes).toBe(true);
    expect(p.targetKbps).toBe(160);
  });

  it('leaves a 96 kbps song untouched at a 160 ceiling -- raising it is worse', () => {
    const p = decide(info({ audioBitrateKbps: 96 }), 160);
    expect(p.reencodes).toBe(false);
    expect(p.targetKbps).toBeNull();
  });

  it('does not re-encode a file only marginally above the ceiling', () => {
    // 165 -> 160 would cost quality for almost no space; skip it.
    expect(decide(info({ audioBitrateKbps: 165 }), 160).reencodes).toBe(false);
  });

  it('re-encodes a file clearly above the ceiling', () => {
    expect(decide(info({ audioBitrateKbps: 256 }), 128).reencodes).toBe(true);
  });
});

describe('always strip artwork -- the Shuffle has no screen', () => {
  it('shrinks a low-bitrate song that only carries a big cover', () => {
    const p = decide(info({ audioBitrateKbps: 96, hasCover: true }), 160);
    expect(p.willShrink).toBe(true); // via art strip
    expect(p.reencodes).toBe(false); // but audio is preserved exactly
  });

  it('strips art even at quality "off"', () => {
    expect(decide(info({ hasCover: true }), 'off').willShrink).toBe(true);
    expect(decide(info({ hasCover: false }), 'off').willShrink).toBe(false);
  });

  it('does no work when there is nothing to gain', () => {
    const p = decide(info({ audioBitrateKbps: 128, hasCover: false }), 160);
    expect(p.willShrink).toBe(false);
  });
});

describe('encoder choice', () => {
  it('uses MP3 VBR (-q:a), not CBR (-b:a), so quality-per-byte is better', () => {
    const args = encodeArgs('.mp3', 160);
    expect(args).toContain('libmp3lame');
    expect(args).toContain('-q:a');
    expect(args).not.toContain('-b:a'); // CBR is exactly what sounded bad
  });

  it('maps a higher target to a better (lower) LAME V level', () => {
    const q = (kbps: number) => {
      const a = encodeArgs('.mp3', kbps);
      return Number(a[a.indexOf('-q:a') + 1]);
    };
    // 190 -> V2, 165 -> V4, 130 -> V5: higher target = lower (better) V number.
    expect(q(190)).toBeLessThan(q(130));
    expect(q(190)).toBe(2);
    expect(q(130)).toBe(5);
  });

  it('keeps AAC sources as AAC rather than switching container', () => {
    const args = encodeArgs('.m4a', 160);
    expect(args).toContain('aac');
    expect(args).toContain('-b:a');
  });
});

describe('size estimate', () => {
  it('predicts a big drop for a high-bitrate song', () => {
    // 320 kbps, 200 s, ~9 MB currently -> ~160 kbps target ~= 4 MB.
    const est = estimateSize(9_000_000, 200, 320, 160);
    expect(est).toBeLessThan(5_000_000);
    expect(est).toBeGreaterThan(3_500_000);
  });

  it('never predicts larger than the original', () => {
    // 96 kbps song, 192 ceiling -> we keep 96, so the estimate must not balloon.
    const est = estimateSize(2_000_000, 200, 96, 192);
    expect(est).toBeLessThanOrEqual(2_000_000);
  });

  it('at "off", size tracks the current bitrate, not a target', () => {
    // 320 kbps, 200 s -> ~8 MB of audio; estimate near that, capped at current.
    const est = estimateSize(9_000_000, 200, 320, 'off');
    expect(est).toBeGreaterThan(7_000_000);
    expect(est).toBeLessThanOrEqual(9_000_000);
  });
});
