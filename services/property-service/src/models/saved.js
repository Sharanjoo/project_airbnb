// Guests' saved (wish-listed) properties.
const { getMysql } = require('@airbnb/common');

/** Returns true if the saved state actually changed (so we only publish real changes). */
async function setSaved(guestId, propertyId, saved) {
  const db = getMysql();
  if (saved) {
    const [res] = await db.query(
      'INSERT IGNORE INTO saved_properties (guest_id, property_id) VALUES (?, ?)', [guestId, propertyId],
    );
    return res.affectedRows === 1;
  }
  const [res] = await db.query(
    'DELETE FROM saved_properties WHERE guest_id = ? AND property_id = ?', [guestId, propertyId],
  );
  return res.affectedRows === 1;
}

async function isSaved(guestId, propertyId) {
  const [rows] = await getMysql().query(
    'SELECT 1 FROM saved_properties WHERE guest_id = ? AND property_id = ?', [guestId, propertyId],
  );
  return rows.length > 0;
}

/** One page of a guest's saved listings, most recently saved first. Deleted listings are left out. */
async function listSaved(guestId, { page = 1, pageSize = 20 } = {}) {
  const db = getMysql();
  const [rows] = await db.query(
    `SELECT p.property_id, p.title, p.property_type, p.city, p.state, p.nightly_price, p.rating, p.review_count,
            p.capacity, p.status, s.saved_at
     FROM saved_properties s JOIN properties p ON p.property_id = s.property_id
     WHERE s.guest_id = ? AND p.status <> 'deleted'
     ORDER BY s.saved_at DESC, p.property_id
     LIMIT ? OFFSET ?`,
    [guestId, pageSize, (page - 1) * pageSize],
  );
  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM saved_properties s JOIN properties p ON p.property_id = s.property_id
     WHERE s.guest_id = ? AND p.status <> 'deleted'`,
    [guestId],
  );
  return { rows, total };
}

module.exports = { setSaved, isSaved, listSaved };
