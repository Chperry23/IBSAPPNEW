import { useEffect, useRef, useState } from 'react';
import { Camera, Trash2 } from 'lucide-react';
import api from '../services/api';
import { confirmDialog } from './ConfirmDialog';

const MAX_EDGE = 1280;

/** Shrink a camera photo to at most 1280 px on the long edge, as JPEG. */
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('That file is not a picture the tablet can read.'));
    };
    img.src = url;
  });
}

/**
 * Photos of the cabinet (damage, labels, before/after). They stay on this
 * tablet and print on the cabinet's page of the PM report.
 */
export default function CabinetPhotos({ cabinetId, readOnly, showMessage }) {
  const [photos, setPhotos] = useState([]);
  const [busy, setBusy] = useState(false);
  const [caption, setCaption] = useState('');
  const inputRef = useRef(null);

  const load = async () => {
    const res = await api.getCabinetPhotos(cabinetId).catch(() => null);
    setPhotos(res?.photos || []);
  };

  useEffect(() => {
    if (cabinetId) load();
  }, [cabinetId]);

  const onPick = async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    setBusy(true);
    try {
      for (const file of files) {
        const dataUrl = await shrinkImage(file);
        const res = await api.addCabinetPhoto(cabinetId, dataUrl, caption);
        if (!res?.success) throw new Error(res?.error || 'The photo did not save.');
      }
      setCaption('');
      await load();
      showMessage?.(files.length > 1 ? `${files.length} photos added` : 'Photo added', 'success');
    } catch (err) {
      showMessage?.(err.message || 'The photo did not save.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (photo) => {
    if (!(await confirmDialog({ title: 'Delete this photo?', confirmLabel: 'Delete photo', danger: true }))) return;
    const res = await api.deleteCabinetPhoto(cabinetId, photo.id).catch(() => null);
    if (res?.success) setPhotos((list) => list.filter((p) => p.id !== photo.id));
    else showMessage?.(res?.error || 'Could not delete the photo.', 'error');
  };

  return (
    <div className="card">
      <div className="card-header flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-lg font-semibold text-gray-100">
          <Camera className="h-5 w-5 text-blue-300" aria-hidden />
          Photos {photos.length > 0 && <span className="badge badge-gray">{photos.length}</span>}
        </h3>
        <span className="text-xs text-gray-400">Saved on this tablet and printed in the PM report.</span>
      </div>
      <div className="card-body space-y-3">
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              className="form-input min-w-[12rem] flex-1"
              placeholder="Caption (optional), e.g. Corroded terminal on TB3"
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              maxLength={200}
            />
            <button type="button" className="btn btn-primary min-h-11" disabled={busy} onClick={() => inputRef.current?.click()}>
              <Camera className="h-4 w-4" aria-hidden />
              {busy ? 'Saving…' : 'Take or add photo'}
            </button>
            <input ref={inputRef} type="file" accept="image/*" capture="environment" multiple hidden onChange={onPick} />
          </div>
        )}
        {photos.length === 0 ? (
          <p className="text-sm text-gray-400">No photos for this cabinet.</p>
        ) : (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            {photos.map((photo) => (
              <figure key={photo.id} className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-inset)]">
                <img src={`data:${photo.mime_type || 'image/jpeg'};base64,${photo.data}`} alt={photo.caption || 'Cabinet photo'} className="h-40 w-full object-cover" />
                <figcaption className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-gray-300">
                  <span className="min-w-0 truncate">{photo.caption || '—'}</span>
                  {!readOnly && (
                    <button type="button" className="btn-icon h-9 w-9 shrink-0 text-red-300" aria-label="Delete photo" onClick={() => remove(photo)}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </figcaption>
              </figure>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
