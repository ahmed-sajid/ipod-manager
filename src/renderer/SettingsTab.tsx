/**
 * Settings. The only sensitive thing here is the DeepSeek API key: it is sent
 * to the main process once, encrypted with the OS keystore, and never comes
 * back -- this component only ever learns whether a key is set.
 */
import { useEffect, useState } from 'react';

type Quality = 'off' | 192 | 160 | 128;

const QUALITY_OPTIONS: { value: Quality; label: string; hint: string }[] = [
  {
    value: 'off',
    label: 'Original quality',
    hint: 'Only strips album art (invisible on the Shuffle). No audio change at all.',
  },
  {
    value: 192,
    label: 'High — ~190 kbps VBR',
    hint: 'Recommended. Most songs are already at or below this, so they are copied untouched — only bigger files shrink. Effectively no quality loss.',
  },
  {
    value: 160,
    label: 'Balanced — ~165 kbps VBR',
    hint: 'Transparent through earbuds. Re-encodes higher-bitrate songs; good quality with more room.',
  },
  {
    value: 128,
    label: 'Space saver — ~130 kbps VBR',
    hint: 'Fits the most songs, but re-encoding already-compressed music to this can be audible on good earbuds.',
  },
];

export default function SettingsTab({ active }: { active: boolean }) {
  const [keySet, setKeySet] = useState(false);
  const [encryptionAvailable, setEncryptionAvailable] = useState(true);
  const [logPath, setLogPath] = useState('');
  const [draft, setDraft] = useState('');
  const [compression, setCompression] = useState<Quality>('off');
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    window.ipod.getSettings().then((s) => {
      setKeySet(s.deepseekKeySet);
      setEncryptionAvailable(s.encryptionAvailable);
      setLogPath(s.logPath);
      setCompression(s.compression);
    });
  }, [active]);

  const changeCompression = async (level: Quality) => {
    setCompression(level);
    await window.ipod.setCompression(level);
    setNotice(
      level === 'off'
        ? 'Songs will be added at their original quality (art still stripped).'
        : `New songs will be shrunk to ${level} kbps as they're added.`,
    );
  };

  const save = async () => {
    if (!draft.trim()) return;
    const r = await window.ipod.setDeepseekKey(draft.trim());
    setKeySet(r.deepseekKeySet);
    setDraft('');
    setNotice('Key saved. The Library tab can now fill in missing song info.');
  };

  const clear = async () => {
    const r = await window.ipod.setDeepseekKey(null);
    setKeySet(r.deepseekKeySet);
    setNotice('Key removed.');
  };

  return (
    <div className="settings">
      {notice && (
        <div className="banner" onClick={() => setNotice(null)} role="status">
          {notice}
        </div>
      )}

      <section>
        <h2>Fit more songs</h2>
        <h3>Compress songs as they're added</h3>
        <p className="muted detail-block">
          Your iPod holds far more songs at a lower bitrate. This shrinks the <em>copy</em> going
          onto the device — your original files are never changed. Album art is always removed
          (the Shuffle has no screen to show it), and songs already below the setting are left
          alone rather than made worse.
        </p>
        <div className="quality-picker">
          {QUALITY_OPTIONS.map((o) => (
            <label key={String(o.value)} className={compression === o.value ? 'q sel' : 'q'}>
              <input
                type="radio"
                name="quality"
                checked={compression === o.value}
                onChange={() => changeCompression(o.value)}
              />
              <span className="q-label">{o.label}</span>
              <span className="q-hint muted">{o.hint}</span>
            </label>
          ))}
        </div>
        <p className="muted small-note">
          To shrink the songs <strong>already on</strong> your iPod, use “Compress iPod” on the My
          iPod tab.
        </p>
      </section>

      <section>
        <h2>Advanced</h2>
        <h3>DeepSeek API key</h3>
        <p className="muted detail-block">
          With a key set, "Fill in missing info" in the Library tab looks up whatever a song's
          tags are missing — year, album, genre, artist — in one quick pass. Without one, only
          release years can be looked up, slowly. Keys are from{' '}
          <span className="mono">platform.deepseek.com</span>; lookups cost fractions of a cent.
        </p>
        <div className="key-row">
          <span className={keySet ? 'key-status ok' : 'key-status'}>
            {keySet ? '● Key set' : '○ No key'}
          </span>
          <input
            type="password"
            placeholder={keySet ? 'Replace key…' : 'sk-…'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
            autoComplete="off"
          />
          <button className="primary small" onClick={save} disabled={!draft.trim()}>
            Save
          </button>
          {keySet && (
            <button className="small" onClick={clear}>
              Remove
            </button>
          )}
        </div>
        <p className="muted small-note">
          {encryptionAvailable
            ? 'Stored encrypted with Windows account protection. Never shown again after saving.'
            : 'Warning: your system has no key encryption available; the key would be stored as plain text.'}
        </p>
      </section>

      <section>
        <h2>Diagnostics</h2>
        <p className="muted detail-block">
          If something goes wrong, the log records what the app was doing at the time.
        </p>
        <div className="key-row">
          <span className="mono muted">{logPath}</span>
          <button className="small" onClick={() => window.ipod.showLogs()}>
            Show log file
          </button>
        </div>
      </section>
    </div>
  );
}
