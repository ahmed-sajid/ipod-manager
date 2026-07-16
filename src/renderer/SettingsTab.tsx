/**
 * Settings. The only sensitive thing here is the DeepSeek API key: it is sent
 * to the main process once, encrypted with the OS keystore, and never comes
 * back -- this component only ever learns whether a key is set.
 */
import { useEffect, useState } from 'react';

export default function SettingsTab({ active }: { active: boolean }) {
  const [keySet, setKeySet] = useState(false);
  const [encryptionAvailable, setEncryptionAvailable] = useState(true);
  const [logPath, setLogPath] = useState('');
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    window.ipod.getSettings().then((s) => {
      setKeySet(s.deepseekKeySet);
      setEncryptionAvailable(s.encryptionAvailable);
      setLogPath(s.logPath);
    });
  }, [active]);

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
