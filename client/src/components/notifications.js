// The logic of the notification centre, with no React in it so tests can run it directly.

export const PAGE_SIZE = 20;

/** Newest first, one entry per notification_id. A repeat keeps the version that is already read. */
export function mergeNotifications(current, incoming) {
  const byId = new Map(current.map((n) => [n.notification_id, n]));
  for (const n of incoming) {
    const have = byId.get(n.notification_id);
    byId.set(n.notification_id, have && have.read_at ? have : n);
  }
  return [...byId.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : (a.notification_id < b.notification_id ? 1 : -1)));
}

/** The same list with these ids marked read. */
export function markIdsRead(list, ids, at = new Date().toISOString()) {
  const set = new Set(ids);
  return list.map((n) => (set.has(n.notification_id) && !n.read_at ? { ...n, read_at: at } : n));
}

export const markAllAsRead = (list, at = new Date().toISOString()) => list.map((n) => (n.read_at ? n : { ...n, read_at: at }));

export const countUnread = (list) => list.filter((n) => !n.read_at).length;

/** What the bell shows: nothing at 0, the number up to 9, then 9+. */
export const badgeText = (count) => (count <= 0 ? '' : count > 9 ? '9+' : String(count));

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function ago(iso, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

/** Only links inside the app are followed. Anything else (a full address, a script) is ignored. */
export const safeLink = (link) => (typeof link === 'string' && /^\/[A-Za-z0-9/_-]*$/.test(link) ? link : null);
