import { Modal } from './ui.jsx';

/** Eigene Sicherheitsabfrage (ersetzt window.confirm). ask: { title, text, label, danger, onConfirm } */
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
