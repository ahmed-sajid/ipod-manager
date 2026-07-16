/**
 * The supported-device list.
 *
 * The rule: we support a device only when its format has been verified against
 * real hardware. Anything else is detected and politely refused. Writing a
 * guessed database to someone's only copy of their music is how a friendly app
 * eats a library, and a non-technical user has no way back from that.
 *
 * To add a device you need the physical iPod. The bar is:
 *   1. read its database and list tracks correctly
 *   2. rebuild that database byte-for-byte from parsed data (round-trip test,
 *      with a real fixture committed under test/fixtures)
 *   3. write a modified database and confirm on the device that it took
 * Only then flip `supported` to true.
 */

export type DatabaseKind = 'iTunesSD-v1' | 'iTunesSD-v3' | 'iTunesDB';

export interface DeviceModel {
  id: string;
  /** Shown to the user. Plain language, no jargon. */
  name: string;
  /** USB product IDs under Apple's vendor ID 0x05AC. */
  productIds: number[];
  database: DatabaseKind;
  supported: boolean;
  /** If unsupported: what a user should be told, and what we'd need to fix it. */
  note?: string;
}

export const APPLE_VENDOR_ID = 0x05ac;

export const MODELS: DeviceModel[] = [
  {
    id: 'shuffle-2g',
    name: 'iPod Shuffle (2nd generation)',
    productIds: [0x1301],
    database: 'iTunesSD-v1',
    supported: true,
    note: 'Verified on real hardware: byte-exact round-trip, and the device honoured our writes.',
  },
  {
    id: 'shuffle-1g',
    name: 'iPod Shuffle (1st generation)',
    productIds: [0x1300],
    database: 'iTunesSD-v1',
    supported: false,
    note: 'Believed to use the same iTunesSD as the 2nd gen, but unverified. Needs a physical device to confirm before we write to one.',
  },
  {
    id: 'shuffle-3g4g',
    name: 'iPod Shuffle (3rd/4th generation)',
    productIds: [0x1302, 0x1303],
    database: 'iTunesSD-v3',
    supported: false,
    note: 'Uses a different iTunesSD format with VoiceOver data. Not yet decoded.',
  },
  {
    id: 'ipod-classic-nano',
    name: 'iPod Classic / Nano / Video',
    productIds: [0x1209, 0x1260, 0x1261, 0x1262, 0x1263, 0x1265],
    database: 'iTunesDB',
    supported: false,
    note: 'Needs a full iTunesDB writer. We can read this format already; writing it is a larger job.',
  },
];

export function modelForProductId(productId: number): DeviceModel | undefined {
  return MODELS.find((m) => m.productIds.includes(productId));
}

export function supportedModels(): DeviceModel[] {
  return MODELS.filter((m) => m.supported);
}
