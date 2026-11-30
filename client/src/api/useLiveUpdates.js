import { useEffect, useRef } from 'react';
import { getSession } from './client.js';

/** Close codes the gateway uses to say "do not come back with this token". */
const NO_RETRY_CODES = new Set([4401]);

/** Wait before reconnect number `attempt` (0 for the first): doubles up to 30 seconds, with some jitter so many tabs do not reconnect together. */
export function backoffDelay(attempt, random = Math.random) {
  const base = Math.min(1000 * 2 ** attempt, 30000);
  return Math.round(base / 2 + random() * (base / 2));
}

/**
 * Subscribe to real-time pushes from the notification gateway (13.4).
 *   useLiveUpdates(['property:prp_0001'], (frame) => { ... })
 * frame = { type, trace_id, event_at, sent_at, payload }
 * If the connection drops (the gateway restarts, the network blips) it reconnects by itself
 * and subscribes again. A refused token (4401) is not retried.
 */
export function useLiveUpdates(channels, onFrame) {
  const handler = useRef(onFrame);
  handler.current = onFrame;
  const key = channels.join(',');

  useEffect(() => {
    const token = getSession()?.token;
    if (!token) return undefined;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    let timer;
    let attempt = 0;
    let stopped = false;

    const connect = () => {
      ws = new WebSocket(`${proto}://${window.location.host}/ws?token=${encodeURIComponent(token)}`);
      ws.onopen = () => {
        attempt = 0;
        ws.send(JSON.stringify({ subscribe: key ? key.split(',') : [] }));
      };
      ws.onmessage = (e) => {
        try {
          handler.current(JSON.parse(e.data));
        } catch {
          /* ignore malformed frames */
        }
      };
      ws.onclose = (e) => {
        if (stopped || NO_RETRY_CODES.has(e.code)) return;
        timer = setTimeout(connect, backoffDelay(attempt));
        attempt += 1;
      };
    };
    connect();

    return () => {
      stopped = true;
      clearTimeout(timer);
      ws.close();
    };
  }, [key]);
}
