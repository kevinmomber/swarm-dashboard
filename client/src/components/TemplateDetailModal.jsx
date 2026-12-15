import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Modal, useToast, bytes } from './ui.jsx';
import { askConfirm } from './ConfirmModal.jsx';

const MAX_BYTES = 5 * 1024 * 1024;
const OK_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Bild laden über die authentifizierte API und als Blob-URL anzeigen. */
function SecureImg({ tpl, img, ...rest }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    let alive = true; let u = null;
    api.blob(`/stacks/saved/${tpl}/images/${img.id}`)
      .then((b) => { if (alive) { u = URL.createObjectURL(b); setUrl(u); } })
      .catch(() => {});
    return () => { alive = false; if (u) URL.revokeObjectURL(u); };
  }, [tpl, img.id]);
  if (!url) return <div className="tpl-img-ph">…</div>;
  return <img src={url} alt={img.caption || img.name} {...rest} />;
}

export default function TemplateDetailModal({ name, onClose, onChanged, onEdit }) {
  const toast = useToast();
  const fileRef = useRef(null);
  const [tpl, setTpl] = useState(null);
  const [desc, setDesc] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [view, setView] = useState(null); // Bild in Großansicht

  const load = async () => {
    const list = await api.get('/stacks/saved');
    const rec = list.find((s) => s.name === name);
    if (!rec) { onClose(); return; }
    setTpl(rec);
    return rec;
  };

  useEffect(() => {
    load().then((rec) => { if (rec) setDesc(rec.description || ''); }).catch((e) => toast(e.message, 'err'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  const saveDesc = async () => {
    setBusy(true);
    try {
      await api.put(`/stacks/saved/${name}/meta`, { description: desc });
      setDirty(false); toast('Beschreibung gespeichert'); onChanged?.(); await load();
    } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  };

  const upload = async (files) => {
    const list = [...files];
    if (!list.length) return;
    setBusy(true);
    let ok = 0;
    for (const f of list) {
      if (!OK_TYPES.includes(f.type)) { toast(`${f.name}: nur PNG, JPEG, GIF oder WebP`, 'err'); continue; }
      if (f.size > MAX_BYTES) { toast(`${f.name}: größer als 5 MB`, 'err'); continue; }
      try {
        await api.upload(`/stacks/saved/${name}/images?filename=${encodeURIComponent(f.name)}`, f);
        ok++;
      } catch (e) { toast(`${f.name}: ${e.message}`, 'err'); }
    }
    setBusy(false);
    if (ok) { toast(`${ok} Bild${ok > 1 ? 'er' : ''} hochgeladen`); onChanged?.(); await load(); }
  };

  const removeImg = async (img) => {
    if (!await askConfirm(`Bild "${img.name}" löschen?`)) return;
    try { await api.del(`/stacks/saved/${name}/images/${img.id}`); onChanged?.(); await load(); }
    catch (e) { toast(e.message, 'err'); }
  };

  const saveCaption = async (img, caption) => {
    if ((img.caption || '') === caption) return;
    try { await api.put(`/stacks/saved/${name}/images/${img.id}`, { caption }); await load(); }
    catch (e) { toast(e.message, 'err'); }
  };

  const close = async () => {
    if (view) return;
    if (dirty && !await askConfirm('Ungespeicherte Änderungen an der Beschreibung verwerfen?')) return;
    onClose();
  };

  const images = tpl?.images || [];

  return (
    <>
      <Modal wide title={`Template · ${name}`} onClose={close}
        footer={<>
          <button className="btn" onClick={() => onEdit?.(tpl)} disabled={!tpl}>Bearbeiten / Deployen</button>
          <button className="btn" onClick={close}>Schließen</button>
          <button className="btn primary" disabled={busy || !dirty} onClick={saveDesc}>Beschreibung speichern</button>
        </>}>
        {!tpl ? <div className="spinner">Lade…</div> : (
          <>
            <div className="field">
              <label>Beschreibung</label>
              <textarea rows={8} value={desc} placeholder="Wofür ist dieses Template gedacht? Voraussetzungen, Parameter, Hinweise zum Betrieb …"
                onChange={(e) => { setDesc(e.target.value); setDirty(true); }} />
              <div className="help" style={{ marginTop: 4 }}>{desc.length} / 20000 Zeichen · Zeilenumbrüche werden übernommen.</div>
            </div>

            <div className="field">
              <label>Bilder ({images.length}/20)</label>
              <input type="file" ref={fileRef} accept={OK_TYPES.join(',')} multiple style={{ display: 'none' }}
                onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
              <div className={`tpl-drop ${drag ? 'over' : ''}`}
                onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => { e.preventDefault(); setDrag(false); upload(e.dataTransfer.files); }}
                onClick={() => fileRef.current?.click()}>
                {busy ? 'Wird verarbeitet…' : '⬆ Bilder hierher ziehen oder klicken (PNG, JPEG, GIF, WebP · max. 5 MB)'}
              </div>
              {images.length > 0 && (
                <div className="tpl-gallery">
                  {images.map((img) => (
                    <div key={img.id} className="tpl-thumb">
                      <div className="tpl-thumb-img" onClick={() => setView(img)} title="Vergrößern">
                        <SecureImg tpl={name} img={img} />
                      </div>
                      <input defaultValue={img.caption || ''} placeholder="Bildunterschrift"
                        onBlur={(e) => saveCaption(img, e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }} />
                      <div className="tpl-thumb-foot">
                        <span className="help" title={img.name}>{bytes(img.size)}</span>
                        <button className="btn sm danger" onClick={() => removeImg(img)}>Löschen</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </Modal>

      {view && (
        <Modal wide title={view.caption || view.name} onClose={() => setView(null)}
          footer={<button className="btn" onClick={() => setView(null)}>Schließen</button>}>
          <div style={{ textAlign: 'center' }}>
            <SecureImg tpl={name} img={view} style={{ maxWidth: '100%', maxHeight: '68vh', borderRadius: 8 }} />
          </div>
        </Modal>
      )}
    </>
  );
}
