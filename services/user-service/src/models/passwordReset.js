// Password reset links. The link carries a random token; only its SHA-256 hash is stored, so a
// copy of the database cannot be used to reset anyone's password. A token works once, for
// 30 minutes, and asking for a new one cancels the older ones.
const { createHash, randomBytes } = require('crypto');
const { getMysql } = require('@airbnb/common');

const TTL_MINUTES = 30;
const MAX_PER_HOUR = 5; // more requests than this for one account in an hour are ignored

const hashToken = (token) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('hex');

/** Make a token for one account. Returns it, or null when this account asked too often. */
async function issue(accountType, accountId) {
  const db = getMysql();
  const [[{ recent }]] = await db.query(
    'SELECT COUNT(*) AS recent FROM password_resets WHERE account_type = ? AND account_id = ? AND created_at > NOW(3) - INTERVAL 1 HOUR',
    [accountType, accountId],
  );
  if (recent >= MAX_PER_HOUR) return null;
  // A new link replaces the ones before it.
  await db.query('UPDATE password_resets SET used_at = NOW(3) WHERE account_type = ? AND account_id = ? AND used_at IS NULL', [accountType, accountId]);
  const token = newToken();
  await db.query(
    'INSERT INTO password_resets (token_hash, account_type, account_id, expires_at) VALUES (?, ?, ?, NOW(3) + INTERVAL ? MINUTE)',
    [hashToken(token), accountType, accountId, TTL_MINUTES],
  );
  return token;
}

/**
 * Spend a token: returns { account_type, account_id } if it was valid, unused and not expired
 * (and marks it used in the same statement, so two requests cannot both use it), otherwise null.
 */
async function consume(token) {
  const db = getMysql();
  const h = hashToken(token);
  const [res] = await db.query(
    'UPDATE password_resets SET used_at = NOW(3) WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW(3)',
    [h],
  );
  if (res.affectedRows !== 1) return null;
  const [rows] = await db.query('SELECT account_type, account_id FROM password_resets WHERE token_hash = ?', [h]);
  return rows[0] || null;
}

/** Cancel every open link for an account (after its password changed). */
async function cancelAll(accountType, accountId) {
  await getMysql().query('UPDATE password_resets SET used_at = NOW(3) WHERE account_type = ? AND account_id = ? AND used_at IS NULL', [accountType, accountId]);
}

module.exports = { issue, consume, cancelAll, hashToken, TTL_MINUTES, MAX_PER_HOUR };
