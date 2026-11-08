// Rotary roller (AlgoLaser ARR on the Pixi).
//
// How the Pixi does it (from its own settings): in AlgoOS “ARR Horizontal” mode the roller
// takes over the Y axis ($101 becomes 80 steps/mm); in “ARR Vertical” it takes over X ($100 = 80).
// Homing and the machine's soft limits are switched off by AlgoOS in both ARR modes.
//
// The app lays the design out on an “unrolled” surface (one side = the object's circumference),
// then converts distances around the object into roller movement:
//   machine mm = surface mm × (mm per roller turn) / (π × roller diameter) × (contact Ø / engrave Ø)
// Jobs start from wherever the laser is pointing (G92 sets that spot as 0,0).

export const ROTARY_DEFAULTS = { rollerDia: 15.6, mmPerTurn: 39.82, mirrorH: true, mirrorV: false, maxRotSpeed: 2500 };
export const PROJECT_ROTARY_DEFAULTS = { mode: 'off', diameter: 70, engraveDia: 0, origin: 'lower-left' };

// Work out which mode the Pixi is in from its settings ($$ output).
export function detectMode(settings) {
  const x = Number(settings?.['100']), y = Number(settings?.['101']);
  if (!x || !y) return null;
  if (y < x - 0.5) return 'h';
  if (x < y - 0.5) return 'v';
  return 'off';
}

export const MODE_NAMES = { off: 'flat (XYZ)', h: 'ARR Horizontal', v: 'ARR Vertical' };

// Everything needed to plan and convert a rotary job, or null when rotary is off.
export function rotaryState(project, machineSettings) {
  const r = { ...PROJECT_ROTARY_DEFAULTS, ...(project.rotary || {}) };
  if (r.mode !== 'h' && r.mode !== 'v') return null;
  const rs = { ...ROTARY_DEFAULTS, ...(machineSettings.rotary || {}) };
  const dia = Math.max(5, r.diameter || 70);
  const engrave = r.engraveDia > 0 ? r.engraveDia : dia;
  const circ = Math.PI * engrave;
  const k = rs.mmPerTurn / (Math.PI * rs.rollerDia) * (dia / engrave);
  return {
    mode: r.mode, dia, engrave, circ, k, origin: r.origin,
    mirror: r.mode === 'h' ? !!rs.mirrorH : !!rs.mirrorV,
    maxRot: rs.maxRotSpeed || 2500, rs,
    along: r.mode === 'h' ? machineSettings.bedW : machineSettings.bedH, // travel along the object
  };
}

// The machine as the design canvas sees it in rotary mode: the unrolled surface.
export function virtualMachine(real, st) {
  if (!st) return real;
  const around = Math.round(st.circ * 10) / 10;
  return { ...real, bedW: st.mode === 'h' ? real.bedW : around, bedH: st.mode === 'h' ? around : real.bedH, origin: 'front-left', noClamp: true, rotaryState: st };
}

// The point on the design that sits under the laser when the job starts.
export function jobOrigin(box, st) {
  if (st.origin === 'center') return [(box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2];
  return [box.minX, box.maxY]; // lower-left corner (the front-left corner as seen from above)
}

// Convert planned ops (design mm on the unrolled surface, y down) to machine moves.
export function toRotaryOps(ops, box, st, travelSpeed = 3000) {
  const [ox, oy] = jobOrigin(box, st);
  const sgn = st.mirror ? -1 : 1;
  const conv = (x, y) => {
    const along = x - ox, up = oy - y; // design: right and up from the start point
    return st.mode === 'h' ? [along, up * st.k * sgn] : [along * st.k * sgn, up];
  };
  const out = [];
  let px = ox, py = oy, mx = 0, my = 0;
  for (const o of ops) {
    const [X, Y] = conv(o.x, o.y);
    const dxd = o.x - px, dyd = o.y - py;
    const Ld = Math.hypot(dxd, dyd), Lm = Math.hypot(X - mx, Y - my);
    const rot = Math.abs(st.mode === 'h' ? dyd : dxd); // surface distance travelled around the object
    let f = o.t === 'move' ? travelSpeed : o.f;
    if (Ld > 1e-9) {
      const rotSpeed = f * rot / Ld;
      if (rotSpeed > st.maxRot) f *= st.maxRot / rotSpeed; // don't spin so fast the object slips
      f *= Lm / Ld; // the feed rate the controller needs for that surface speed
    }
    f = Math.max(10, f);
    out.push({ ...o, x: X, y: Y, f: o.t === 'move' ? (rot > 1e-6 ? f : undefined) : f });
    px = o.x; py = o.y; mx = X; my = Y;
  }
  return out;
}

// Extra G-code around a rotary job: start where the laser is, finish back at the start.
export function rotaryWrap(st) {
  const back = Math.max(10, Math.round(st.maxRot * st.k));
  return {
    raw: true, returnHome: false,
    preamble: ['G92 X0 Y0 ; start from where the laser is pointing'],
    postamble: [`G1 X0 Y0 S0 F${back} ; back to the start point`, 'G92.1 ; clear the temporary origin'],
  };
}

// How far, and which way, the head travels along the object from its starting point.
export function travelNote(box, st) {
  const along = st.mode === 'h' ? box.maxX - box.minX : box.maxY - box.minY;
  const dir = st.mode === 'h' ? 'to the right' : 'towards the back';
  const n = Math.round(along * 10) / 10;
  return st.origin === 'center' ? `The head moves up to ${(n / 2).toFixed(1)} mm each way along the object from where it starts.` : `The head moves up to ${n} mm ${dir} from where it starts.`;
}
