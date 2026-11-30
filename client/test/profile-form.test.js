import test from 'node:test';
import assert from 'node:assert/strict';
import { toForm, changesFor, problems, passwordProblems } from '../src/pages/shared/profileForm.js';

const guest = { first_name: 'Ana', last_name: 'Rivera', phone: '+14085550201', location: 'San Jose, CA', preferences: { budget_max: 250, amenities: ['wifi'] } };

test('nothing changed means nothing to send', () => {
  assert.deepEqual(changesFor('guest', guest, toForm('guest', guest)), {});
});

test('only the changed fields are sent', () => {
  const form = { ...toForm('guest', guest), location: 'Napa, CA' };
  assert.deepEqual(changesFor('guest', guest, form), { location: 'Napa, CA' });
});

test('emptying an optional field clears it, but a name can never be cleared', () => {
  const form = { ...toForm('guest', guest), phone: '', first_name: '  ' };
  assert.deepEqual(changesFor('guest', guest, form), { phone: null });
  assert.ok(problems('guest', form).includes('Name cannot be empty.'));
});

test('changing the budget keeps the preferences this form does not edit', () => {
  const form = { ...toForm('guest', guest), budget_max: '300' };
  assert.deepEqual(changesFor('guest', guest, form), { preferences: { budget_max: 300, amenities: ['wifi'] } });
  const pet = { ...toForm('guest', guest), pet_friendly: true };
  assert.deepEqual(changesFor('guest', guest, pet).preferences, { budget_max: 250, amenities: ['wifi'], pet_friendly: true });
});

test('a host can change the name and the phone', () => {
  const host = { name: 'Maya Chen', phone: null };
  assert.deepEqual(toForm('host', host), { name: 'Maya Chen', phone: '' });
  assert.deepEqual(changesFor('host', host, { name: 'Maya C.', phone: '+14085550101' }), { name: 'Maya C.', phone: '+14085550101' });
});

test('phone and budget are checked before sending', () => {
  assert.equal(problems('guest', { ...toForm('guest', guest), phone: '408 555 0101' }).length, 1);
  assert.equal(problems('guest', { ...toForm('guest', guest), phone: '+14085550101' }).length, 0);
  assert.equal(problems('guest', { ...toForm('guest', guest), budget_max: '-5' }).length, 1);
});

test('password rules match the server', () => {
  assert.deepEqual(passwordProblems('old-password', 'a-new-password', 'a-new-password'), []);
  assert.ok(passwordProblems('', 'a-new-password', 'a-new-password').length === 1);
  assert.ok(passwordProblems('x', 'short', 'short').some((m) => /8 characters/.test(m)));
  assert.ok(passwordProblems('same-password', 'same-password', 'same-password').some((m) => /different/.test(m)));
  assert.ok(passwordProblems('x', 'a-new-password', 'other').some((m) => /match/.test(m)));
  assert.ok(passwordProblems('x', 'é'.repeat(40), 'é'.repeat(40)).some((m) => /too long/.test(m)));
});
