// The rules for listing photos in the browser, with no React or DOM in them so tests can run them.
// The server checks everything again (the real file type, the size, the count); these checks only
// save a host a failed upload and decide how a big camera picture is shrunk first.

export const MAX_PHOTOS = 10;
export const MAX_ORIGINAL_BYTES = 25 * 1024 * 1024; // what we are willing to open to shrink
export const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_SIDE = 1600; // longest side after shrinking, in pixels
export const TARGET_BYTES = 450 * 1024; // the server takes 650 KB, this leaves room
export const QUALITIES = [0.85, 0.75, 0.65, 0.5, 0.4];

/** The size to draw a picture at so its longest side is at most `max`, never bigger than the original. */
export function fitWithin(width, height, max = MAX_SIDE) {
  const longest = Math.max(width, height);
  if (longest <= max) return { width, height };
  const scale = max / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Why this file cannot be added, or null if it can. `count` is how many photos the listing has. */
export function checkFile(file, count) {
  if (count >= MAX_PHOTOS) return `A listing can have at most ${MAX_PHOTOS} photos. Remove one first.`;
  if (!ACCEPTED_TYPES.includes(file.type)) return `${file.name || 'This file'} is not a JPEG, PNG or WebP picture.`;
  if (file.size > MAX_ORIGINAL_BYTES) return `${file.name || 'This picture'} is too big to open (over ${MAX_ORIGINAL_BYTES / 1024 / 1024} MB).`;
  return null;
}

/** How many of these files fit before the listing is full. The rest are skipped, with a message. */
export function roomFor(count, files) {
  const room = Math.max(0, MAX_PHOTOS - count);
  return { accepted: files.slice(0, room), skipped: files.slice(room) };
}

/** The ids with this one moved to the front, so it becomes the cover. */
export function moveToFront(ids, id) {
  return ids.includes(id) ? [id, ...ids.filter((x) => x !== id)] : ids;
}

/** Size in bytes of the picture inside a base64 data URL. */
export function dataUrlBytes(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

/** The first quality (best to worst) whose result is small enough, given how many bytes each gives. Falls back to the smallest. */
export function pickQuality(sizeAt) {
  for (const q of QUALITIES) if (sizeAt(q) <= TARGET_BYTES) return q;
  return QUALITIES[QUALITIES.length - 1];
}
