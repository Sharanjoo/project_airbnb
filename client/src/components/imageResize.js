import { MAX_SIDE, QUALITIES, TARGET_BYTES, dataUrlBytes, fitWithin } from './photoLogic.js';

// Shrinks a picture from a phone or camera in the browser before it is uploaded: at most 1600 pixels
// on the long side, saved as a JPEG, and made smaller step by step until it is under the size the
// server accepts. A transparent PNG gets a white background, because a JPEG has no transparency.

function load(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`${file.name || 'The file'} could not be opened as a picture.`)); };
    img.src = url;
  });
}

/** Returns a JPEG data URL for this picture, or throws a message a person can read. */
export async function shrinkToDataUrl(file) {
  const img = await load(file);
  const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight, MAX_SIDE);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  let url = '';
  for (const q of QUALITIES) {
    url = canvas.toDataURL('image/jpeg', q);
    if (dataUrlBytes(url) <= TARGET_BYTES) return url;
  }
  if (dataUrlBytes(url) > TARGET_BYTES * 1.4) throw new Error(`${file.name || 'The picture'} is still too big after shrinking. Try a smaller one.`);
  return url;
}
