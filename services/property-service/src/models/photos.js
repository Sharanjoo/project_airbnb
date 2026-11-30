// Data access for listing photos. Every query is parameterised. Photo number 0 is the cover, and the
// positions of a listing's photos are always 0, 1, 2 ... with no gaps: adding puts a photo last,
// removing and reordering renumber, all inside one transaction that holds the listing row locked,
// so two uploads at once can never go past the limit or take the same position.
const { getMysql, withTransaction, newId } = require('@airbnb/common');

const MAX_PHOTOS = 10;

/** The photos of one listing, in order. No image bytes. */
async function list(propertyId) {
  const [rows] = await getMysql().execute(
    'SELECT photo_id, position, content_type, size_bytes FROM property_photos WHERE property_id = ? ORDER BY position',
    [propertyId],
  );
  return rows;
}

/** The cover photo id for each of these listings, as a Map. Listings without photos are absent. */
async function covers(propertyIds) {
  const ids = [...new Set(propertyIds)].filter(Boolean);
  if (!ids.length) return new Map();
  const [rows] = await getMysql().query('SELECT property_id, photo_id FROM property_photos WHERE property_id IN (?) AND position = 0', [ids]);
  return new Map(rows.map((r) => [r.property_id, r.photo_id]));
}

/**
 * Add a photo at the end. Returns { added: false, reason: 'LIMIT' } when the listing already has
 * MAX_PHOTOS, otherwise { added: true, photo }.
 */
async function add(propertyId, { contentType, data }) {
  return withTransaction(async (conn) => {
    await conn.execute('SELECT property_id FROM properties WHERE property_id = ? FOR UPDATE', [propertyId]);
    const [[{ n }]] = await conn.execute('SELECT COUNT(*) AS n FROM property_photos WHERE property_id = ?', [propertyId]);
    if (n >= MAX_PHOTOS) return { added: false, reason: 'LIMIT' };
    const photoId = newId('pho');
    await conn.execute(
      'INSERT INTO property_photos (photo_id, property_id, position, content_type, size_bytes, data) VALUES (?, ?, ?, ?, ?, ?)',
      [photoId, propertyId, n, contentType, data.length, data],
    );
    return { added: true, photo: { photo_id: photoId, position: n, content_type: contentType, size_bytes: data.length } };
  });
}

/** One photo with its bytes, for serving. */
async function findData(photoId) {
  const [rows] = await getMysql().execute('SELECT photo_id, content_type, size_bytes, data FROM property_photos WHERE photo_id = ?', [photoId]);
  return rows[0] || null;
}

/** Remove a photo of this listing and close the gap. Returns false if the listing has no such photo. */
async function remove(propertyId, photoId) {
  return withTransaction(async (conn) => {
    await conn.execute('SELECT property_id FROM properties WHERE property_id = ? FOR UPDATE', [propertyId]);
    const [res] = await conn.execute('DELETE FROM property_photos WHERE property_id = ? AND photo_id = ?', [propertyId, photoId]);
    if (res.affectedRows !== 1) return false;
    const [rest] = await conn.execute('SELECT photo_id FROM property_photos WHERE property_id = ? ORDER BY position', [propertyId]);
    for (const [i, r] of rest.entries()) await conn.execute('UPDATE property_photos SET position = ? WHERE photo_id = ?', [i, r.photo_id]);
    return true;
  });
}

/**
 * Put the photos in this order (the first becomes the cover). The list must name exactly the
 * photos the listing has, each once. Returns true, or false if it does not match.
 */
async function reorder(propertyId, orderedIds) {
  return withTransaction(async (conn) => {
    await conn.execute('SELECT property_id FROM properties WHERE property_id = ? FOR UPDATE', [propertyId]);
    const [have] = await conn.execute('SELECT photo_id FROM property_photos WHERE property_id = ?', [propertyId]);
    const haveIds = new Set(have.map((r) => r.photo_id));
    if (haveIds.size !== orderedIds.length || !orderedIds.every((id) => haveIds.has(id))) return false;
    for (const [i, id] of orderedIds.entries()) {
      await conn.execute('UPDATE property_photos SET position = ? WHERE property_id = ? AND photo_id = ?', [i, propertyId, id]);
    }
    return true;
  });
}

module.exports = { list, covers, add, findData, remove, reorder, MAX_PHOTOS };
