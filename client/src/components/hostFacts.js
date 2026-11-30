// The short facts shown under "Hosted by", from what the user service says about a host.

export function hostFacts(h) {
  const facts = [];
  if (h.verification_status === 'verified') facts.push('Verified host');
  if (h.host_since) facts.push(`Hosting since ${new Date(h.host_since.replace(' ', 'T')).getFullYear()}`);
  if (typeof h.response_rate === 'number') facts.push(`${Math.round(h.response_rate * 100)}% response rate`);
  if (typeof h.response_time === 'number') {
    facts.push(h.response_time < 60 ? `Usually replies within ${h.response_time} min` : `Usually replies within ${Math.round(h.response_time / 60)} h`);
  }
  return facts;
}
