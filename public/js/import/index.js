// Picks the right importer for a file and returns a design in millimetres:
// { paths:[{stroke,fill,subpaths:[{pts,closed}]}], images:[...], width, height, warnings }
import { importSVG } from './svg.js';
import { importPDF } from './pdf.js';
import { importDXF } from './dxf.js';

export const SUPPORTED = ['svg', 'pdf', 'ai', 'dxf', 'png', 'jpg', 'jpeg', 'bmp', 'webp', 'gif'];
export const extOf = (name) => (name.split('.').pop() || '').toLowerCase();

export async function importFile(name, buffer, opts = {}) {
  const ext = extOf(name);
  switch (ext) {
    case 'svg': return importSVG(new TextDecoder().decode(buffer), opts);
    case 'pdf': case 'ai': return importPDF(buffer, opts);
    case 'dxf': return importDXF(new TextDecoder('latin1').decode(buffer), opts);
    case 'png': case 'jpg': case 'jpeg': case 'bmp': case 'webp': case 'gif': return importImage(buffer, ext, opts);
    case 'eps': throw new Error('EPS files can’t be read directly yet. Most design packs also include SVG or PDF versions of the same design; if not, open it in a free tool like Inkscape and save as SVG.');
    default: throw new Error(`.${ext} files aren’t supported.`);
  }
}

const MAX_PX = 2000;

export async function importImage(buffer, ext, opts = {}) {
  const type = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
  const url = URL.createObjectURL(new Blob([buffer], { type }));
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    let w = img.naturalWidth, h = img.naturalHeight;
    const k = Math.min(1, MAX_PX / Math.max(w, h));
    w = Math.round(w * k); h = Math.round(h * k);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); // transparent = no burn
    ctx.drawImage(img, 0, 0, w, h);
    // Store as greyscale to keep projects small and the engraving predictable.
    const d = ctx.getImageData(0, 0, w, h);
    for (let i = 0; i < d.data.length; i += 4) {
      const g = Math.round(0.2126 * d.data[i] + 0.7152 * d.data[i + 1] + 0.0722 * d.data[i + 2]);
      d.data[i] = d.data[i + 1] = d.data[i + 2] = g; d.data[i + 3] = 255;
    }
    ctx.putImageData(d, 0, 0);
    // Default size: 96 ppi, but no bigger than 80 mm on the long side.
    let mmW = img.naturalWidth * 25.4 / 96, mmH = img.naturalHeight * 25.4 / 96;
    const fit = Math.min(1, 80 / Math.max(mmW, mmH));
    mmW *= fit; mmH *= fit;
    return {
      paths: [],
      images: [{ dataUrl: c.toDataURL('image/png'), pxW: w, pxH: h, x: 0, y: 0, w: mmW, h: mmH }],
      width: mmW, height: mmH, warnings: [],
    };
  } catch {
    throw new Error('This picture couldn’t be opened.');
  } finally { URL.revokeObjectURL(url); }
}
