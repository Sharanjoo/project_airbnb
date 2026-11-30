import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { Stars } from './Stars.jsx';

// The reviews on one listing: the average, the count, a sort choice, each review with its
// sub-ratings, and the host's reply when there is one. Anyone can read these, signed in or not.

const SORTS = { newest: 'Newest', rating_desc: 'Highest rated', rating_asc: 'Lowest rated' };
const PAGE = 5;
const SUB_LABELS = { cleanliness: 'Cleanliness', accuracy: 'Accuracy', communication: 'Communication', location: 'Location', value: 'Value' };

const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

export function Review({ r }) {
  const subs = r.sub_ratings ? Object.entries(r.sub_ratings) : [];
  return (
    <li className="review">
      <div className="row spread">
        <strong>{r.guest_first_name || 'A guest'}</strong>
        <span className="muted">{day(r.created_datetime)}</span>
      </div>
      <Stars value={r.rating} label="Rating" />
      <p>{r.review_text}</p>
      {subs.length > 0 && (
        <p className="subs muted">
          {subs.map(([k, v]) => <span key={k}>{SUB_LABELS[k] || k} {v}</span>)}
        </p>
      )}
      {r.response_text && (
        <div className="reply">
          <strong>Reply from the host</strong>
          <p>{r.response_text}</p>
        </div>
      )}
    </li>
  );
}

export default function ReviewList({ propertyId }) {
  const [sort, setSort] = useState('newest');
  const [items, setItems] = useState([]);
  const [meta, setMeta] = useState(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (nextPage, replace) => {
    setBusy(true);
    try {
      const res = await api('review', '/reviews/byProperty', { property_id: propertyId, sort, page: nextPage, page_size: PAGE });
      setItems((cur) => (replace ? res.items : [...cur, ...res.items]));
      setMeta({ total: res.review_count, average: res.average_rating });
      setPage(nextPage);
      setError(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }, [propertyId, sort]);

  useEffect(() => { setItems([]); setMeta(null); load(1, true); }, [load]);

  return (
    <section className="reviews">
      <div className="row spread">
        <h3>{meta?.total ? `Reviews (${meta.total})` : 'Reviews'}</h3>
        {meta?.total > 1 && (
          <select aria-label="Sort reviews" value={sort} onChange={(e) => setSort(e.target.value)}>
            {Object.entries(SORTS).map(([k, t]) => <option key={k} value={k}>{t}</option>)}
          </select>
        )}
      </div>
      {meta?.average != null && <p className="muted"><Stars value={meta.average} label="Average rating" /> {meta.average.toFixed(2)} average from {meta.total} review{meta.total === 1 ? '' : 's'}</p>}
      {error && <p className="error">{error}</p>}
      {meta && meta.total === 0 && <p className="muted">No reviews yet. Guests can review after a completed stay.</p>}
      <ul className="review-list">{items.map((r) => <Review key={r.review_id} r={r} />)}</ul>
      {meta && items.length < meta.total && (
        <button type="button" disabled={busy} onClick={() => load(page + 1, false)}>Show more reviews</button>
      )}
    </section>
  );
}
