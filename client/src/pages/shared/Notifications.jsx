import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useNotifications } from '../../components/NotificationsContext.jsx';
import { NotificationItem } from '../../components/NotificationBell.jsx';
import { safeLink } from '../../components/notifications.js';

// The whole inbox: everything that was sent to you, newest first, with a filter for what is unread.

const KINDS = { all: 'All', booking: 'Bookings', message: 'Messages', review: 'Reviews', ai: 'AI' };

export default function Notifications() {
  const { items, unread, hasMore, loaded, error, signedIn, markRead, markAll, loadMore } = useNotifications();
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [kind, setKind] = useState('all');
  const navigate = useNavigate();

  if (!signedIn) return <p>Please <Link to="/login">log in</Link> to see your notifications.</p>;

  const shown = items.filter((n) => (!onlyUnread || !n.read_at) && (kind === 'all' || n.kind === kind));
  const open = (n) => {
    if (!n.read_at) markRead([n.notification_id]);
    const link = safeLink(n.link);
    if (link) navigate(link);
  };

  return (
    <div>
      <div className="row spread">
        <h1>Notifications</h1>
        <button type="button" disabled={!unread} onClick={markAll}>Mark all read{unread ? ` (${unread})` : ''}</button>
      </div>

      <div className="tabs">
        {Object.entries(KINDS).map(([key, text]) => (
          <button key={key} type="button" className={key === kind ? 'tab active' : 'tab'} onClick={() => setKind(key)}>{text}</button>
        ))}
        <label className="chip"><input type="checkbox" checked={onlyUnread} onChange={(e) => setOnlyUnread(e.target.checked)} /> Unread only</label>
      </div>

      {error && <p className="error">{error}</p>}
      {!loaded && !error && <p className="muted">Loading...</p>}
      {loaded && shown.length === 0 && (
        <p className="muted">{items.length === 0 ? 'Nothing yet. Booking updates, messages and reviews will show up here.' : 'Nothing matches this filter.'}</p>
      )}
      <div className="ntf-list page">
        {shown.map((n) => <NotificationItem key={n.notification_id} n={n} onOpen={open} />)}
      </div>
      {hasMore && <div className="pager"><button type="button" onClick={loadMore}>Load older</button></div>}
    </div>
  );
}
