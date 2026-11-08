// Colour → action layers. Groups the colours found in the designs on the bed,
// either exactly or by nearest match, and applies the active preset's rules.
import { colorMatchDistance as colorDistance, luminance } from './geom.js';

export const MODES = {
  fill: { label: 'Fill engrave', short: 'Fill' },
  line: { label: 'Line engrave', short: 'Line' },
  cut: { label: 'Cut', short: 'Cut' },
  off: { label: 'Ignore', short: 'Off' },
  image: { label: 'Photo engrave', short: 'Photo' },
};

export const DEFAULTS = {
  // Starting points for wood on a 10 W Pixi (from first real tests: under ~20% barely marks).
  fill: { power: 40, speed: 2000, passes: 1, interval: 0.1 },
  line: { power: 50, speed: 1500, passes: 1 },
  cut: { power: 100, speed: 300, passes: 3 },
  image: { power: 60, minPower: 15, speed: 3000, passes: 1, interval: 0.1, imageMode: 'grey', threshold: 128 },
};

export const BUILTIN_PRESETS = [
  {
    id: 'black-engrave-red-cut', name: 'Black = engrave, red = cut', builtin: true,
    rules: [
      { color: '#000000', target: 'fill', mode: 'fill', ...DEFAULTS.fill },
      { color: '#000000', target: 'stroke', mode: 'line', ...DEFAULTS.line },
      { color: '#ff0000', target: 'any', mode: 'cut', ...DEFAULTS.cut },
      { color: '#0000ff', target: 'any', mode: 'line', ...DEFAULTS.line, power: 40 },
      { color: '#ffffff', target: 'any', mode: 'off' },
    ],
  },
  {
    id: 'all-outlines-cut', name: 'Cut every outline', builtin: true,
    rules: [{ color: '*', target: 'any', mode: 'cut', ...DEFAULTS.cut }],
  },
  {
    id: 'engrave-everything', name: 'Engrave everything', builtin: true,
    rules: [{ color: '*', target: 'fill', mode: 'fill', ...DEFAULTS.fill }, { color: '*', target: 'stroke', mode: 'line', ...DEFAULTS.line }],
  },
];

function ruleMatches(rule, kind, color, matching) {
  if (rule.target !== 'any' && rule.target !== kind) return false;
  if (rule.color === '*') return true;
  if (matching.mode === 'exact') return rule.color.toLowerCase() === color.toLowerCase();
  return colorDistance(rule.color, color) <= matching.tolerance;
}

export function settingsFromPreset(preset, kind, color, matching) {
  if (kind === 'image') return { mode: 'image', ...DEFAULTS.image };
  let best = null, bd = Infinity;
  for (const r of preset?.rules || []) {
    if (!ruleMatches(r, kind, color, matching)) continue;
    const d = r.color === '*' ? 999 : colorDistance(r.color, color);
    if (d < bd) { bd = d; best = r; }
  }
  if (best) {
    const { color: _c, target: _t, ...s } = best;
    return { ...(DEFAULTS[s.mode] || {}), ...s };
  }
  // Nothing matched: near-white is ignored, outlines are engraved lines, fills are filled.
  if (luminance(color) > 0.93) return { mode: 'off', ...DEFAULTS.line };
  return kind === 'fill' ? { mode: 'fill', ...DEFAULTS.fill } : { mode: 'line', ...DEFAULTS.line };
}

// Build the layer list for the objects on the bed.
// Returns { layers:[{key,kind,color,members:[hex],count}], keyOf(kind,color) }
export function computeLayers(objects, matching, preset) {
  const counts = { stroke: new Map(), fill: new Map() };
  for (const o of objects) for (const p of o.design.paths) {
    if (p.stroke) counts.stroke.set(p.stroke, (counts.stroke.get(p.stroke) || 0) + 1);
    if (p.fill) counts.fill.set(p.fill, (counts.fill.get(p.fill) || 0) + 1);
  }
  const map = { stroke: new Map(), fill: new Map() }; // colour -> centre colour
  for (const kind of ['stroke', 'fill']) {
    const cols = [...counts[kind].entries()].sort((a, b) => b[1] - a[1]);
    if (matching.mode === 'exact') { for (const [c] of cols) map[kind].set(c, c); continue; }
    // Preset colours act as anchors so "near red" lands on the red rule.
    const centres = (preset?.rules || []).filter((r) => r.color !== '*' && (r.target === 'any' || r.target === kind)).map((r) => r.color);
    const used = [];
    for (const [c] of cols) {
      let best = null, bd = Infinity;
      for (const k of [...centres, ...used]) { const d = colorDistance(k, c); if (d < bd) { bd = d; best = k; } }
      if (best && bd <= matching.tolerance) map[kind].set(c, best);
      else { used.push(c); map[kind].set(c, c); }
    }
  }
  const layers = new Map();
  for (const kind of ['stroke', 'fill']) for (const [c, centre] of map[kind]) {
    const key = `${kind}|${centre}`;
    if (!layers.has(key)) layers.set(key, { key, kind, color: centre, members: [], count: 0 });
    const L = layers.get(key);
    L.members.push(c); L.count += counts[kind].get(c);
  }
  for (const o of objects) if (o.design.images?.length) layers.set(`image|${o.id}`, { key: `image|${o.id}`, kind: 'image', color: '#777777', members: [], count: o.design.images.length, name: o.name, objectId: o.id });
  const keyOf = (kind, color) => `${kind}|${map[kind].get(color) || color}`;
  return { layers: [...layers.values()], keyOf };
}

// Default run order: photos and fills first, then line engraving, cuts last.
export function sortLayers(layers, settings) {
  const rank = { image: 0, fill: 1, line: 2, cut: 3, off: 4 };
  return [...layers].sort((a, b) => {
    const sa = settings[a.key], sb = settings[b.key];
    const oa = sa?.order ?? 0, ob = sb?.order ?? 0;
    return (rank[sa?.mode] ?? 5) - (rank[sb?.mode] ?? 5) || oa - ob || a.key.localeCompare(b.key);
  });
}
