import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { passwordProblems } from './shared/profileForm.js';
import { errorText } from './shared/bookingUi.jsx';

// Forgot your password: ask for a link by email, then choose a new password from that link.
// There is no mail server in this project, so the email is simulated (it is saved to the
// outbox and logged by the user service, see docs/everyday-features.md).

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('user', '/auth/password/forgot', { email, ...(role ? { role } : {}) });
      setSent(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <section className="panel auth">
        <h1>Check your email</h1>
        <p>If there is an account for {email}, we sent a link to choose a new password. It works once and for 30 minutes.</p>
        <p className="muted">Nothing arrived? Check the address, or ask again in a few minutes.</p>
        <Link to="/login">Back to log in</Link>
      </section>
    );
  }
  return (
    <section className="panel auth">
      <h1>Forgot your password?</h1>
      <form onSubmit={submit} className="auth-form">
        <label>Email<input required type="email" maxLength={255} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" /></label>
        <label>Account type (only if you have both)
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">Either</option>
            <option value="guest">Guest</option>
            <option value="host">Host</option>
          </select>
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Please wait...' : 'Send me a link'}</button>
        <Link to="/login" className="muted">Back to log in</Link>
      </form>
    </section>
  );
}

export function ResetPassword() {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const [f, setF] = useState({ next: '', confirm: '' });
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const issues = f.next || f.confirm ? passwordProblems('x', f.next, f.confirm) : [];

  async function submit(e) {
    e.preventDefault();
    if (passwordProblems('x', f.next, f.confirm).length) return;
    setBusy(true);
    setError(null);
    try {
      await api('user', '/auth/password/reset', { token, new_password: f.next });
      setDone(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  if (!token) return <p className="error">This link is missing its code. <Link to="/forgot-password">Ask for a new one</Link></p>;
  if (done) {
    return (
      <section className="panel auth">
        <h1>Password changed</h1>
        <p>You can log in with your new password now.</p>
        <Link to="/login">Log in</Link>
      </section>
    );
  }
  return (
    <section className="panel auth">
      <h1>Choose a new password</h1>
      <form onSubmit={submit} className="auth-form">
        <label>New password<input required type="password" autoComplete="new-password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></label>
        <label>Repeat the new password<input required type="password" autoComplete="new-password" value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} /></label>
        {issues.map((m) => <p key={m} className="error">{m}</p>)}
        {error && <p className="error" role="alert">{error} <Link to="/forgot-password">Ask for a new link</Link></p>}
        <button type="submit" className="primary" disabled={busy || issues.length > 0 || !f.next}>{busy ? 'Please wait...' : 'Change password'}</button>
      </form>
    </section>
  );
}
