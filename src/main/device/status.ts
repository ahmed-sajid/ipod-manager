/**
 * What the app currently sees, as a closed set of states.
 *
 * The point of modelling this as a union is that "we see nothing" must be a
 * deliberate conclusion, not a fallthrough. Previously anything that wasn't a
 * mounted, recognised iPod rendered as "Plug in your iPod" -- including an iPod
 * that WAS plugged in and wedged. Every state below carries a message that is
 * true and actionable.
 */

import { Device, findDevices } from './detect';
import { probeAppleUsb } from './usb';

export type Status =
  /** Nothing Apple-shaped on the bus. */
  | { kind: 'empty' }
  /** Plugged in, but the OS parked it. Only a physical replug clears this. */
  | { kind: 'wedged'; title: string; detail: string }
  /** Apple device present that isn't an iPod we manage (iPhone, iPad...). */
  | { kind: 'not-an-ipod'; title: string; detail: string }
  /** A known iPod whose format we can't safely write. */
  | { kind: 'unsupported'; title: string; detail: string }
  /** Enumerated but no volume yet -- probably still mounting. */
  | { kind: 'mounting'; title: string; detail: string }
  /** Good to go. */
  | { kind: 'ready'; device: Device };

/**
 * @param probeUsb The USB shell-out costs hundreds of ms; callers on a fast
 * poll pass false between throttled probes and reuse their last explanation.
 */
export async function currentStatus(probeUsb = true): Promise<Status> {
  const volumes = await findDevices();

  // A mounted iPod is the common case; trust the filesystem over USB guesses.
  if (volumes.length > 0) {
    const d = volumes[0];
    if (d.writable) return { kind: 'ready', device: d };
    return {
      kind: 'unsupported',
      title: `${d.name} is connected, but read-only`,
      detail:
        d.reason ??
        "This app doesn't understand this iPod's music list well enough to change it safely.",
    };
  }

  if (!probeUsb) return { kind: 'empty' };

  // Nothing mounted. Ask USB why, so we don't claim nothing is plugged in.
  const usb = await probeAppleUsb();
  if (usb.length === 0) return { kind: 'empty' };

  const wedged = usb.find((d) => d.wedged);
  if (wedged) {
    return {
      kind: 'wedged',
      title: 'Your iPod needs to be reconnected',
      detail:
        "Windows has it in a state where it can't be opened. Unplug it, wait a few " +
        'seconds, then plug it back in — a different USB port works best. ' +
        'This normally happens right after ejecting.',
    };
  }

  const ipod = usb.find((d) => d.model);
  if (ipod?.model) {
    if (!ipod.model.supported) {
      return {
        kind: 'unsupported',
        title: `${ipod.model.name} isn't supported yet`,
        detail:
          "This app can only manage iPods whose music list it has been proven to write " +
          'correctly. Support is added one model at a time, tested on a real device.',
      };
    }
    return {
      kind: 'mounting',
      title: `${ipod.model.name} is connecting…`,
      detail: "Give it a moment. If nothing happens, unplug it and plug it back in.",
    };
  }

  return {
    kind: 'not-an-ipod',
    title: `${usb[0].name} isn't an iPod`,
    detail: 'This app only manages iPods. Connect an iPod to get started.',
  };
}
