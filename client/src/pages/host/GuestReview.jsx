import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { Stars, StarInput } from '../../components/Stars.jsx';
import { errorText } from '../shared/bookingUi.jsx';

// Hosts and guests review each other, like on Airbnb. A host sees how past hosts rated a guest
// before answering a request, and can review the guest once the stay is over.

/** "★★★★☆ 4.5 from 2 reviews by hosts", or a plain line when there are none yet. */
export function GuestRating({ guestId }) {
  const [info, setInfo] = useState(null);
  useEffect(() => {
    setInfo(null);
    api('review', '/guestReviews/byGuest', { guest_id: guestId, page_size: 1 }).then(setInfo).catch(() => {});
  }, [guestId]);
  if (!info) return null;
  if (!info.review_count) return <span className="muted">No reviews from hosts yet</span>;
  return (
    <span className="muted">
      <Stars value={info.average_rating} label="Guest rating" /> {info.average_rating.toFixed(1)} from {info.review_count} review{info.review_count === 1 ? '' : 's'} by hosts
    </span>
  );
}

/** The form a host fills in after a completed stay. Shows a thank-you line when the guest was already reviewed. */
export function ReviewGuest({ reservationId, reviewed, onDone }) {
  const [open, setOpen] = useState(false);
  const [rating, setRating] = useState(5);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [done, setDone] = useState(reviewed);
  useEffect(() => setDone(reviewed), [reviewed]);

  if (done) return <p className="muted">You reviewed this guest.</p>;

  async function send(e) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api('review', '/guestReviews/create', { reservation_id: reservationId, rating, review_text: text });
      setDone(true);
      onDone?.();
    } catch (err) {
      if (err.code === 'ALREADY_REVIEWED') { setDone(true); return; }
      setMsg(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <button type="button" onClick={() => setOpen(true)}>Review guest</button>;
  return (
    <form className="filters" onSubmit={send}>
      <strong>How was your guest?</strong>
      <StarInput label="Guest rating" value={rating} onChange={setRating} />
      <label>Your review (at least 10 characters, other hosts will see it)
        <textarea required minLength="10" maxLength="1000" value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <div className="row">
        <button className="primary" type="submit" disabled={busy || text.trim().length < 10}>Post review</button>
        <button type="button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {msg && <p className="error">{msg}</p>}
    </form>
  );
}
