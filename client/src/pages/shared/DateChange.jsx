import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { dateRange, errorText, money, useIdempotencyKeys } from './bookingUi.jsx';

// Changing the dates of a confirmed stay, like "Change reservation" on Airbnb. The guest asks
// for other dates, the host accepts or declines, and the guest can withdraw until then. The
// stay only moves when the host accepts and the new nights are still free.

const today = () => new Date().toISOString().slice(0, 10);

const RESULT_TEXT = {
  ACCEPTED: 'The host accepted. The stay now has the new dates.',
  DECLINED: 'The host declined. The original dates stay.',
  CANCELLED: 'You withdrew this request.',
  REJECTED: 'It could not be made. The original dates stay.',
  EXPIRED: 'The host did not answer in time. The original dates stay.',
};
const REASON_TEXT = {
  DATE_CONFLICT: 'The new dates were no longer available.',
  NOT_CONFIRMED: 'The stay was no longer confirmed.',
  NO_HOST_RESPONSE: 'The host did not answer within 24 hours.',
};

/** The guest's side, shown on a confirmed stay that has not started. */
export function GuestDateChange({ item, tick }) {
  const keys = useIdempotencyKeys();
  const [changes, setChanges] = useState(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ check_in: '', check_out: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  const load = useCallback(async () => {
    try {
      setChanges((await api('booking', '/bookings/change/byReservation', { reservation_id: item.reservation_id })).items);
    } catch {
      setChanges([]);
    }
  }, [item.reservation_id]);
  useEffect(() => { load(); }, [load, tick, item.check_in, item.check_out]);

  const pending = changes?.find((c) => c.status === 'PENDING');
  const last = changes?.find((c) => c.status !== 'PENDING' && c.status !== 'SUPERSEDED');

  async function send(e) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    const name = `change:${item.reservation_id}:${form.check_in}:${form.check_out}`;
    try {
      await api('booking', '/bookings/change/request', { reservation_id: item.reservation_id, ...form }, { idempotencyKey: keys.keyFor(name) });
      keys.forget(name);
      setOpen(false);
      setMsg({ ok: 'Request sent. The host has 24 hours to answer.' });
      setTimeout(load, 700); // the worker needs a moment to save it
    } catch (err) {
      if (!err.retryable) keys.forget(name);
      setMsg({ error: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  async function withdraw() {
    setBusy(true);
    setMsg(null);
    try {
      await api('booking', '/bookings/change/decide', { change_id: pending.change_id, decision: 'cancel' }, { idempotencyKey: crypto.randomUUID() });
      setTimeout(load, 700);
    } catch (err) {
      setMsg({ error: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  const nights = form.check_in && form.check_out ? Math.round((Date.parse(form.check_out) - Date.parse(form.check_in)) / 86400000) : 0;
  return (
    <div className="date-change">
      {pending && (
        <p className="notice">
          Waiting for the host to move your stay to <strong>{dateRange(pending.new_check_in, pending.new_check_out)}</strong> (new total {money(pending.new_total)}).{' '}
          <button type="button" className="link" disabled={busy} onClick={withdraw}>Withdraw the request</button>
        </p>
      )}
      {!pending && last && (
        <p className="muted">
          Your last date change request ({dateRange(last.new_check_in, last.new_check_out)}): {RESULT_TEXT[last.status]}
          {last.status === 'REJECTED' || last.status === 'EXPIRED' ? ` ${REASON_TEXT[last.reason] || ''}` : ''}
          {last.status === 'DECLINED' && last.reason ? ` Reason: ${last.reason}` : ''}
        </p>
      )}
      {!pending && !open && <button type="button" onClick={() => setOpen(true)}>Change dates</button>}
      {open && (
        <form className="filters" onSubmit={send}>
          <strong>Ask the host for other dates</strong>
          <div className="row">
            <label>New check in<input type="date" required min={today()} value={form.check_in} onChange={(e) => setForm({ ...form, check_in: e.target.value })} /></label>
            <label>New check out<input type="date" required min={form.check_in || today()} value={form.check_out} onChange={(e) => setForm({ ...form, check_out: e.target.value })} /></label>
          </div>
          <p className="muted">
            The price is worked out again for the new dates. Your current dates stay until the host accepts{nights > 0 ? ` (${nights} night${nights === 1 ? '' : 's'} requested)` : ''}.
          </p>
          <div className="row">
            <button className="primary" type="submit" disabled={busy || nights < 1}>Send request</button>
            <button type="button" onClick={() => setOpen(false)}>Back</button>
          </div>
        </form>
      )}
      {msg?.ok && <p>{msg.ok}</p>}
      {msg?.error && <p className="error">{msg.error}</p>}
    </div>
  );
}

/** The host's side: open requests on one listing, with accept and decline. */
export function HostDateChanges({ propertyId, tick, onChanged }) {
  const keys = useIdempotencyKeys();
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [declining, setDeclining] = useState(null); // change_id with the reason box open
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    if (!propertyId) return;
    try {
      setItems((await api('booking', '/bookings/change/pending', { property_id: propertyId })).items);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [propertyId]);
  useEffect(() => { load(); }, [load, tick]);

  async function decide(change, decision, text) {
    setBusy(change.change_id);
    setError(null);
    const name = `decide:${change.change_id}:${decision}`;
    try {
      await api('booking', '/bookings/change/decide', { change_id: change.change_id, decision, ...(text ? { reason: text } : {}) }, { idempotencyKey: keys.keyFor(name) });
      keys.forget(name);
      setDeclining(null);
      setReason('');
      setTimeout(() => { load(); onChanged?.(); }, 800); // the worker needs a moment
    } catch (err) {
      if (!err.retryable) keys.forget(name);
      setError(errorText(err));
      if (err.code === 'INVALID_STATE_TRANSITION') load();
    } finally {
      setBusy(null);
    }
  }

  if (!items?.length && !error) return null;
  return (
    <section className="panel date-changes">
      <strong>Date change requests ({items?.length || 0})</strong>
      {error && <p className="error">{error}</p>}
      <ul className="list">
        {items?.map((c) => (
          <li key={c.change_id} className="booking">
            <div>
              Guest {c.guest_id} wants to move <strong>{dateRange(c.old_check_in, c.old_check_out)}</strong> to <strong>{dateRange(c.new_check_in, c.new_check_out)}</strong>.
            </div>
            <div className="muted">Total {money(c.old_total)} now, {money(c.new_total)} with the new dates. Asked {new Date(c.requested_at).toLocaleString()}.</div>
            <div className="row">
              <button type="button" className="primary" disabled={busy === c.change_id} onClick={() => decide(c, 'approve')}>Accept</button>
              <button type="button" disabled={busy === c.change_id} onClick={() => setDeclining(declining === c.change_id ? null : c.change_id)}>Decline</button>
            </div>
            {declining === c.change_id && (
              <form className="filters" onSubmit={(e) => { e.preventDefault(); decide(c, 'decline', reason); }}>
                <label>Tell the guest why
                  <textarea required maxLength="500" value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
                <div className="row">
                  <button className="primary" type="submit" disabled={busy === c.change_id || !reason.trim()}>Decline request</button>
                  <button type="button" onClick={() => setDeclining(null)}>Back</button>
                </div>
              </form>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
