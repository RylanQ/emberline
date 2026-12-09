// Materials: starting settings per material, plus the size of the stock piece on the bed.
// The numbers are starting points for a 10 W Pixi. Stage 3 calibration replaces them with
// values measured on your own machine.

export const BUILTIN_MATERIALS = [
  {
    id: 'plywood-3', name: 'Plywood / basswood 3 mm', thickness: 3, stock: { w: 100, h: 100 }, canCut: true,
    notes: 'Mask with tape to avoid smoke stains. Cutting 3 mm usually needs 2–3 passes.',
    settings: {
      fill: { power: 40, speed: 2000, interval: 0.1, passes: 1 },
      line: { power: 50, speed: 1500, passes: 1 },
      cut: { power: 100, speed: 300, passes: 3 },
      image: { power: 55, minPower: 15, speed: 3000, interval: 0.1, imageMode: 'jarvis', passes: 1 },
    },
  },
  {
    id: 'card', name: 'Card / thick paper', thickness: 0.4, stock: { w: 100, h: 100 }, canCut: true,
    notes: 'Burns easily: start low and keep an eye on it.',
    settings: {
      fill: { power: 18, speed: 3000, interval: 0.1, passes: 1 },
      line: { power: 22, speed: 2000, passes: 1 },
      cut: { power: 60, speed: 800, passes: 1 },
      image: { power: 25, minPower: 6, speed: 3000, interval: 0.1, imageMode: 'floyd', passes: 1 },
    },
  },
  {
    id: 'acrylic-dark-3', name: 'Acrylic 3 mm (black or dark, opaque)', thickness: 3, stock: { w: 100, h: 100 }, canCut: true,
    notes: 'Dark, opaque acrylic only: black works best. Clear, white, mirrored and blue acrylic won’t work, because the blue beam passes through or bounces off. Peel the protective film off the top first, and ventilate well: the fumes are strong. Cutting 3 mm is slow and may need extra passes.',
    settings: {
      fill: { power: 35, speed: 2500, interval: 0.1, passes: 1 },
      line: { power: 45, speed: 1500, passes: 1 },
      cut: { power: 100, speed: 180, passes: 3 },
      image: { power: 40, minPower: 8, speed: 2500, interval: 0.1, imageMode: 'jarvis', passes: 1 },
    },
  },
  {
    id: 'glass-painted', name: 'Glass with black paint', thickness: 3, stock: { w: 100, h: 100 }, canCut: false,
    notes: 'The laser removes the paint. If the paint is on the back and you look through the glass, press Mirror on your designs.',
    settings: {
      fill: { power: 45, speed: 2500, interval: 0.08, passes: 1 },
      line: { power: 50, speed: 1500, passes: 1 },
      cut: { power: 50, speed: 1500, passes: 1 },
      image: { power: 45, minPower: 0, speed: 2500, interval: 0.08, imageMode: 'jarvis', passes: 1 },
    },
  },
  {
    id: 'metal-card', name: 'Metal business card (anodised)', thickness: 0.5, stock: { w: 86, h: 54 }, canCut: false,
    notes: 'Works on black or coloured anodised aluminium. Bare silver metal needs marking spray first.',
    settings: {
      fill: { power: 70, speed: 1500, interval: 0.06, passes: 1 },
      line: { power: 70, speed: 1000, passes: 1 },
      cut: { power: 70, speed: 1000, passes: 1 },
      image: { power: 70, minPower: 0, speed: 1500, interval: 0.06, imageMode: 'jarvis', passes: 1 },
    },
  },
  {
    id: 'glass-painted-rotary', name: 'Painted glass or bottle (rotary)', thickness: 3, stock: { w: 100, h: 100 }, canCut: false, rotary: true,
    notes: 'For glasses and bottles coated in black paint, on the roller. Focus on the top of the object; curved surfaces usually need a little more power than flat.',
    settings: {
      fill: { power: 50, speed: 2000, interval: 0.08, passes: 1 },
      line: { power: 55, speed: 1200, passes: 1 },
      cut: { power: 55, speed: 1200, passes: 1 },
      image: { power: 50, minPower: 0, speed: 2000, interval: 0.08, imageMode: 'jarvis', passes: 1 },
    },
  },
  {
    id: 'tumbler-coated-rotary', name: 'Powder-coated tumbler or bottle (rotary)', thickness: 1, stock: { w: 100, h: 100 }, canCut: false, rotary: true,
    notes: 'Removes the coating to show the metal underneath. May need two passes; wipe off residue between passes.',
    settings: {
      fill: { power: 80, speed: 1500, interval: 0.07, passes: 1 },
      line: { power: 80, speed: 1000, passes: 1 },
      cut: { power: 80, speed: 1000, passes: 1 },
      image: { power: 80, minPower: 0, speed: 1500, interval: 0.07, imageMode: 'jarvis', passes: 1 },
    },
  },
];

// Overwrite each layer's numbers with the material's settings for that layer's mode.
export function applyMaterial(material, layerSettings) {
  for (const s of Object.values(layerSettings)) {
    const m = material.settings[s.mode];
    if (m) Object.assign(s, m);
  }
}

// Capture the current layers' numbers back into a material (first layer of each mode wins).
export function captureMaterial(material, layerSettings) {
  const out = structuredClone(material.settings);
  const seen = new Set();
  for (const s of Object.values(layerSettings)) {
    if (s.mode === 'off' || seen.has(s.mode)) continue;
    seen.add(s.mode);
    const keys = s.mode === 'image' ? ['power', 'minPower', 'speed', 'interval', 'imageMode', 'passes'] : s.mode === 'fill' ? ['power', 'speed', 'interval', 'passes'] : ['power', 'speed', 'passes'];
    out[s.mode] = Object.fromEntries(keys.filter((k) => s[k] !== undefined).map((k) => [k, s[k]]));
  }
  return out;
}
