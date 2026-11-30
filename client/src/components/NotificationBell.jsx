import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useNotifications } from './NotificationsContext.jsx';
import { ago, badgeText, safeLink } from './notifications.js';

// The bell in the top bar: a number for what is unread, a short list when you open it, and a
// small message that slides in when something new arrives. "See all" opens the full page.

export function NotificationItem({ n, onOpen }) {
  return (
    <button type="button" className={n.read_at ? 'ntf' : 'ntf ntf-new'} onClick={() => onOpen(n)}>
      <span className="ntf-title">{n.title}</span>
      <span className="ntf-body">{n.body}</span>
      <span className="ntf-time muted">{ago(n.created_at)}</span>
    </button>
  );
}

export default function NotificationBell() {
  const { items, unread, loaded, error, toast, dismissToast, markRead, markAll } = useNotifications();
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  const navigate = useNavigate();

  // Click outside or press Escape to close.
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const openItem = (n) => {
    if (!n.read_at) markRead([n.notification_id]);
    setOpen(false);
    dismissToast();
    const link = safeLink(n.link);
    if (link) navigate(link);
  };

  const badge = badgeText(unread);
  return (
    <div className="bell" ref={box}>
      <button
        type="button"
        className="bell-button"
        aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {badge && <span className="bell-badge">{badge}</span>}
      </button>

      {open && (
        <div className="bell-menu panel" role="dialog" aria-label="Notifications">
          <div className="row spread">
            <strong>Notifications</strong>
            <button type="button" className="link" disabled={!unread} onClick={markAll}>Mark all read</button>
          </div>
          {error && <p className="error">{error}</p>}
          {!loaded && !error && <p className="muted">Loading...</p>}
          {loaded && items.length === 0 && <p className="muted">Nothing yet. Booking updates, messages and reviews will show up here.</p>}
          <div className="ntf-list">
            {items.slice(0, 8).map((n) => <NotificationItem key={n.notification_id} n={n} onOpen={openItem} />)}
          </div>
          <Link to="/notifications" className="see-all" onClick={() => setOpen(false)}>See all notifications</Link>
        </div>
      )}

      {toast && !open && (
        <button type="button" className="toast" onClick={() => openItem(toast)}>
          <strong>{toast.title}</strong>
          <span>{toast.body}</span>
        </button>
      )}
    </div>
  );
}
