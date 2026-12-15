import { useEffect, useState } from 'react';
import { Modal } from './ui.jsx';

let host = null;

/** Eigene Sicherheitsabfrage als Promise (ersetzt window.confirm): `if (!(await askConfirm('Text'))) return;` */
export function askConfirm(text, opts = {}) {
  return new Promise((resolve) => {
    if (!host) { resolve(window.confirm(Array.isArray(text) ? text.join('\n') : text)); return; }
    host({ text, resolve, ...opts });
  });
}

/** Einmal in der App einbinden; zeigt Abfragen aus askConfirm an. */
export function ConfirmHost() {
  const [ask, setAsk] = useState(null);
  useEffect(() => { host = setAsk; return () => { host = null; }; }, []);
  const close = (v) => { const a = ask; setAsk(null); a?.resolve(v); };
  if (!ask) return null;
  const text = Array.isArray(ask.text) ? ask.text : String(ask.text).split('\n').filter(Boolean);
  const danger = ask.danger ?? /lösch|entfern|leer|überschreib|widerruf|verwerf|unwiderruflich|zurückspiel/i.test(text.join(' '));
  return (
    <Modal
      title={ask.title || 'Bitte bestätigen'}
      onClose={() => close(false)}
      footer={(
        <>
          <button className="btn" onClick={() => close(false)}>Abbrechen</button>
          <button className={`btn ${danger ? 'danger' : 'primary'}`} onClick={() => close(true)} autoFocus>{ask.label || 'Bestätigen'}</button>
        </>
      )}
    >
      {text.map((p, i) => <p key={i} style={{ margin: i ? '8px 0 0' : 0 }}>{p}</p>)}
    </Modal>
  );
}

/** Dialog mit festem Zustand (für Fälle mit eigenem onConfirm). */
export default function ConfirmModal({ ask, onClose }) {
  if (!ask) return null;
  const go = () => { const fn = ask.onConfirm; onClose(); fn?.(); };
  return (
    <Modal
      title={ask.title || 'Bitte bestätigen'}
      onClose={onClose}
      footer={(
        <>
          <button className="btn" onClick={onClose}>Abbrechen</button>
          <button className={`btn ${ask.danger ? 'danger' : 'primary'}`} onClick={go} autoFocus>{ask.label || 'Bestätigen'}</button>
        </>
      )}
    >
      {(Array.isArray(ask.text) ? ask.text : [ask.text]).map((p, i) => <p key={i} style={{ margin: i ? '8px 0 0' : 0 }}>{p}</p>)}
    </Modal>
  );
}