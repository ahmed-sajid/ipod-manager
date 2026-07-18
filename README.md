# iPod Manager

Put music on an iPod Shuffle without iTunes. Windows and macOS.

Plug in the iPod, see what's on it, drag songs across, save named line-ups you
can switch between. Nothing Apple-signed is involved at any point.

---

## Download & install

Grab the installer for your OS from the [**Releases**](../../releases) page:

- **Windows** — `iPod Manager Setup <version>.exe`
- **macOS** — `iPod Manager-<version>.dmg`

The app is **not code-signed** (a signing certificate costs money for a free
tool), so both systems will warn you the first time. This is expected — the
warning is about the *absence of a paid signature*, not about the app itself.

**Windows.** SmartScreen shows "Windows protected your PC." Click **More info →
Run anyway**.

**macOS.** Gatekeeper says the app "cannot be checked for malicious software."
After dragging it to Applications, **right-click the app → Open** (not
double-click) the first time, then confirm. Or, in Terminal:

```bash
xattr -dr com.apple.quarantine "/Applications/iPod Manager.app"
```

Prefer to trust nothing prebuilt? Build it yourself — see [Develop](#develop).

---

## How this works at all

An iPod Shuffle enumerates as **plain USB Mass Storage**
(`Class_08 / SubClass_06 / Prot_50` — the same class triple as any no-name USB
stick). There is no proprietary transport to reverse, no MTP, no handshake. It
is a FAT32 volume you can read with ordinary file calls.

What *is* proprietary is the on-disk database. Songs live under
`iPod_Control/Music/F00…F19` with scrambled four-letter names (`XRYP.m4a`), and
the only thing tying a file to a title, artist, or play order is a binary index
at `iPod_Control/iTunes/iTunesSD`. **That file is what the firmware plays from.**
A track absent from it does not exist as far as the device is concerned, no
matter what sits on the filesystem — which is why copying an MP3 onto an iPod
with Explorer appears to do nothing.

### iTunesSD, decoded

Read off real bytes and pinned by a byte-exact round-trip test against a
genuine Apple-written file (`test/fixtures/`):

```
header, 18 bytes
  0x00  3  track count, BIG-endian
  0x03  3  constant 01 08 00
  0x06  3  header length, BIG-endian (18)
  0x09  9  zero

entry, 558 bytes each
  0x00    3  entry length, BIG-endian (558)
  0x03    3  constant 5a a5 01
  0x1d    1  filetype: 1=MP3, 2=AAC, 4=WAV
  0x1f    1  constant 02
  0x20  522  path, UTF-16 BIG-endian, NUL-padded
             e.g. /iPod_Control/Music/F00/XRYP.m4a
  0x22b   1  constant 01
```

`18 + 19 × 558 = 10,620` — the exact size of the real file we decoded.

**Endianness trap:** paths here are UTF-16 **big**-endian, while every string in
`iTunesDB` is UTF-16 **little**-endian. Same device, two byte orders. Decoding
either as the other yields silent garbage rather than an error.

The firmware treats `iTunesSD` as authoritative and tolerates `iTunesDB` and
`iTunesShuffle` being out of sync — verified on hardware by writing a 1-track
`iTunesSD` while `iTunesDB` still claimed 19, then confirming the device played
exactly one song.

---

## The safety gate

The app refuses to write to any iPod it cannot prove it understands.

On connect it reads the device's real `iTunesSD`, parses it, rebuilds it from
the parsed data, and requires the result to be **byte-identical** to what Apple
wrote. Only then are Add and Remove enabled.

This is deliberately stronger than a USB product-ID whitelist. A product ID
*asserts* compatibility; a round-trip *demonstrates* it, against the actual
bytes in front of you. It also fails in the right direction: an unknown iPod is
read-only rather than corrupted, and a device we thought we supported can
disqualify itself if Apple shipped a variant we don't know about.

`src/main/device/registry.ts` lists what's supported and why. Adding a model
requires the physical device and three things: read its database correctly,
round-trip it byte-for-byte with a committed fixture, and confirm on the device
that a modified write took.

| Model | Database | Supported |
|---|---|---|
| iPod Shuffle 2nd gen | `iTunesSD-v1` | **yes** — verified on hardware |
| iPod Shuffle 1st gen | `iTunesSD-v1` | no — believed identical, unverified |
| iPod Shuffle 3rd/4th gen | `iTunesSD-v3` | no — different format, not decoded |
| iPod Classic / Nano / Video | `iTunesDB` | no — needs a full `iTunesDB` writer |

---

## Features

- **My iPod** — what's on the device, with real titles and artists. Add, remove,
  back up (SHA-256 verified).
- **Library** — every song under your source folders (Downloads, Music, …),
  sortable and filterable by artist / album / genre / year. Scans in place;
  nothing is moved.
- **Snapshots** — save the current line-up under a name, switch between them.
  Applying diffs against the device: matching songs stay put, so switching
  between two 140-song snapshots that share 100 copies only moves the other 40.
  **Portable:** export a snapshot to a small `.ipodsnap` file and import it on
  another computer — songs re-resolve by artist/title (or size) against *that*
  machine's library, so you can plan a line-up on a laptop with no music and
  restore it on the desktop that has the files. Songs the target machine lacks
  are named, not silently dropped.
- **Auto-update** — Windows builds detect a newer release and reinstall in
  place. Unsigned macOS can't self-install, so it points you to the download.
- **Surprise me** — random fill under a song/MB budget, constrained by whatever
  filters are active.
- **Fill in missing info** — one batched DeepSeek pass completes missing year /
  album / genre / artist from whatever's known. Without a key, MusicBrainz fills
  years only, at ~1 song/second. Inferences can only fill *empty* fields — a
  real tag always wins.

## Notable engineering

- **Dedupe never reads audio.** Byte-identical files must have identical sizes,
  and `statSync` on a whole library costs ~4 ms. So a size that matches nothing
  proves "not a duplicate" for free; hashing happens only inside a size
  collision. This replaced hashing the library on every add — measured at
  **21.5 s** for 440 MB over USB 2.0, versus **4 ms** now, with **0 of 70** files
  needing a hash on a real library.
- **Nothing song-sized blocks the main thread.** Electron's main process
  services all IPC and window events; a synchronous 8 MB copy to USB froze the
  whole app for seconds.
- **`iTunesSD` is written atomically** (temp + rename). People unplug things,
  and a half-written index is the one way to make a Shuffle look broken to
  someone who can't debug it.
- **Ordering:** audio files land before the index that references them; the
  index is rewritten before files are deleted. An interruption orphans a file
  (harmless, invisible) rather than leaving the index pointing at nothing.
- **`music-metadata` is bundled, not externalized.** It ships two APIs behind an
  export map: Node ≥22.12 `require`s the ESM build (has `parseFile`), Node 20 —
  which Electron 32 bundles — falls through to a CJS stub that doesn't. So
  `parseFile` typechecked fine and was `undefined` at runtime, only inside
  Electron. `test/bundle.test.ts` guards this; a typecheck structurally cannot.

## Develop

```bash
npm install
npm run dev        # hot reload
npm test           # 105 tests
npm run typecheck
npm run dist       # Windows installer -> dist/
```

The DeepSeek key lives in Settings → Advanced, encrypted at rest with the OS
keystore (DPAPI on Windows) and never returned to the renderer. The
`DEEPSEEK_API_KEY` env var also works.

Logs: `%APPDATA%/ipod-manager/ipod-manager.log`.
