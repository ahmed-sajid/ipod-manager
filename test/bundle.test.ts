/**
 * Guards a bug that typechecking and normal tests structurally cannot catch.
 *
 * music-metadata is ESM-only, with an export map that offers `module-sync`
 * (ESM) and `require` (lib/node.cjs, a loader stub exporting ONLY
 * loadMusicMetadata -- no parseFile).
 *
 * Which one a `require("music-metadata")` lands on depends on the NODE VERSION:
 *   - Node >=22.12 supports require(esm) -> module-sync -> parseFile works
 *   - Node 20 (what Electron 32 bundles) -> require -> node.cjs -> parseFile
 *     is undefined, and every tag read throws TypeError
 *
 * So the app broke inside Electron while the system Node, vitest, a plain
 * `node -e`, and `tsc` all said everything was fine. Symptom: every song showed
 * its random 4-letter device filename instead of a title.
 *
 * Fix: bundle music-metadata into the main bundle instead of externalising it,
 * so no require() of it survives and the Node version stops mattering. These
 * tests assert on the BUILD OUTPUT, which is the only thing that's stable
 * across whatever Node the test runner happens to use.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MAIN_BUNDLE = join(__dirname, '..', 'out', 'main', 'index.js');
const CJS_ENTRY = join(
  __dirname,
  '..',
  'node_modules',
  'music-metadata',
  'lib',
  'node.cjs',
);

describe('the trap this guards', () => {
  it.skipIf(!existsSync(CJS_ENTRY))(
    "music-metadata's CJS entry still has no parseFile",
    () => {
      // Documents WHY the bundling rule exists. If this ever ships a real CJS
      // parseFile, the rule below can be revisited.
      const src = readFileSync(CJS_ENTRY, 'utf8');
      expect(src).toMatch(/loadMusicMetadata/);
      expect(src).not.toMatch(/exports\.parseFile|parseFile:/);
    },
  );
});

describe('built main bundle', () => {
  it.skipIf(!existsSync(MAIN_BUNDLE))(
    'never require()s music-metadata -- it must be bundled, not externalised',
    () => {
      const bundle = readFileSync(MAIN_BUNDLE, 'utf8');
      expect(bundle).not.toMatch(/require\(\s*["']music-metadata["']\s*\)/);
    },
  );

  it.skipIf(!existsSync(MAIN_BUNDLE))(
    'inlines a real tag parser rather than a loader stub',
    () => {
      const bundle = readFileSync(MAIN_BUNDLE, 'utf8');
      // Bundled music-metadata brings its format parsers with it; the stub
      // would bring roughly nothing.
      expect(bundle).toMatch(/ID3v2/);
      expect(bundle.length).toBeGreaterThan(100_000);
    },
  );
});
