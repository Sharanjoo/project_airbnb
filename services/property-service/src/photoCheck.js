// Checking an uploaded image before it is stored. The declared type is not trusted: the bytes
// themselves must start like a JPEG, a PNG or a WebP, and the same type must have been declared.
// SVG is deliberately not allowed (it can carry scripts), and nothing is ever served as anything
// other than one of the three types below.

const MAX_BYTES = 650 * 1024; // the JSON body limit is 1 MB and base64 adds a third
const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

const SIGNATURES = {
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};

/**
 * Turns an image data URL into { contentType, data } or returns { error } saying what is wrong,
 * in words a person can act on.
 */
function decodeImage(dataUrl) {
  const m = DATA_URL.exec(dataUrl || '');
  if (!m) return { error: 'The image must be a JPEG, PNG or WebP sent as a base64 data URL.' };
  const [, contentType, b64] = m;
  const data = Buffer.from(b64, 'base64');
  if (data.length === 0) return { error: 'The image is empty.' };
  if (data.length > MAX_BYTES) return { error: `The image is too large (${Math.round(data.length / 1024)} KB, at most ${Math.round(MAX_BYTES / 1024)} KB). Use a smaller picture.` };
  if (!SIGNATURES[contentType](data)) return { error: `The file is not really ${contentType.replace('image/', '').toUpperCase()}.` };
  return { contentType, data };
}

module.exports = { decodeImage, MAX_BYTES };
