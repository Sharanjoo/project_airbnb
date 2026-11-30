import test from 'node:test';
import assert from 'node:assert/strict';
import { hostFacts } from '../src/components/hostFacts.js';

test('a verified, quick host', () => {
  const facts = hostFacts({ verification_status: 'verified', host_since: '2024-03-02 10:00:00.000', response_rate: 0.95, response_time: 45 });
  assert.deepEqual(facts, ['Verified host', 'Hosting since 2024', '95% response rate', 'Usually replies within 45 min']);
});

test('a slower host is shown in hours, a new host has fewer facts', () => {
  assert.ok(hostFacts({ verification_status: 'pending', response_time: 180 }).includes('Usually replies within 3 h'));
  assert.deepEqual(hostFacts({ verification_status: 'pending', host_since: null, response_rate: null, response_time: null }), []);
});
