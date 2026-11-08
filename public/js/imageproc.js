// Photo engraving: resample a picture to the laser's dot grid, adjust it and dither it.
// The same result drives both the on-screen preview and the G-code, so what you see is what burns.

const pixelCache = new WeakMap();

export async function imagePixels(im) {
  if (pixelCache.has(im)) return pixelCache.get(im);
  const p = (async () => {
    const img = new Image(); img.src = im.dataUrl; await img.decode();
    const c = document.createElement('canvas'); c.width = im.pxW; c.height = im.pxH;
    const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, im.pxW, im.pxH).data;
    const g = new Uint8Array(im.pxW * im.pxH);
    for (let i = 0; i < g.length; i++) g[i] = d[i * 4];
    return g;
  })();
  pixelCache.set(im, p);
  return p;
}

export const DITHERS = {
  grey: 'Greyscale (varying power)',
  threshold: 'Black & white',
  floyd: 'Dither: Floyd–Steinberg',
  jarvis: 'Dither: Jarvis (smooth)',
  stucki: 'Dither: Stucki',
  atkinson: 'Dither: Atkinson (high contrast)',
  ordered: 'Dither: Ordered pattern',
};

const KERNELS = {
  floyd: [[1, 0, 7], [-1, 1, 3], [0, 1, 5], [1, 1, 1]].map(([x, y, w]) => [x, y, w / 16]),
  jarvis: [[1, 0, 7], [2, 0, 5], [-2, 1, 3], [-1, 1, 5], [0, 1, 7], [1, 1, 5], [2, 1, 3], [-2, 2, 1], [-1, 2, 3], [0, 2, 5], [1, 2, 3], [2, 2, 1]].map(([x, y, w]) => [x, y, w / 48]),
  stucki: [[1, 0, 8], [2, 0, 4], [-2, 1, 2], [-1, 1, 4], [0, 1, 8], [1, 1, 4], [2, 1, 2], [-2, 2, 1], [-1, 2, 2], [0, 2, 4], [1, 2, 2], [2, 2, 1]].map(([x, y, w]) => [x, y, w / 42]),
  atkinson: [[1, 0, 1], [2, 0, 1], [-1, 1, 1], [0, 1, 1], [1, 1, 1], [0, 2, 1]].map(([x, y, w]) => [x, y, w / 8]),
};
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

// s: layer settings. bedW/bedH: size of the picture on the bed in mm. Returns { cols, rows, power: Float32Array }
export function processImage(px, im, s, bedW, bedH) {
  const step = Math.max(0.03, s.interval || 0.1);
  const cols = Math.max(1, Math.min(4000, Math.round(bedW / step)));
  const rows = Math.max(1, Math.min(4000, Math.round(bedH / step)));
  // Box-filter resample into the dot grid (values 0 = black .. 1 = white)
  const v = new Float32Array(cols * rows);
  const sx = im.pxW / cols, sy = im.pxH / rows;
  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor(r * sy), y1 = Math.max(y0 + 1, Math.floor((r + 1) * sy));
    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor(c * sx), x1 = Math.max(x0 + 1, Math.floor((c + 1) * sx));
      let sum = 0, n = 0;
      for (let y = y0; y < y1 && y < im.pxH; y += Math.max(1, ((y1 - y0) / 4) | 0)) {
        for (let x = x0; x < x1 && x < im.pxW; x += Math.max(1, ((x1 - x0) / 4) | 0)) { sum += px[y * im.pxW + x]; n++; }
      }
      v[r * cols + c] = n ? sum / n / 255 : 1;
    }
  }
  // Adjustments
  const bright = (s.brightness || 0) / 100, contrast = (s.contrast || 0) / 100, gamma = s.gamma || 1;
  const cf = contrast >= 0 ? 1 / Math.max(0.01, 1 - contrast) : 1 + contrast;
  for (let i = 0; i < v.length; i++) {
    let x = v[i];
    if (s.invert) x = 1 - x;
    x = (x - 0.5) * cf + 0.5 + bright;
    x = Math.min(1, Math.max(0, x));
    if (gamma !== 1) x = Math.pow(x, 1 / gamma);
    v[i] = x;
  }
  const maxP = s.power, minP = s.minPower || 0;
  const power = new Float32Array(cols * rows);
  const mode = s.imageMode || 'grey';
  if (mode === 'grey') {
    for (let i = 0; i < v.length; i++) { const dark = 1 - v[i]; power[i] = dark > 0.02 ? minP + dark * (maxP - minP) : 0; }
  } else if (mode === 'threshold') {
    const t = (s.threshold ?? 128) / 255;
    for (let i = 0; i < v.length; i++) power[i] = v[i] < t ? maxP : 0;
  } else if (mode === 'ordered') {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { const i = r * cols + c; power[i] = v[i] < BAYER[(r % 4) * 4 + (c % 4)] ? maxP : 0; }
  } else {
    const K = KERNELS[mode] || KERNELS.floyd;
    const e = Float32Array.from(v);
    for (let r = 0; r < rows; r++) {
      const ltr = r % 2 === 0; // serpentine scanning looks less streaky
      for (let k = 0; k < cols; k++) {
        const c = ltr ? k : cols - 1 - k;
        const i = r * cols + c;
        const old = e[i], nv = old < 0.5 ? 0 : 1, err = old - nv;
        power[i] = nv === 0 ? maxP : 0;
        for (const [dx, dy, w] of K) {
          const cc = c + (ltr ? dx : -dx), rr = r + dy;
          if (cc >= 0 && cc < cols && rr < rows) e[rr * cols + cc] += err * w;
        }
      }
    }
  }
  return { cols, rows, power, maxP: Math.max(1, maxP) };
}

// A canvas showing how dark each dot will burn (for the on-screen preview).
export function previewCanvas(res) {
  const c = document.createElement('canvas'); c.width = res.cols; c.height = res.rows;
  const ctx = c.getContext('2d');
  const id = ctx.createImageData(res.cols, res.rows);
  for (let i = 0; i < res.power.length; i++) {
    const shade = Math.round(255 - (res.power[i] / res.maxP) * 215);
    id.data[i * 4] = Math.min(255, shade + 10); id.data[i * 4 + 1] = Math.round(shade * 0.9); id.data[i * 4 + 2] = Math.round(shade * 0.8); id.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return c;
}
