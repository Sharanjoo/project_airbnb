import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getSession } from '../../api/client.js';
import { useLiveUpdates } from '../../api/useLiveUpdates.js';
import { Stars } from '../../components/Stars.jsx';
import { errorText } from '../shared/bookingUi.jsx';

// What guests wrote about this host's listings, newest first, with a reply box.
// A reply can be written once, like on Airbnb. A new review shows up here by itself.

const FILTERS = { no: 'Needs a reply', yes: 'Answered', all: 'All' };
const PAGE = 10;
const SUB_LABELS = { cleanliness: 'Cleanliness', accuracy: 'Accuracy', communication: 'Communication', location: 'Location', value: 'Value' };

function ReplyBox({ review, onDone }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  async function send(e) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api('review', '/reviews/respond', { review_id: review.review_id, response_text: text });
      onDone();
    } catch (err) {
      if (err.code === 'INVALID_STATE_TRANSITION') return onDone(); // already answered
      setMsg(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <button type="button" onClick={() => setOpen(true)}>Reply</button>;
  return (
    <form className="filters" onSubmit={send}>
      <label>Your reply (shown on the listing, can only be written once)
        <textarea required maxLength="1000" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="row">
        <button className="primary" type="submit" disabled={busy || !text.trim()}>Post reply</button>
        <button type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {msg && <p className="error">{msg}</p>}
    </form>
  );
}

function HostReview({ r, onChanged }) {
  const subs = r.sub_ratings ? Object.entries(r.sub_ratings) : [];
  return (
    <li className="panel review">
      <div className="row spread">
        <div>
          <strong>{r.guest_first_name || 'A guest'}</strong>
          <span className="muted"> on </span>
          <Link to={`/properties/${r.property_id}`}>{r.property_title || r.property_id}</Link>
        </div>
        <span className="muted">{new Date(r.created_datetime).toLocaleDateString()}</span>
      </div>
      <Stars value={r.rating} label="Rating" />
      <p>{r.review_text}</p>
      {subs.length > 0 && <p className="subs muted">{subs.map(([k, v]) => <span key={k}>{SUB_LABELS[k] || k} {v}</span>)}</p>}
      {r.response_text
        ? <div className="reply"><strong>Your reply</strong><p>{r.response_text}</p></div>
        : <ReplyBox review={r} onDone={onChanged} />}
    </li>
  );
}

export default function HostReviews() {
  const session = getSession();
  const [filter, setFilter] = useState('no');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [banner, setBanner] = useState(null);

  const load = useCallback(async () => {
    if (session?.role !== 'host' && session?.role !== 'admin') return;
    try {
      setData(await api('review', '/reviews/byHost', { answered: filter, page, page_size: PAGE }));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [filter, page, session?.user_id, session?.role]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); }, [load]);

  useLiveUpdates(session ? [`user:${session.user_id}`] : [], (frame) => {
    if (frame.type !== 'review.created') return;
    setBanner('A guest just left a new review.');
    load();
  });

  if (!session) return <p>Please <Link to="/login">log in</Link> to see your reviews.</p>;
  if (session.role !== 'host' && session.role !== 'admin') return <p className="muted">Reviews of your listings is for hosts.</p>;

  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;
  const pick = (key) => { if (key !== filter) { setFilter(key); setPage(1); setData(null); setBanner(null); } };

  return (
    <div>
      <div className="row spread">
        <h1>Reviews of your listings</h1>
        <Link to="/host/listings">My listings</Link>
      </div>

      {data && (
        <p className="muted">
          {data.review_count === 0
            ? 'No reviews yet.'
            : <><Stars value={data.average_rating} label="Average rating" /> {data.average_rating.toFixed(2)} from {data.review_count} review{data.review_count === 1 ? '' : 's'}
              {data.unanswered > 0 && <> · <strong>{data.unanswered} waiting for your reply</strong></>}</>}
        </p>
      )}

      <div className="tabs">
        {Object.entries(FILTERS).map(([key, text]) => (
          <button key={key} type="button" className={key === filter ? 'tab active' : 'tab'} onClick={() => pick(key)}>{text}</button>
        ))}
      </div>

      {banner && <p className="notice">{banner}</p>}
      {error && <p className="error">{error}</p>}
      {!data && !error && <p className="muted">Loading...</p>}
      {data?.items.length === 0 && <p className="muted">{filter === 'no' ? 'Every review has a reply.' : 'Nothing here yet.'}</p>}
      <ul className="list">{data?.items.map((r) => <HostReview key={r.review_id} r={r} onChanged={load} />)}</ul>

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
