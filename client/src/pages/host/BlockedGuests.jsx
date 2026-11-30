import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { errorText } from '../shared/bookingUi.jsx';

// The guests this host has blocked. A blocked guest cannot send a booking request or start a
// conversation with this host. Stays that are already confirmed are left alone.

export default function BlockedGuests({ reloadKey }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    try {
      setData(await api('booking', '/blocks/list', {}));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => { load(); }, [load, reloadKey]);

  async function unblock(guestId) {
    setBusy(guestId);
    try {
      await api('booking', '/blocks/remove', { guest_id: guestId });
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const count = data?.total ?? 0;
  return (
    <section className="panel blocked">
      <div className="row spread">
        <strong>Blocked guests{data ? ` (${count})` : ''}</strong>
        <button type="button" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <>
          {error && <p className="error">{error}</p>}
          {data && count === 0 && <p className="muted">You have not blocked anyone.</p>}
          <ul className="list">
            {data?.items.map((b) => (
              <li key={b.guest_id} className="row spread">
                <span>
                  {b.guest_name} <span className="muted">({b.guest_id})</span>
                  {b.reason && <span className="muted"> · {b.reason}</span>}
                </span>
                <button type="button" disabled={busy === b.guest_id} onClick={() => unblock(b.guest_id)}>Unblock</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
