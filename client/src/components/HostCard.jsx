import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { hostFacts } from './hostFacts.js';

// "Hosted by ..." on a listing: who the host is, whether they are verified, how quickly they
// answer, and since when they have been hosting. Only signed-in people can look a host up,
// so this shows nothing for visitors who are not logged in.

export default function HostCard({ hostId }) {
  const [host, setHost] = useState(null);
  useEffect(() => {
    setHost(null);
    api('user', '/hosts/get', { host_id: hostId }).then(setHost).catch(() => {}); // no card if the lookup fails
  }, [hostId]);
  if (!host) return null;
  const facts = hostFacts(host);
  return (
    <div className="host-card">
      <strong>Hosted by {host.name}</strong>
      {facts.length > 0 && <span className="muted">{facts.join(' · ')}</span>}
    </div>
  );
}
