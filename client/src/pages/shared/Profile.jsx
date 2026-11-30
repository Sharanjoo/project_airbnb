import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, getSession, logout } from '../../api/client.js';
import { changesFor, passwordProblems, problems, toForm } from './profileForm.js';
import { errorText } from './bookingUi.jsx';
import { Stars } from '../../components/Stars.jsx';

// Your account: the details others see, a way to change your password, and (for guests)
// closing the account. Every change goes through the user service with its version check,
// so two open tabs cannot overwrite each other without a message.

function Details({ role, profile, onSaved }) {
  const [form, setForm] = useState(() => toForm(role, profile));
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setForm(toForm(role, profile)), [role, profile]);

  const set = (key) => (e) => setForm({ ...form, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const changes = changesFor(role, profile, form);
  const issues = problems(role, form);

  async function save(e) {
    e.preventDefault();
    if (issues.length || !Object.keys(changes).length) return;
    setBusy(true);
    setMsg(null);
    try {
      const idField = role === 'guest' ? { guest_id: profile.guest_id } : { host_id: profile.host_id };
      const updated = await api('user', role === 'guest' ? '/guests/update' : '/hosts/update', { ...idField, version: profile.version, ...changes });
      onSaved(updated);
      setMsg({ ok: 'Saved.' });
    } catch (err) {
      if (err.code === 'VERSION_CONFLICT') {
        setMsg({ error: 'Your profile was changed somewhere else. The latest details are shown now, check them and save again.' });
        onSaved(null); // reload
      } else {
        setMsg({ error: errorText(err) });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel filters" onSubmit={save}>
      <h2>Personal details</h2>
      <p className="muted">Email: {profile.email}</p>
      {role === 'guest' ? (
        <>
          <div className="row">
            <label>First name<input required maxLength="60" value={form.first_name} onChange={set('first_name')} /></label>
            <label>Last name<input required maxLength="60" value={form.last_name} onChange={set('last_name')} /></label>
          </div>
          <label>Where you live<input maxLength="120" value={form.location} onChange={set('location')} /></label>
        </>
      ) : (
        <label>Name<input required maxLength="120" value={form.name} onChange={set('name')} /></label>
      )}
      <label>Phone (with country code, for example +14085550101)<input value={form.phone} onChange={set('phone')} placeholder="Optional" /></label>
      {role === 'guest' && (
        <fieldset>
          <legend>Travel preferences</legend>
          <div className="row">
            <label>Budget per night, at most ($)<input type="number" min="0" value={form.budget_max} onChange={set('budget_max')} /></label>
            <label className="chip"><input type="checkbox" checked={form.pet_friendly} onChange={set('pet_friendly')} /> I travel with pets</label>
          </div>
        </fieldset>
      )}
      {issues.map((m) => <p key={m} className="error">{m}</p>)}
      <div className="row">
        <button className="primary" type="submit" disabled={busy || issues.length > 0 || Object.keys(changes).length === 0}>Save changes</button>
        {msg?.ok && <span>{msg.ok}</span>}
      </div>
      {msg?.error && <p className="error">{msg.error}</p>}
    </form>
  );
}

function Password() {
  const [f, setF] = useState({ current: '', next: '', confirm: '' });
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const issues = f.current || f.next || f.confirm ? passwordProblems(f.current, f.next, f.confirm) : [];
  const set = (key) => (e) => setF({ ...f, [key]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    if (passwordProblems(f.current, f.next, f.confirm).length) return;
    setBusy(true);
    setMsg(null);
    try {
      await api('user', '/auth/password/change', { current_password: f.current, new_password: f.next });
      setF({ current: '', next: '', confirm: '' });
      setMsg({ ok: 'Your password was changed.' });
    } catch (err) {
      setMsg({ error: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel filters" onSubmit={submit}>
      <h2>Password</h2>
      <label>Current password<input type="password" autoComplete="current-password" value={f.current} onChange={set('current')} /></label>
      <label>New password<input type="password" autoComplete="new-password" value={f.next} onChange={set('next')} /></label>
      <label>Repeat the new password<input type="password" autoComplete="new-password" value={f.confirm} onChange={set('confirm')} /></label>
      {issues.map((m) => <p key={m} className="error">{m}</p>)}
      <div className="row">
        <button className="primary" type="submit" disabled={busy || !f.current || !f.next}>Change password</button>
        {msg?.ok && <span>{msg.ok}</span>}
      </div>
      {msg?.error && <p className="error">{msg.error}</p>}
    </form>
  );
}

// What hosts wrote about you after your stays. Other hosts see this when you ask to book.
function ReviewsFromHosts() {
  const [data, setData] = useState(null);
  useEffect(() => { api('review', '/guestReviews/byGuest', { page_size: 10 }).then(setData).catch(() => {}); }, []);
  if (!data) return null;
  return (
    <section className="panel filters">
      <h2>Reviews from hosts</h2>
      {data.review_count === 0
        ? <p className="muted">No host has reviewed you yet. Reviews appear here after your stays.</p>
        : <p className="muted"><Stars value={data.average_rating} label="Average rating" /> {data.average_rating.toFixed(1)} from {data.review_count} review{data.review_count === 1 ? '' : 's'}</p>}
      <ul className="review-list">
        {data.items.map((r) => (
          <li key={r.review_id} className="review">
            <div className="row spread"><strong>{r.host_name || 'A host'}</strong><span className="muted">{new Date(r.created_datetime).toLocaleDateString()}</span></div>
            <Stars value={r.rating} label="Rating" />
            <p>{r.review_text}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

const PREFERENCE_LABELS = {
  message: 'New messages',
  review: 'Reviews and replies',
  ai: 'AI recommendation results',
};

// Which notifications you want in your inbox. Booking updates are always on.
function NotificationSettings() {
  const [prefs, setPrefs] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);

  useEffect(() => {
    api('notification', '/notifications/preferences', {}).then(setPrefs).catch((e) => setError(errorText(e)));
  }, []);

  async function toggle(kind) {
    setBusy(kind);
    setError(null);
    try {
      setPrefs(await api('notification', '/notifications/preferences/set', { [kind]: !prefs[kind] }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="panel filters">
      <h2>Notifications</h2>
      <p className="muted">Choose what shows up in your notification centre. Booking updates are always on, so you never miss a request, a confirmation or a cancellation.</p>
      {!prefs && !error && <p className="muted">Loading...</p>}
      {prefs && Object.entries(PREFERENCE_LABELS).map(([kind, text]) => (
        <label key={kind} className="chip">
          <input type="checkbox" checked={prefs[kind]} disabled={busy === kind} onChange={() => toggle(kind)} /> {text}
        </label>
      ))}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function CloseAccount({ guestId }) {
  const [step, setStep] = useState(0);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);

  async function close() {
    setBusy(true);
    setMsg(null);
    try {
      await api('user', '/guests/delete', { guest_id: guestId });
      logout();
    } catch (err) {
      setStep(0);
      setMsg(err.code === 'INVALID_STATE_TRANSITION' ? err.message : errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel filters">
      <h2>Close your account</h2>
      <p className="muted">You will be signed out and will not be able to log in again. You need to cancel your upcoming stays first.</p>
      {step === 0
        ? <button type="button" onClick={() => setStep(1)}>Close my account</button>
        : (
          <div className="row">
            <strong>Are you sure?</strong>
            <button type="button" className="primary" disabled={busy} onClick={close}>Yes, close it</button>
            <button type="button" onClick={() => setStep(0)}>Keep my account</button>
          </div>
        )}
      {msg && <p className="error">{msg}</p>}
    </section>
  );
}

export default function Profile() {
  const session = getSession();
  const [profile, setProfile] = useState(null);
  const [error, setError] = useState(null);
  const role = session?.role === 'guest' ? 'guest' : 'host'; // an admin is a host account

  const load = () => {
    const call = role === 'guest' ? api('user', '/guests/get', { guest_id: session.user_id }) : api('user', '/hosts/get', { host_id: session.user_id });
    call.then((p) => { setProfile(p); setError(null); }).catch((e) => setError(errorText(e)));
  };
  useEffect(() => { if (session) load(); }, [session?.user_id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!session) return <p>Please <Link to="/login">log in</Link> to see your account.</p>;

  return (
    <div className="profile">
      <h1>Account</h1>
      {error && <p className="error">{error}</p>}
      {!profile && !error && <p className="muted">Loading...</p>}
      {profile && (
        <>
          <Details role={role} profile={profile} onSaved={(p) => (p ? setProfile(p) : load())} />
          {session.role === 'guest' && <ReviewsFromHosts />}
          <NotificationSettings />
          <Password />
          {session.role === 'guest' && <CloseAccount guestId={session.user_id} />}
        </>
      )}
    </div>
  );
}
