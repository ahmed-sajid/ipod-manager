/**
 * Best-effort USB enumeration, used ONLY to explain why we can't see a device.
 *
 * The app never needs USB to do its job -- an iPod is plain Mass Storage and
 * everything real happens over the filesystem. But when no volume appears, the
 * user is staring at "Plug in your iPod" while their iPod is very much plugged
 * in. Enumerating USB lets us tell them WHY:
 *
 *   - Windows parks a device at problem code 21 (CM_PROB_WILL_BE_REMOVED) after
 *     an eject; it re-enumerates but never mounts. Only a physical replug
 *     clears it. Observed repeatedly on real hardware, every single eject.
 *   - An iPhone/iPad enumerates under the same vendor but isn't an iPod.
 *   - A supported iPod that's still spinning up just needs another second.
 *
 * PERF: this shells out to PowerShell / system_profiler, which costs hundreds
 * of ms. It is async (never blocks the main thread) and the CALLER is expected
 * to throttle it -- an earlier version ran it synchronously every 2 seconds
 * and froze the whole app whenever no iPod was plugged in.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { APPLE_VENDOR_ID, modelForProductId, DeviceModel } from './registry';

const execFileP = promisify(execFile);

export interface AppleUsbDevice {
  productId: number;
  name: string;
  /** True when the OS has the device in a state that needs a physical replug. */
  wedged: boolean;
  model?: DeviceModel;
}

const WINDOWS_PS = `
$d = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
  Where-Object { $_.InstanceId -like 'USB\\VID_05AC*' } |
  ForEach-Object {
    [PSCustomObject]@{
      id      = [string]$_.InstanceId
      status  = [string]$_.Status
      problem = [string]$_.Problem
      name    = [string]$_.FriendlyName
    }
  }
ConvertTo-Json -InputObject @($d) -Compress
`;

function parsePidFromInstanceId(id: string): number | null {
  const m = /PID_([0-9A-Fa-f]{4})/.exec(id);
  return m ? parseInt(m[1], 16) : null;
}

async function probeWindows(): Promise<AppleUsbDevice[]> {
  let out: string;
  try {
    const r = await execFileP(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PS],
      { timeout: 5000, windowsHide: true },
    );
    out = r.stdout;
  } catch {
    return [];
  }

  let rows: { id: string; status: string; problem: string; name: string }[];
  try {
    const parsed = JSON.parse(out.trim() || '[]');
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }

  const devices: AppleUsbDevice[] = [];
  for (const r of rows) {
    if (!r?.id) continue;
    const pid = parsePidFromInstanceId(r.id);
    if (pid === null) continue;

    const wedged =
      r.status === 'Error' ||
      /WILL_BE_REMOVED|DISABLED|FAILED_START/i.test(r.problem ?? '');

    devices.push({
      productId: pid,
      name: r.name || 'Apple device',
      wedged,
      model: modelForProductId(pid),
    });
  }
  return devices;
}

interface SPUsbItem {
  _name?: string;
  vendor_id?: string;
  product_id?: string;
  _items?: SPUsbItem[];
}

function walkSPUsb(items: SPUsbItem[], out: AppleUsbDevice[]): void {
  for (const it of items) {
    const vid = parseInt((it.vendor_id ?? '').replace(/[^0-9a-fx]/gi, ''), 16);
    const pid = parseInt((it.product_id ?? '').replace(/[^0-9a-fx]/gi, ''), 16);
    if (vid === APPLE_VENDOR_ID && !Number.isNaN(pid)) {
      out.push({
        productId: pid,
        name: it._name || 'Apple device',
        // macOS has no equivalent parked state; not claiming a wedge we can't
        // actually detect.
        wedged: false,
        model: modelForProductId(pid),
      });
    }
    if (it._items) walkSPUsb(it._items, out);
  }
}

async function probeMac(): Promise<AppleUsbDevice[]> {
  try {
    const r = await execFileP('system_profiler', ['SPUSBDataType', '-json'], {
      timeout: 8000,
    });
    const data = JSON.parse(r.stdout);
    const found: AppleUsbDevice[] = [];
    walkSPUsb(data?.SPUSBDataType ?? [], found);
    return found;
  } catch {
    return [];
  }
}

/** Apple devices currently on the USB bus. Empty if we can't tell. */
export function probeAppleUsb(): Promise<AppleUsbDevice[]> {
  return process.platform === 'darwin' ? probeMac() : probeWindows();
}
