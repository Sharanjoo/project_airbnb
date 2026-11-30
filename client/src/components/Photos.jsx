import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { MAX_PHOTOS, checkFile, moveToFront, roomFor } from './photoLogic.js';
import { shrinkToDataUrl } from './imageResize.js';

// Listing photos: a thumbnail for cards, a gallery for the listing page, and the host's manager
// (add, make cover, remove). The pictures are plain <img> tags pointing at the public photo URL.

/** The listing's cover for a card, or a plain tile when there is no photo yet. */
export function Cover({ url, title, className = '' }) {
  if (!url) return <div className={`cover empty ${className}`} role="img" aria-label="No photo yet"><span>No photo yet</span></div>;
  return <img className={`cover ${className}`} src={url} alt={title ? `Photo of ${title}` : 'Listing photo'} loading="lazy" />;
}

/** The big picture with small ones beneath; click a small one to see it large. */
export function Gallery({ photos, title }) {
  const [index, setIndex] = useState(0);
  useEffect(() => setIndex(0), [photos?.[0]?.photo_id]);
  if (!photos?.length) return <Cover url={null} className="hero" />;
  const shown = photos[Math.min(index, photos.length - 1)];
  return (
    <div className="gallery">
      <img className="cover hero" src={shown.url} alt={`Photo ${index + 1} of ${photos.length}${title ? `, ${title}` : ''}`} />
      {photos.length > 1 && (
        <div className="thumbs" role="tablist" aria-label="Photos">
          {photos.map((p, i) => (
            <button key={p.photo_id} type="button" role="tab" aria-selected={i === index} className={i === index ? 'thumb active' : 'thumb'} onClick={() => setIndex(i)}>
              <img src={p.url} alt={`Show photo ${i + 1}`} loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The host's photo manager for one listing. */
export function PhotoManager({ propertyId, onChanged }) {
  const [photos, setPhotos] = useState(null);
  const [busy, setBusy] = useState(null); // text shown while something is happening
  const [notes, setNotes] = useState([]);
  const input = useRef(null);

  const load = useCallback(async () => {
    try {
      setPhotos((await api('property', '/properties/photos/list', { property_id: propertyId })).photos);
    } catch (e) {
      setNotes([e.message]);
      setPhotos([]);
    }
  }, [propertyId]);
  useEffect(() => { load(); }, [load]);

  async function addFiles(fileList) {
    const files = [...fileList];
    const problems = [];
    let count = photos.length;
    const { accepted, skipped } = roomFor(count, files);
    if (skipped.length) problems.push(`Only ${MAX_PHOTOS} photos fit. Skipped: ${skipped.map((f) => f.name).join(', ')}.`);
    for (const [i, file] of accepted.entries()) {
      const why = checkFile(file, count);
      if (why) { problems.push(why); continue; }
      setBusy(`Uploading ${i + 1} of ${accepted.length}...`);
      try {
        const image = await shrinkToDataUrl(file);
        await api('property', '/properties/photos/add', { property_id: propertyId, image });
        count += 1;
      } catch (e) {
        problems.push(`${file.name}: ${e.details?.length ? e.details.map((d) => d.issue).join('; ') : e.message}`);
      }
    }
    setBusy(null);
    setNotes(problems);
    if (input.current) input.current.value = '';
    await load();
    onChanged?.();
  }

  async function run(label, call) {
    setBusy(label);
    setNotes([]);
    try {
      const res = await call();
      setPhotos(res.photos);
      onChanged?.();
    } catch (e) {
      setNotes([e.message]);
      load();
    } finally {
      setBusy(null);
    }
  }
  const makeCover = (id) => run('Saving...', () => api('property', '/properties/photos/reorder', { property_id: propertyId, photo_ids: moveToFront(photos.map((p) => p.photo_id), id) }));
  const remove = (id) => run('Removing...', () => api('property', '/properties/photos/remove', { property_id: propertyId, photo_id: id }));

  if (!photos) return <p className="muted">Loading photos...</p>;
  return (
    <div className="photo-manager">
      <div className="row spread">
        <strong>Photos ({photos.length} of {MAX_PHOTOS})</strong>
        <label className="file-button">
          <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={Boolean(busy) || photos.length >= MAX_PHOTOS} onChange={(e) => addFiles(e.target.files)} />
          Add photos
        </label>
      </div>
      <p className="muted">JPEG, PNG or WebP. Big pictures are shrunk for you. The first photo is the cover people see in search.</p>
      {busy && <p className="notice">{busy}</p>}
      {notes.map((n) => <p key={n} className="error">{n}</p>)}
      {photos.length === 0 && !busy && <p className="muted">No photos yet. Listings with photos get far more attention.</p>}
      <ul className="photo-grid">
        {photos.map((p, i) => (
          <li key={p.photo_id}>
            <img src={p.url} alt={`Photo ${i + 1}`} loading="lazy" />
            {i === 0 ? <span className="badge cover-badge">Cover</span> : null}
            <div className="row">
              {i > 0 && <button type="button" disabled={Boolean(busy)} onClick={() => makeCover(p.photo_id)}>Make cover</button>}
              <button type="button" disabled={Boolean(busy)} onClick={() => remove(p.photo_id)}>Remove</button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
