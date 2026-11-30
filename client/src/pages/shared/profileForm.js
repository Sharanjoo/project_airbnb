// Turning the profile form into the smallest update the server accepts. No React here.

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Form values from the stored profile (empty text instead of null). */
export function toForm(role, profile) {
  if (role === 'guest') {
    const prefs = profile.preferences || {};
    return {
      first_name: profile.first_name || '',
      last_name: profile.last_name || '',
      phone: profile.phone || '',
      location: profile.location || '',
      budget_max: prefs.budget_max ?? '',
      pet_friendly: Boolean(prefs.pet_friendly),
    };
  }
  return { name: profile.name || '', phone: profile.phone || '' };
}

/** Only what changed. Empty optional text becomes null, which clears it. Returns {} when nothing changed. */
export function changesFor(role, profile, form) {
  const before = toForm(role, profile);
  const out = {};
  const text = (key) => {
    if (same(before[key], form[key])) return;
    const v = String(form[key]).trim();
    out[key] = v === '' ? null : v;
  };
  if (role === 'guest') {
    text('first_name');
    text('last_name');
    text('phone');
    text('location');
    const budgetChanged = String(before.budget_max) !== String(form.budget_max);
    if (budgetChanged || before.pet_friendly !== form.pet_friendly) {
      const prefs = { ...(profile.preferences || {}) }; // keep the keys this form does not edit
      if (form.budget_max === '' || form.budget_max === null) delete prefs.budget_max;
      else prefs.budget_max = Number(form.budget_max);
      if (form.pet_friendly) prefs.pet_friendly = true;
      else delete prefs.pet_friendly;
      out.preferences = Object.keys(prefs).length ? prefs : null;
    }
  } else {
    text('name');
    text('phone');
  }
  // The server will not take a name that is empty.
  for (const k of ['first_name', 'last_name', 'name']) if (k in out && out[k] === null) delete out[k];
  return out;
}

/** What is wrong with the form, as sentences, or an empty list. */
export function problems(role, form) {
  const out = [];
  const nameKeys = role === 'guest' ? ['first_name', 'last_name'] : ['name'];
  for (const k of nameKeys) if (!String(form[k]).trim()) out.push('Name cannot be empty.');
  if (String(form.phone).trim() && !/^\+[1-9]\d{6,14}$/.test(String(form.phone).trim())) out.push('Phone must start with + and the country code, for example +14085550101.');
  if (role === 'guest' && form.budget_max !== '' && !(Number(form.budget_max) >= 0)) out.push('Budget must be a number, or empty.');
  return [...new Set(out)];
}

/** Password rules: what the server enforces, said before the request is sent. */
export function passwordProblems(current, next, confirm) {
  const out = [];
  if (!current) out.push('Enter your current password.');
  if (next.length < 8) out.push('The new password must be at least 8 characters.');
  if (new TextEncoder().encode(next).length > 72) out.push('The new password is too long (72 bytes at most).');
  if (next && next === current) out.push('The new password must be different from the current one.');
  if (next !== confirm) out.push('The two new passwords do not match.');
  return out;
}
