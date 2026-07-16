/**
 * Every state must explain itself. The bug this guards against: an iPod that IS
 * plugged in but wedged rendered as "Plug in your iPod" -- the app telling the
 * user the opposite of the truth and giving them nothing to do about it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const findDevices = vi.fn();
const probeAppleUsb = vi.fn();

vi.mock('../src/main/device/detect', () => ({ findDevices }));
vi.mock('../src/main/device/usb', () => ({ probeAppleUsb }));

const { currentStatus } = await import('../src/main/device/status');

const shuffle2g = { productId: 0x1301, name: 'USB Mass Storage Device', wedged: false };

beforeEach(() => {
  findDevices.mockReset();
  probeAppleUsb.mockReset();
});

describe('nothing connected', () => {
  it('is empty only when USB agrees nothing is there', async () => {
    findDevices.mockResolvedValue([]);
    probeAppleUsb.mockResolvedValue([]);
    expect((await currentStatus()).kind).toBe('empty');
  });
});

describe('a wedged iPod', () => {
  beforeEach(() => {
    findDevices.mockResolvedValue([]); // no volume mounts -- the whole problem
    probeAppleUsb.mockResolvedValue([
      { ...shuffle2g, wedged: true, model: { id: 'shuffle-2g', supported: true } },
    ]);
  });

  it('is never reported as empty', async () => {
    expect((await currentStatus()).kind).not.toBe('empty');
  });

  it('is reported as wedged', async () => {
    expect((await currentStatus()).kind).toBe('wedged');
  });

  it('tells the user to replug, in plain language', async () => {
    const s = await currentStatus();
    if (s.kind !== 'wedged') throw new Error('expected wedged');
    expect(s.detail).toMatch(/unplug/i);
    expect(s.detail).toMatch(/plug it back in/i);
    // No jargon leaking to a layman.
    expect(s.detail).not.toMatch(/CM_PROB|problem code|21|PnP/i);
  });

  it('skips the expensive USB probe when told to', async () => {
    const s = await currentStatus(false);
    expect(s.kind).toBe('empty'); // the caller supplies stickiness between probes
    expect(probeAppleUsb).not.toHaveBeenCalled();
  });
});

describe('an Apple device that is not an iPod', () => {
  it('says so rather than sitting silent', async () => {
    findDevices.mockResolvedValue([]);
    probeAppleUsb.mockResolvedValue([
      { productId: 0x12a8, name: 'iPhone', wedged: false, model: undefined },
    ]);
    const s = await currentStatus();
    expect(s.kind).toBe('not-an-ipod');
    if (s.kind === 'not-an-ipod') expect(s.title).toMatch(/iPhone/);
  });
});

describe('a known but unsupported iPod', () => {
  it('names the model and explains, instead of showing nothing', async () => {
    findDevices.mockResolvedValue([]);
    probeAppleUsb.mockResolvedValue([
      {
        productId: 0x1302,
        name: 'iPod',
        wedged: false,
        model: { id: 'shuffle-3g4g', name: 'iPod Shuffle (3rd/4th generation)', supported: false },
      },
    ]);
    const s = await currentStatus();
    expect(s.kind).toBe('unsupported');
    if (s.kind === 'unsupported') expect(s.title).toMatch(/3rd\/4th generation/);
  });
});

describe('a supported iPod still mounting', () => {
  it('says it is connecting rather than claiming nothing is plugged in', async () => {
    findDevices.mockResolvedValue([]);
    probeAppleUsb.mockResolvedValue([
      {
        ...shuffle2g,
        model: { id: 'shuffle-2g', name: 'iPod Shuffle (2nd generation)', supported: true },
      },
    ]);
    const s = await currentStatus();
    expect(s.kind).toBe('mounting');
  });
});

describe('a mounted iPod', () => {
  it('is ready when the format round-trip passed', async () => {
    findDevices.mockResolvedValue([{ root: 'D:\\', name: 'MOM', writable: true, tracks: [] }]);
    expect((await currentStatus()).kind).toBe('ready');
    expect(probeAppleUsb).not.toHaveBeenCalled(); // no shell-out on the happy path
  });

  it('is read-only, with a reason, when the round-trip failed', async () => {
    findDevices.mockResolvedValue([
      { root: 'D:\\', name: 'MOM', writable: false, reason: 'Variant we cannot rewrite.', tracks: [] },
    ]);
    const s = await currentStatus();
    expect(s.kind).toBe('unsupported');
    if (s.kind === 'unsupported') expect(s.detail).toMatch(/Variant we cannot rewrite/);
  });
});
