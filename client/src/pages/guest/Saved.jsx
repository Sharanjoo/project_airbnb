import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getSession } from '../../api/client.js';
import { label } from './Search.jsx';
import { Cover } from '../../components/Photos.jsx';

// The listings a guest saved with the heart button, most recent first (Airbnb calls this a wishlist).

const PAGE = 12;

export default function Saved() {
  const session = getSession();
  const [data, setData] = useState(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async (p = page) => {
    try {
      const res = await api('property', '/properties/saved', { page: p, page_size: PAGE });
      // Removing the last card on a page: go back one page instead of showing an empty one.
      if (res.items.length === 0 && p > 1) { setPage(p - 1); return; }
      setData(res);
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [page]);

  useEffect(() => { load(page); }, [load, page]);

  async function remove(propertyId) {
    setBusy(propertyId);
    try {
      await api('property', '/properties/save', { property_id: propertyId, saved: false });
      await load(page);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }

  if (!session) return <p>Please <Link to="/login">log in</Link> to see your saved stays.</p>;
  if (session.role !== 'guest') return <p className="muted">Saved stays is for guests.</p>;

  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;
  return (
    <div>
      <h1>Saved stays</h1>
      {error && <p className="error">{error}</p>}
      {!data && !error && <p className="muted">Loading...</p>}
      {data && data.total === 0 && <p className="muted">You have not saved anything yet. Tap the heart on a listing to keep it here. <Link to="/">Find a stay</Link></p>}
      <div className="grid">
        {data?.items.map((p) => (
          <div key={p.property_id} className="card">
            <Link to={`/properties/${p.property_id}`} className="card-link">
              <Cover url={p.cover_photo_url} title={p.title} />
              <div className="card-top">
                <span className="type">{label(p.property_type)} · {p.city}</span>
                <span>{p.rating ? `★ ${p.rating.toFixed(2)} (${p.review_count})` : 'New'}</span>
              </div>
              <strong>{p.title}</strong>
              <span className="muted">Up to {p.capacity} guest{p.capacity === 1 ? '' : 's'}</span>
              {p.status !== 'active' && <span className="badge">Not available right now</span>}
              <span className="price">${p.nightly_price} <small>/ night</small></span>
            </Link>
            <button type="button" disabled={busy === p.property_id} onClick={() => remove(p.property_id)}>Remove</button>
          </div>
        ))}
      </div>
      {data && pages > 1 && (
        <div className="pager">
          <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
          <span className="muted">Page {page} of {pages}</span>
          <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}
