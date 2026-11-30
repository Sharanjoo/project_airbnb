import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { useLiveUpdates } from '../api/useLiveUpdates.js';
import { useSession } from '../api/useSession.js';
import {
  PAGE_SIZE, mergeNotifications, markIdsRead, markAllAsRead, countUnread,
} from './notifications.js';

// One inbox for the whole app. The bell in the top bar and the Notifications page both read
// from here, so there is one request and one live connection, not one per screen.

const Ctx = createContext(null);
const TOAST_MS = 6000;
const SAFETY_REFRESH_MS = 60000;

export function NotificationsProvider({ children }) {
  const session = useSession();
  const userId = session?.user_id || null;
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  const userRef = useRef(userId);
  userRef.current = userId;
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const refresh = useCallback(async () => {
    if (!userRef.current) return;
    const forUser = userRef.current;
    try {
      const page = await api('notification', '/notifications/list', { limit: PAGE_SIZE });
      if (userRef.current !== forUser) return; // the user changed while the request was running
      setItems((current) => mergeNotifications(current, page.items));
      setUnread(page.unread_count);
      setHasMore(page.has_more);
      setNextBefore((current) => current ?? page.next_before);
      setError(null);
      setLoaded(true);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  // A new person (or nobody) means a clean inbox.
  useEffect(() => {
    setItems([]);
    setUnread(0);
    setHasMore(false);
    setNextBefore(null);
    setLoaded(false);
    setError(null);
    setToast(null);
    if (userId) refresh();
  }, [userId, refresh]);

  // Safety net: a push that was missed while the connection was down shows up within a minute,
  // or at once when the person comes back to the tab.
  useEffect(() => {
    if (!userId) return undefined;
    const timer = setInterval(refresh, SAFETY_REFRESH_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [userId, refresh]);

  useLiveUpdates(userId ? [`user:${userId}`] : [], (frame) => {
    if (frame.type !== 'notification' || !frame.payload) return;
    const n = frame.payload;
    if (itemsRef.current.some((x) => x.notification_id === n.notification_id)) return; // already have it
    setItems((current) => mergeNotifications(current, [n]));
    if (!n.read_at) setUnread((u) => u + 1);
    setToast(n);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  });
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const markRead = useCallback(async (ids) => {
    if (!ids.length) return;
    setItems((current) => markIdsRead(current, ids));
    try {
      const res = await api('notification', '/notifications/markRead', { ids });
      setUnread(res.unread_count);
    } catch {
      refresh(); // put the list back the way the server has it
    }
  }, [refresh]);

  const markAll = useCallback(async () => {
    setItems((current) => markAllAsRead(current));
    setUnread(0);
    try {
      await api('notification', '/notifications/markAllRead', {});
    } catch {
      refresh();
    }
  }, [refresh]);

  const loadMore = useCallback(async () => {
    if (!nextBefore) return;
    try {
      const page = await api('notification', '/notifications/list', { limit: PAGE_SIZE, before: nextBefore });
      setItems((current) => mergeNotifications(current, page.items));
      setHasMore(page.has_more);
      setNextBefore(page.next_before);
    } catch (err) {
      setError(err.message);
    }
  }, [nextBefore]);

  const value = useMemo(() => ({
    items, unread: Math.max(unread, countUnread(items)), hasMore, loaded, error, toast,
    dismissToast: () => setToast(null), markRead, markAll, loadMore, refresh, signedIn: Boolean(userId),
  }), [items, unread, hasMore, loaded, error, toast, markRead, markAll, loadMore, refresh, userId]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useNotifications() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useNotifications must be used inside NotificationsProvider');
  return ctx;
}
