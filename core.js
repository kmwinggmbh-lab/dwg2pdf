// core.js – wandelt eine DwgDatabase (libredwg-web) in eine Zeichenliste
// und zeichnet diese Liste auf ein Canvas oder in ein jsPDF-Dokument.
// Keine DOM-Abhängigkeit: läuft auch in Node (für Tests).

/* ---------- Farben ---------- */
export const ACI = (() => {
  const t = new Array(256).fill(null);
  const base = [null, [255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [255, 0, 255], null, [128, 128, 128], [192, 192, 192]];
  for (let i = 1; i < 10; i++) t[i] = base[i];
  const lv = [1, 0.8, 0.6, 0.5, 0.3];
  for (let i = 10; i < 250; i++) {
    const h = Math.floor((i - 10) / 10) * 15, j = (i - 10) % 10, v = lv[j >> 1];
    let rgb = hsv(h);
    if (j & 1) rgb = rgb.map(c => c + (1 - c) * 0.5);
    t[i] = rgb.map(c => Math.floor(c * 255 * v + 1e-9));
  }
  const g = [51, 80, 105, 130, 190, 255];
  for (let i = 0; i < 6; i++) t[250 + i] = [g[i], g[i], g[i]];
  return t; // Index 7 = null = Vordergrund (auf Papier schwarz)
})();
function hsv(h) {
  const x = 1 - Math.abs(((h / 60) % 2) - 1);
  const s = [[1, x, 0], [x, 1, 0], [0, 1, x], [0, x, 1], [x, 0, 1], [1, 0, x]];
  return s[Math.floor(h / 60) % 6];
}

/* Linienstärke: libredwg liefert den Index (0..23), 29=VonLayer, 30=VonBlock, 31=Vorgabe */
const LW = [0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50, 53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211];
const LW_DEFAULT = 0.25;
function lwIdxToMm(i) { return i >= 0 && i < LW.length ? LW[i] / 100 : null; }

/* ---------- Affine Matrizen [a,b,c,d,e,f]: x'=a x + c y + e, y'=b x + d y + f ---------- */
const I = [1, 0, 0, 1, 0, 0];
export function mul(m, n) {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}
const T = (x, y) => [1, 0, 0, 1, x, y];
const R = a => [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0];
const S = (x, y) => [x, 0, 0, y, 0, 0];
const FLIPX = [-1, 0, 0, 1, 0, 0];
const scaleOf = m => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
const ocs = (e, m) => (e.extrusionDirection && e.extrusionDirection.z < -0.5 ? mul(m, FLIPX) : m);

/* ---------- Geometrie-Helfer ---------- */
const TAU = Math.PI * 2;
function arcPts(cx, cy, r, a0, a1, out, ccw = true) {
  let sw = a1 - a0;
  while (sw <= 0) sw += TAU;
  if (sw > TAU) sw = TAU;
  const n = Math.max(4, Math.ceil(sw / TAU * 128));
  for (let i = 0; i <= n; i++) {
    const a = a0 + sw * i / n, aa = ccw ? a : -a;
    out.push(cx + r * Math.cos(aa), cy + r * Math.sin(aa));
  }
  return out;
}
function ellPts(cx, cy, mx, my, ratio, t0, t1, out, ccw = true) {
  let sw = t1 - t0;
  while (sw <= 1e-12) sw += TAU;
  if (sw > TAU) sw = TAU;
  const n = Math.max(8, Math.ceil(sw / TAU * 128));
  const nx = -my * ratio, ny = mx * ratio;
  for (let i = 0; i <= n; i++) {
    let t = t0 + sw * i / n; if (!ccw) t = -t;
    const c = Math.cos(t), s = Math.sin(t);
    out.push(cx + mx * c + nx * s, cy + my * c + ny * s);
  }
  return out;
}
function bulgePts(vs, closed, out) {
  const n = vs.length;
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const v of vs) { if (v.x < bx0) bx0 = v.x; if (v.x > bx1) bx1 = v.x; if (v.y < by0) by0 = v.y; if (v.y > by1) by1 = v.y; }
  const tol = Math.max(Math.hypot(bx1 - bx0, by1 - by0) * 2e-4, 1e-9);
  for (let i = 0; i < n; i++) {
    const p = vs[i];
    out.push(p.x, p.y);
    if (!closed && i === n - 1) break;
    const q = vs[(i + 1) % n], b = p.bulge || 0;
    if (Math.abs(b) > 1e-9) {
      const dx = q.x - p.x, dy = q.y - p.y, L = Math.hypot(dx, dy);
      if (L < 1e-12) continue;
      const th = 4 * Math.atan(b), r = L / (2 * Math.sin(th / 2));
      const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2, h = r * Math.cos(th / 2);
      const cx = mx - h * dy / L, cy = my + h * dx / L;
      const a0 = Math.atan2(p.y - cy, p.x - cx);
      const ar = Math.abs(r), step = ar > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / ar)) : Math.PI;
      const segs = Math.max(2, Math.min(Math.ceil(Math.abs(th) / TAU * 128), Math.ceil(Math.abs(th) / step)));
      for (let k = 1; k < segs; k++) {
        const a = a0 + th * k / segs;
        out.push(cx + Math.abs(r) * Math.cos(a), cy + Math.abs(r) * Math.sin(a));
      }
    }
  }
  return out;
}
function nurbs(cps, degree, knots, weights, out) {
  const n = cps.length;
  if (n < 2) return out;
  const p = Math.min(degree || 3, n - 1);
  let U = knots && knots.length === n + p + 1 ? knots : null;
  if (!U) { U = []; for (let i = 0; i <= n + p; i++) U.push(i <= p ? 0 : i >= n ? n - p : i - p); }
  const w = i => (weights && weights[i] != null ? weights[i] : cps[i].weight != null ? cps[i].weight : 1);
  const u0 = U[p], u1 = U[n], steps = Math.min(4000, Math.max(32, n * 16));
  for (let s = 0; s <= steps; s++) {
    let u = u0 + (u1 - u0) * s / steps;
    if (u >= u1) u = u1 - 1e-10 * (u1 - u0 || 1);
    let k = p; while (k < n - 1 && U[k + 1] <= u) k++;
    const d = [];
    for (let j = 0; j <= p; j++) { const c = cps[j + k - p], ww = w(j + k - p); d.push([c.x * ww, c.y * ww, ww]); }
    for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) {
      const i = j + k - p, den = U[i + p - r + 1] - U[i], a = den ? (u - U[i]) / den : 0;
      d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1], (1 - a) * d[j - 1][2] + a * d[j][2]];
    }
    out.push(d[p][0] / d[p][2], d[p][1] / d[p][2]);
  }
  return out;
}
function catmull(pts, closed, out) {
  const n = pts.length; if (n < 2) return out;
  const g = i => (closed ? pts[(i + n) % n] : pts[Math.max(0, Math.min(n - 1, i))]);
  const last = closed ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const p0 = g(i - 1), p1 = g(i), p2 = g(i + 1), p3 = g(i + 2);
    for (let k = 0; k < 16; k++) {
      const t = k / 16, t2 = t * t, t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push(f(p0.x, p1.x, p2.x, p3.x), f(p0.y, p1.y, p2.y, p3.y));
    }
  }
  const e = closed ? pts[0] : pts[n - 1]; out.push(e.x, e.y);
  return out;
}
function xf(m, a) { // transformiert flaches Punktarray
  const o = new Float64Array(a.length);
  for (let i = 0; i < a.length; i += 2) { const x = a[i], y = a[i + 1]; o[i] = m[0] * x + m[2] * y + m[4]; o[i + 1] = m[1] * x + m[3] * y + m[5]; }
  return o;
}

/* ---------- Text ---------- */
const CP1252 = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
export function cleanText(s) {
  return String(s ?? '')
    .replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoOkK]/g, '').replace(/%%%/g, '%')
    .replace(/%%(\d{3})/g, (_, n) => String.fromCharCode(+n))
    .replace(/⌀/g, 'Ø').replace(/[−]/g, '-').replace(/[   ]/g, ' ')
    .replace(/[^\x20-\xFF]/g, ch => (CP1252.includes(ch) ? ch : '?'));
}
export function mtextLines(raw) {
  let s = String(raw ?? '');
  s = s.replace(/\\\\/g, '\u0001').replace(/\\\{/g, '\u0002').replace(/\\\}/g, '\u0003')
    .replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\S([^;]*?)[#^/]([^;]*?);/g, '$1/$2')
    .replace(/\\[Pp](?![a-z0-9.]*;)/g, '\n').replace(/\\P/g, '\n')
    .replace(/\\[FfHhWwQqTtAaCcp][^;\\]*;/g, '').replace(/\\p[^;]*;/g, '')
    .replace(/\\[LlOoKkNn]/g, '').replace(/\\~/g, ' ').replace(/[{}]/g, '')
    .replace(/\u0001/g, '\\').replace(/\u0002/g, '{').replace(/\u0003/g, '}');
  return s.split('\n').map(l => cleanText(l.replace(/\t/g, '    ')));
}

/* ---------- Aufbau der Zeichenliste ---------- */
// Primitive: {t:'L', p:Float64Array, z:closed, c, lw, wl (Breite in Welt), d:dash|null, ly:[layerIdx]}
//            {t:'F', r:[Float64Array...], c, ly}       Füllung (gerade-ungerade)
//            {t:'H', r:[...], c, lw, lines:[[x1,y1,x2,y2,dash,phase]], ly}   Musterschraffur
//            {t:'T', x,y, h, a, s, c, ly}              Text (Grundlinie, Höhe = Großbuchstabenhöhe)
//            {t:'P', x,y, c, ly}                       Punkt
//            {t:'V', key, M, sc, clip:[x0,y0,x1,y1], frozen:Set}   Ansichtsfenster (Layout)
export function buildDrawing(db, measure) {
  const layers = db.tables.LAYER.entries;
  const layerIdx = new Map(layers.map((l, i) => [l.name, i]));
  const layerByHandle = new Map(layers.map((l, i) => [l.handle, i]));
  const ltypes = new Map(db.tables.LTYPE.entries.map(l => [l.name.toUpperCase(), l]));
  const blocks = new Map(), blocksByHandle = new Map();
  for (const b of db.tables.BLOCK_RECORD.entries) { blocks.set(b.name, b); blocksByHandle.set(b.handle, b); }
  const ltscale = db.header.LTSCALE || 1;
  const skipped = new Map();
  const skip = t => skipped.set(t, (skipped.get(t) || 0) + 1);

  const layerColor = li => { const l = layers[li]; if (!l) return null; const ci = Math.abs(l.colorIndex ?? 7); return ci >= 1 && ci <= 255 ? ACI[ci] : null; };

  function dashFor(name, scale) {
    const lt = ltypes.get(String(name || '').toUpperCase());
    if (!lt || !lt.pattern || !lt.pattern.length) return null;
    const el = lt.pattern.map(p => p.elementLength * scale);
    return toDash(el);
  }

  function props(e, ctx) {
    const own = e.layer ?? '0';
    const effName = own === '0' && ctx.layerName ? ctx.layerName : own;
    let li = layerIdx.get(effName); if (li == null) li = layerIdx.get(own) ?? 0;
    const ownLi = layerIdx.get(own) ?? li;
    const ly = ctx.ly.includes(ownLi) ? ctx.ly : ctx.ly.concat(ownLi);
    // Farbe
    let c, ci = e.colorIndex;
    if (ci === 0) c = ctx.color;
    else if (ci == null || ci === 256) c = e.color != null && ci == null ? hexRgb(e.color) : layerColor(li);
    else if (e.color != null) c = hexRgb(e.color);
    else c = ci >= 1 && ci <= 255 ? ACI[ci] : null;
    // Linienstärke
    let lw, wi = e.lineweight;
    if (wi === 29 || wi == null) { const l = layers[li]; lw = l ? (l.lineweight === 31 || l.lineweight == null ? LW_DEFAULT : lwIdxToMm(l.lineweight) ?? LW_DEFAULT) : LW_DEFAULT; }
    else if (wi === 30) lw = ctx.lw;
    else lw = lwIdxToMm(wi) ?? LW_DEFAULT;
    // Linientyp
    let lt = e.lineType;
    if (!lt || /^bylayer$/i.test(lt)) lt = layers[li]?.lineType;
    else if (/^byblock$/i.test(lt)) lt = ctx.lt;
    return { li, ly, c, lw, lt, lts: (e.lineTypeScale || 1) };
  }

  function walk(ents, M, ctx, out, depth) {
    if (!ents || depth > 24) return;
    for (const e of ents) {
      if (e.isVisible === false) continue;
      try { entity(e, M, ctx, out, depth); } catch (err) { skip(e.type + ' (Fehler)'); }
    }
  }

  function line(out, pr, M, pts, closed, e, widthWorld) {
    if (pts.length < 4) return;
    const sc = scaleOf(M);
    const d = pr.lt && !/^continuous$/i.test(pr.lt) ? dashFor(pr.lt, ltscale * pr.lts * sc) : null;
    out.push({ t: 'L', p: xf(M, pts), z: closed, c: pr.c, lw: pr.lw, wl: widthWorld ? widthWorld * sc : 0, d, ly: pr.ly });
  }

  function text(out, pr, M, x, y, rot, h, str, ha, va, wf) {
    str = cleanText(str);
    if (!str.trim() || !(h > 0)) return;
    const ux = Math.cos(rot), uy = Math.sin(rot), vx = -uy, vy = ux;
    const w = measure(str) * (h / 0.718) * (wf || 1);
    const du = -w * ha / 2;
    const dv = va === 1 ? 0.21 * h / 0.718 : va === 2 ? -h / 2 : va === 3 ? -h : 0;
    const px = x + du * ux + dv * vx, py = y + du * uy + dv * vy;
    const P = [M[0] * px + M[2] * py + M[4], M[1] * px + M[3] * py + M[5]];
    const dx = M[0] * ux + M[2] * uy, dy = M[1] * ux + M[3] * uy;
    const hx = M[0] * vx + M[2] * vy, hy = M[1] * vx + M[3] * vy;
    out.push({ t: 'T', x: P[0], y: P[1], a: Math.atan2(dy, dx), h: h * Math.hypot(hx, hy), wf: (wf || 1) * Math.hypot(dx, dy) / (Math.hypot(hx, hy) || 1), s: str, c: pr.c, ly: pr.ly });
  }

  function mtext(out, pr, M, ins, rot, h, raw, attach, width, spacing) {
    let lines = mtextLines(raw);
    if (width > 0) {
      const wrapped = [];
      for (const l of lines) {
        const words = l.split(' '); let cur = '';
        for (const wd of words) {
          const test = cur ? cur + ' ' + wd : wd;
          if (cur && measure(test) * (h / 0.718) > width * 1.02) { wrapped.push(cur); cur = wd; } else cur = test;
        }
        wrapped.push(cur);
      }
      lines = wrapped;
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const n = lines.length; if (!n) return;
    const gap = h * 5 / 3 * (spacing || 1), H = h + (n - 1) * gap;
    const a = (attach || 1) - 1, col = a % 3, row = Math.floor(a / 3);
    const ux = Math.cos(rot), uy = Math.sin(rot);
    lines.forEach((l, i) => {
      const base = row === 0 ? -h - i * gap : row === 1 ? H / 2 - h - i * gap : (n - 1 - i) * gap;
      const x = ins.x - base * uy, y = ins.y + base * ux;
      text(out, pr, M, x, y, rot, h, l, col, 0, 1);
    });
  }

  function textEntity(out, pr, M, t) {
    const hal = t.halign || 0, val = t.valign || 0;
    const useEnd = (hal !== 0 || val !== 0) && hal !== 3 && hal !== 5 && t.endPoint;
    const p = useEnd ? t.endPoint : t.startPoint;
    let ha = hal === 1 || hal === 4 ? 1 : hal === 2 ? 2 : 0, va = hal === 4 ? 2 : val;
    if (hal === 3 || hal === 5) { ha = 0; va = 0; }
    text(out, pr, M, p.x, p.y, t.rotation || 0, t.textHeight, t.text, ha, va, t.xScale || 1);
  }

  function insertBlock(e, b, M, pr, out, depth, ins, rot, sx, sy, cols, rows, cs, rs) {
    const base = b.basePoint || { x: 0, y: 0 };
    const nctx = { attr: false, layerName: layers[pr.li]?.name, color: pr.c, lw: pr.lw, lt: pr.lt, ly: pr.ly };
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const m = mul(mul(mul(mul(M, T(ins.x, ins.y)), R(rot)), T(c * cs, r * rs)), mul(S(sx, sy), T(-base.x, -base.y)));
      walk(b.entities, m, nctx, out, depth + 1);
    }
  }

  function entity(e, M0, ctx, out, depth) {
    const pr = props(e, ctx);
    const M = ocs(e, M0);
    switch (e.type) {
      case 'LINE':
        line(out, pr, M0, [e.startPoint.x, e.startPoint.y, e.endPoint.x, e.endPoint.y], false, e); break;
      case 'CIRCLE':
        line(out, pr, M, arcPts(e.center.x, e.center.y, e.radius, 0, TAU, []), true, e); break;
      case 'ARC':
        line(out, pr, M, arcPts(e.center.x, e.center.y, e.radius, e.startAngle, e.endAngle, []), false, e); break;
      case 'ELLIPSE': {
        const full = Math.abs(e.endAngle - e.startAngle) < 1e-9 || Math.abs(Math.abs(e.endAngle - e.startAngle) - TAU) < 1e-9;
        line(out, pr, M0, ellPts(e.center.x, e.center.y, e.majorAxisEndPoint.x, e.majorAxisEndPoint.y, e.axisRatio,
          full ? 0 : e.startAngle, full ? TAU : e.endAngle, []), full, e); break;
      }
      case 'LWPOLYLINE': {
        const closed = !!((e.flag & 512) || (e.flag & 1));
        if (!e.vertices?.length) break;
        line(out, pr, M, bulgePts(e.vertices, closed, []), closed, e, e.constantWidth || 0); break;
      }
      case 'POLYLINE2D': case 'POLYLINE3D': case 'POLYLINE': {
        const closed = !!(e.flag & 1);
        let vs = (e.vertices || []).filter(v => !(v.flag & 16));
        if (e.flag & 64) { // Polyface-Netz: nur Stützpunkte als Linienzug
          vs = vs.filter(v => v.flag & 64 || !(v.flag & 128) || (v.x || v.y));
        }
        if (vs.length < 2) break;
        line(out, pr, e.type === 'POLYLINE2D' ? M : M0, bulgePts(vs, closed, []), closed, e, e.startWidth || 0); break;
      }
      case 'SPLINE': {
        const closed = !!(e.flag & 1);
        let pts = [];
        if (e.controlPoints?.length >= 2) nurbs(e.controlPoints, e.degree, e.knots, e.weights, pts);
        else if (e.fitPoints?.length >= 2) catmull(e.fitPoints, closed, pts);
        line(out, pr, M0, pts, false, e); break;
      }
      case 'POINT': {
        const p = [M0[0] * e.position.x + M0[2] * e.position.y + M0[4], M0[1] * e.position.x + M0[3] * e.position.y + M0[5]];
        out.push({ t: 'P', x: p[0], y: p[1], c: pr.c, ly: pr.ly }); break;
      }
      case 'SOLID': case 'TRACE': {
        const q = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3].filter(Boolean);
        out.push({ t: 'F', r: [xf(M, q.flatMap(p => [p.x, p.y]))], c: pr.c, ly: pr.ly }); break;
      }
      case '3DFACE': {
        const q = [e.corner1, e.corner2, e.corner3, e.corner4].filter(Boolean);
        line(out, pr, M0, q.flatMap(p => [p.x, p.y]), true, e); break;
      }
      case 'TEXT': textEntity(out, pr, M, e); break;
      case 'ATTRIB': if (ctx.attr && !(e.flags & 1) && e.text) textEntity(out, pr, M, e.text); break; // nur über INSERT.attribs
      case 'ATTDEF': break; // Attributdefinitionen werden nicht geplottet
      case 'MTEXT': {
        const rot = e.direction && (e.direction.x || e.direction.y) ? Math.atan2(e.direction.y, e.direction.x) : (e.rotation || 0);
        mtext(out, pr, M, e.insertionPoint, rot, e.textHeight, e.text, e.attachmentPoint, e.rectWidth, e.lineSpacing); break;
      }
      case 'INSERT': {
        const b = blocks.get(e.name);
        if (b) insertBlock(e, b, M, pr, out, depth, e.insertionPoint, e.rotation || 0, e.xScale ?? 1, e.yScale ?? 1,
          Math.max(1, e.columnCount || 1), Math.max(1, e.rowCount || 1), e.columnSpacing || 0, e.rowSpacing || 0);
        walk(e.attribs, M0, { ...ctx, attr: true }, out, depth);
        break;
      }
      case 'DIMENSION': case 'ARC_DIMENSION': case 'LARGE_RADIAL_DIMENSION': {
        const b = blocks.get(e.name);
        if (b) insertBlock(e, b, M, pr, out, depth, e.insertionPoint || { x: 0, y: 0 }, 0, 1, 1, 1, 1, 0, 0);
        else skip(e.type);
        break;
      }
      case 'ACAD_TABLE': case 'TABLE': {
        const b = blocksByHandle.get(e.blockRecordHandle);
        const dv = e.directionVector, rot = dv && (dv.x || dv.y) ? Math.atan2(dv.y, dv.x) : 0;
        if (b) insertBlock(e, b, M0, pr, out, depth, e.startPoint || e.insertionPoint || { x: 0, y: 0 }, rot, 1, 1, 1, 1, 0, 0); else skip(e.type);
        break;
      }
      case 'HATCH': hatch(e, M, pr, out); break;
      case 'MLINE': {
        const n = e.numberOfLines || e.vertices?.[0]?.lines?.length || 0;
        for (let i = 0; i < n; i++) {
          const pts = [];
          for (const v of e.vertices || []) {
            const o = v.lines?.[i]?.segmentParams?.[0] || 0;
            pts.push(v.vertex.x + v.miterDirection.x * o, v.vertex.y + v.miterDirection.y * o);
          }
          line(out, pr, M0, pts, !!(e.flags & 2), e);
        }
        break;
      }
      case 'LEADER': {
        const vs = e.vertices || [];
        if (vs.length >= 2) line(out, pr, M0, vs.flatMap(p => [p.x, p.y]), false, e);
        break;
      }
      case 'MULTILEADER': {
        for (const sec of e.leaderSections || []) {
          const last = sec.lastLeaderLinePoint;
          for (const ll of sec.leaderLines || []) {
            const vs = (ll.vertices || []).concat(last ? [last] : []);
            if (vs.length >= 2) {
              line(out, pr, M0, vs.flatMap(p => [p.x, p.y]), false, e);
              const a = e.arrowheadSize || 0, p0 = vs[0], p1 = vs[1], L = Math.hypot(p1.x - p0.x, p1.y - p0.y);
              if (a > 0 && L > 0) {
                const ux = (p1.x - p0.x) / L, uy = (p1.y - p0.y) / L, w = a / 6;
                out.push({ t: 'F', r: [xf(M0, [p0.x, p0.y, p0.x + ux * a - uy * w, p0.y + uy * a + ux * w, p0.x + ux * a + uy * w, p0.y + uy * a - ux * w])], c: pr.c, ly: pr.ly });
              }
            }
          }
          if (last && sec.doglegVector && e.doglegEnabled) {
            const dl = sec.doglegLength || e.doglegLength || 0;
            line(out, pr, M0, [last.x, last.y, last.x + sec.doglegVector.x * dl, last.y + sec.doglegVector.y * dl], false, e);
          }
        }
        if (e.hasMText && e.textContent && e.textAnchor) {
          const d = e.textDirection || { x: 1, y: 0 };
          mtext(out, pr, M0, e.textAnchor, Math.atan2(d.y, d.x), e.textHeight || 2.5, e.textContent, e.textAttachmentPoint || 1, e.textWidth || 0, e.textLineSpacingFactor);
        }
        if (e.hasBlock) skip('MULTILEADER-Block');
        break;
      }
      case 'VIEWPORT': {
        if (e.viewportId === 1 || e.status === 0 || !(e.viewHeight > 0) || !(e.height > 0)) break;
        if (e.viewDirection && Math.abs(e.viewDirection.z) < 0.999) { skip('VIEWPORT (3D-Ansicht)'); break; }
        const k = e.height / e.viewHeight, tg = e.targetPoint || { x: 0, y: 0 }, dc = e.displayCenter || { x: 0, y: 0 };
        let Mv = mul(T(e.viewportCenter.x, e.viewportCenter.y), mul(S(k, k), mul(R(e.viewTwistAngle || 0), T(-dc.x - tg.x, -dc.y - tg.y))));
        Mv = mul(M0, Mv);
        const cx = e.viewportCenter.x, cy = e.viewportCenter.y, hw = e.width / 2, hh = e.height / 2;
        const frozen = new Set((e.frozenLayerIds || []).map(h => layerByHandle.get(h)).filter(x => x != null));
        out.push({ t: 'V', M: Mv, clip: [cx - hw, cy - hh, cx + hw, cy + hh], frozen, ly: pr.ly });
        break;
      }
      case 'XLINE': case 'RAY': case 'WIPEOUT': case 'REGION': case '3DSOLID': case 'BODY': case 'IMAGE':
      case 'TOLERANCE': case 'OLE2FRAME': case 'MESH': case 'SURFACE': default:
        skip(e.type);
    }
  }

  function hatchRings(e) {
    const rings = [];
    for (const bp of e.boundaryPaths || []) {
      const pts = [];
      if (bp.vertices) bulgePts(bp.vertices, true, pts);
      else for (const ed of bp.edges || []) {
        if (ed.type === 1) pts.push(ed.start.x, ed.start.y, ed.end.x, ed.end.y);
        else if (ed.type === 2) arcPts(ed.center.x, ed.center.y, ed.radius, ed.startAngle, ed.endAngle, pts, ed.isCCW !== false);
        else if (ed.type === 3) ellPts(ed.center.x, ed.center.y, ed.end.x, ed.end.y, ed.lengthOfMinorAxis, ed.startAngle, ed.endAngle, pts, ed.isCCW !== false);
        else if (ed.type === 4) {
          if (ed.controlPoints?.length >= 2) nurbs(ed.controlPoints, ed.degree, ed.knots, null, pts);
          else if (ed.fitDatum?.length >= 2) catmull(ed.fitDatum, false, pts);
        }
      }
      if (pts.length >= 6) rings.push(pts);
    }
    return rings;
  }

  function hatch(e, M, pr, out) {
    const rings = hatchRings(e);
    if (!rings.length) return;
    const W = rings.map(r => xf(M, r));
    if (e.solidFill === 1 || e.gradientFlag === 1) {
      let c = pr.c;
      if (e.gradientFlag === 1 && e.gradientColors?.length) {
        const g = e.gradientColors[0];
        c = g.colorIndex >= 1 && g.colorIndex <= 255 ? ACI[g.colorIndex] : g.rgb != null ? hexRgb(g.rgb) : c;
      }
      out.push({ t: 'F', r: W, c, ly: pr.ly }); return;
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) { x0 = Math.min(x0, r[i]); x1 = Math.max(x1, r[i]); y0 = Math.min(y0, r[i + 1]); y1 = Math.max(y1, r[i + 1]); }
    const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const lines = [], sc = scaleOf(M);
    let dense = false;
    for (const dl of e.definitionLines || []) {
      const a = dl.angle || 0, dx = Math.cos(a), dy = Math.sin(a), nx = -dy, ny = dx;
      const sn = dl.offset.x * nx + dl.offset.y * ny;
      if (Math.abs(sn) < 1e-9) continue;
      const bn = dl.base.x * nx + dl.base.y * ny;
      const ns = corners.map(c => c[0] * nx + c[1] * ny);
      let ka = (Math.min(...ns) - bn) / sn, kb = (Math.max(...ns) - bn) / sn;
      if (ka > kb) [ka, kb] = [kb, ka];
      ka = Math.floor(ka); kb = Math.ceil(kb);
      if (kb - ka > 4000 || lines.length > 20000) { dense = true; break; }
      const dash0 = dl.dashLengths?.length ? toDash(dl.dashLengths) : null;
      const dash = dash0 ? scaleDash(dash0, sc) : null;
      for (let k = ka; k <= kb; k++) {
        const ox = dl.base.x + k * dl.offset.x, oy = dl.base.y + k * dl.offset.y;
        const ts = corners.map(c => (c[0] - ox) * dx + (c[1] - oy) * dy);
        const t0 = Math.min(...ts), t1 = Math.max(...ts);
        const p = xf(M, [ox + dx * t0, oy + dy * t0, ox + dx * t1, oy + dy * t1]);
        const ph = dash0 ? ((t0 % dash0.len) + dash0.len) % dash0.len : 0;
        lines.push([p[0], p[1], p[2], p[3], dash, ph * sc]);
      }
    }
    if (dense || !lines.length) { out.push({ t: 'F', r: W, c: pr.c, ly: pr.ly, tint: 0.25 }); return; }
    out.push({ t: 'H', r: W, c: pr.c, lw: Math.min(pr.lw, 0.18), lines, ly: pr.ly });
  }

  function hexRgb(v) { v = Number(v) >>> 0; return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; }

  const spaceOf = name => (db.tables.BLOCK_RECORD.entries.find(b => b.name.toUpperCase() === name.toUpperCase()));
  function buildSpace(block) {
    const out = [];
    const root = { layerName: null, color: null, lw: LW_DEFAULT, lt: 'Continuous', ly: [] };
    walk(block === 'MODEL' ? db.entities : block.entities, I, root, out, 0);
    return out;
  }

  const model = buildSpace('MODEL');
  const layouts = [];
  const lo = (db.objects?.LAYOUT || []).filter(l => !/^model$/i.test(l.layoutName)).sort((a, b) => (a.tabOrder || 0) - (b.tabOrder || 0));
  for (const l of lo) {
    const b = blocksByHandle.get(l.paperSpaceTableId);
    if (!b) continue;
    const prims = buildSpace(b);
    if (!prims.some(p => p.t !== 'V') && !prims.some(p => p.t === 'V')) continue;
    layouts.push({ name: l.layoutName, prims, plot: l.plotSettings || null });
  }
  if (!lo.length) {
    const ps = spaceOf('*Paper_Space');
    if (ps && ps.entities?.length) layouts.push({ name: 'Layout', prims: buildSpace(ps), plot: null });
  }
  const plotInfo = layers.some(l => l.plotFlag !== 0);
  return {
    model, layouts, skipped,
    layers: layers.map(l => {
      // Plot-Kennung nur verwenden, wenn sie in der Datei unterscheidet (DXF liefert teils überall 0)
      const noplot = /^defpoints$/i.test(l.name) || (plotInfo && l.plotFlag === 0);
      return { name: l.name, on: !l.off && !l.frozen && !noplot, color: layerColor(layerIdx.get(l.name)), off: l.off, frozen: l.frozen, noplot };
    }),
    insunits: db.header.INSUNITS ?? 0,
  };
}

function toDash(el) {
  // el: Linientyp-Elemente (+Strich, -Lücke, 0 Punkt) → {a:[an,aus,...], len, dots:[bool]}
  const a = [], dots = [];
  for (const v of el) {
    const on = v >= 0, L = Math.abs(v);
    const isOn = a.length % 2 === 0;
    if (on === isOn) { a.push(L); dots.push(on && L === 0); }
    else if (a.length) { a[a.length - 1] += L; }
    else { a.push(0, L); dots.push(false, false); }
  }
  if (a.length % 2) { a.push(0); dots.push(false); }
  const len = a.reduce((s, v) => s + v, 0);
  if (!(len > 0)) return null;
  return { a, dots, len };
}
function scaleDash(d, k) { return { a: d.a.map(v => v * k), dots: d.dots, len: d.len * k }; }

/* ---------- Ausdehnung ---------- */
export function extents(prims, vis) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y) => { if (isFinite(x) && isFinite(y)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } };
  for (const p of prims) {
    if (vis && !visible(p, vis)) continue;
    if (p.t === 'L') for (let i = 0; i < p.p.length; i += 2) add(p.p[i], p.p[i + 1]);
    else if (p.t === 'F' || p.t === 'H') for (const r of p.r) for (let i = 0; i < r.length; i += 2) add(r[i], r[i + 1]);
    else if (p.t === 'T') { add(p.x, p.y); add(p.x + Math.cos(p.a) * p.h * p.s.length * 0.6, p.y + Math.sin(p.a) * p.h * p.s.length * 0.6); add(p.x - Math.sin(p.a) * p.h, p.y + Math.cos(p.a) * p.h); }
    else if (p.t === 'P') add(p.x, p.y);
    else if (p.t === 'V') { add(p.clip[0], p.clip[1]); add(p.clip[2], p.clip[3]); }
  }
  return x0 <= x1 ? { x0, y0, x1, y1 } : null;
}
function visible(p, vis, frozen) {
  for (const i of p.ly) { if (!vis[i]) return false; if (frozen && frozen.has(i)) return false; }
  return true;
}

/* ---------- Zeichnen ----------
   be: Backend mit begin(), moveTo, lineTo, close, stroke(rgb,lwDev,dash,phase), fill(rgb,evenodd),
       clip(evenodd) / unclip(), text(str,x,y,angleRad,sizeDev,rgb,wf), dot(x,y,r,rgb)
   view: {M (Welt→Gerät, y nach unten), sc (Gerät pro Welteinheit), mm (Gerät pro mm Papier)}
   opt: {vis, colorMode:'color'|'gray'|'mono', darken, lwMode:'dwg'|'thin', lwFactor, minLw} */
export function render(be, prims, view, opt, model, frozen) {
  // Texte im Vordergrund: erst alle Linien/Flächen, dann die Texte (wie „Text in den Vordergrund“ in AutoCAD)
  if (opt.textFront !== false && !opt._pass) {
    render(be, prims, view, { ...opt, _pass: 1 }, model, frozen);
    render(be, prims, view, { ...opt, _pass: 2 }, model, frozen);
    return;
  }
  for (const p of prims) {
    if (opt._pass === 1 && p.t === 'T') continue;
    if (opt._pass === 2 && p.t !== 'T' && p.t !== 'V') continue;
    if (!visible(p, opt.vis, frozen)) continue;
    if (p.t === 'V') {
      if (!model) continue;
      const M = mul(view.M, p.M), sc = view.sc * scaleOf(p.M);
      const c = p.clip, r = [c[0], c[1], c[2], c[1], c[2], c[3], c[0], c[3]];
      const rr = xf(view.M, r);
      be.save(); path(be, rr, true); be.clip(false);
      render(be, model, { M, sc, mm: view.mm }, opt, null, p.frozen); // gleicher Durchgang wie außen
      be.restore();
      continue;
    }
    const col = paint(p.c, opt, p.tint, p.t === 'F');
    if (p.t === 'L') {
      const pts = xf(view.M, p.p);
      let w = opt.lwMode === 'thin' ? 0.13 : p.lw * (opt.lwFactor || 1);
      w = Math.max(w * view.mm, (opt.minLw || 0.05) * view.mm);
      if (p.wl) w = Math.max(w, p.wl * view.sc);
      path(be, pts, p.z);
      be.stroke(col, w, p.d ? dashDev(p.d, view, w) : null, 0);
    } else if (p.t === 'F') {
      for (const r of p.r) path(be, xf(view.M, r), true);
      be.fill(col, true);
    } else if (p.t === 'H') {
      be.save();
      for (const r of p.r) path(be, xf(view.M, r), true);
      be.clip(true);
      const w = Math.max((opt.lwMode === 'thin' ? 0.1 : p.lw * (opt.lwFactor || 1)) * view.mm, (opt.minLw || 0.05) * view.mm);
      // nach Strichmuster gruppieren
      const groups = new Map();
      for (const l of p.lines) { const k = l[4] ? l[4] : null; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(l); }
      for (const [d, ls] of groups) {
        if (!d) {
          for (const l of ls) { const q = xf(view.M, [l[0], l[1], l[2], l[3]]); be.moveTo(q[0], q[1]); be.lineTo(q[2], q[3]); }
          be.stroke(col, w, null, 0);
        } else {
          for (const l of ls) { const q = xf(view.M, [l[0], l[1], l[2], l[3]]); be.moveTo(q[0], q[1]); be.lineTo(q[2], q[3]); be.stroke(col, w, dashDev(d, view, w), l[5] * view.sc); }
        }
      }
      be.restore();
      for (const r of p.r) path(be, xf(view.M, r), true);
      be.stroke(col, w, null, 0);
    } else if (p.t === 'T') {
      const q = xf(view.M, [p.x, p.y]);
      const dir = xf([view.M[0], view.M[1], view.M[2], view.M[3], 0, 0], [Math.cos(p.a), Math.sin(p.a)]);
      const size = p.h * view.sc;
      if (size < 0.02 * view.mm) continue;
      be.text(p.s, q[0], q[1], Math.atan2(-dir[1], dir[0]), size, col, p.wf || 1);
    } else if (p.t === 'P') {
      const q = xf(view.M, [p.x, p.y]);
      be.dot(q[0], q[1], 0.15 * view.mm, col);
    }
  }
}
function path(be, a, closed) {
  if (a.length < 2) return;
  be.moveTo(a[0], a[1]);
  for (let i = 2; i < a.length; i += 2) be.lineTo(a[i], a[i + 1]);
  if (closed) be.close();
}
function dashDev(d, view, w) {
  const a = d.a.map((v, i) => (d.dots[i] ? Math.max(w, 0.15 * view.mm) : v * view.sc));
  const total = a.reduce((s, v) => s + v, 0);
  if (total < 0.6 * view.mm) return null; // zu fein → durchgezogen
  return a;
}
export function paint(c, opt, tint, isFill) {
  let rgb = c ? c.slice() : [0, 0, 0];
  // Weiße Flächen sind Abdeckungen (z. B. hinter Raumstempeln): immer weiß lassen
  if (isFill && !tint && rgb[0] >= 245 && rgb[1] >= 245 && rgb[2] >= 245) return [255, 255, 255];
  if (opt.colorMode === 'mono') rgb = [0, 0, 0];
  else {
    const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
    if (opt.colorMode === 'gray') { const g = Math.round(Math.min(lum, opt.darken ? 0.55 : 1) * 255); rgb = [g, g, g]; }
    else if (opt.darken && lum > 0.45) { const f = 0.45 / lum; rgb = rgb.map(v => Math.round(v * f)); }
  }
  if (tint) rgb = rgb.map(v => Math.round(255 - (255 - v) * tint));
  return rgb;
}

/* ---------- Papier ---------- */
export const PAPER = { A4: [210, 297], A3: [297, 420], A2: [420, 594], A1: [594, 841], A0: [841, 1189] };
export const UNIT_MM = { 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000, 14: 100 };

/* Seitenlayout berechnen: gibt {w,h, view} zurück. ext = Weltbereich {x0,y0,x1,y1}
   o: {paper:'A3'|'fit', orient:'auto'|'p'|'l', scaleMode:'fit'|'scale', scaleN, unitMm, margin} */
export function pageLayout(ext, o) {
  const ew = Math.max(ext.x1 - ext.x0, 1e-9), eh = Math.max(ext.y1 - ext.y0, 1e-9);
  const m = o.margin;
  let w, h, k; // k = mm Papier pro Welteinheit
  if (o.paper === 'fit') {
    k = o.scaleMode === 'scale' ? o.unitMm / o.scaleN : Math.min(1, 1000 / Math.max(ew, eh));
    w = ew * k + 2 * m; h = eh * k + 2 * m;
    if (o.scaleMode !== 'scale') { const f = Math.min(1189 / w, 1189 / h, 1); w *= f; h *= f; k *= f; }
    w = Math.min(Math.max(w, 30), 5080); h = Math.min(Math.max(h, 30), 5080);
  } else {
    let [pw, ph] = PAPER[o.paper];
    const land = o.orient === 'l' || (o.orient === 'auto' && ew > eh);
    if (land) [pw, ph] = [ph, pw];
    w = pw; h = ph;
    k = o.scaleMode === 'scale' ? o.unitMm / o.scaleN : Math.min((w - 2 * m) / ew, (h - 2 * m) / eh);
  }
  const cx = (ext.x0 + ext.x1) / 2, cy = (ext.y0 + ext.y1) / 2;
  // Welt → Papier-mm (y nach unten)
  const M = [k, 0, 0, -k, w / 2 - cx * k, h / 2 + cy * k];
  return { w, h, k, M };
}

/* ---------- Backends ---------- */
export function pdfBackend(doc) {
  let st = {};
  const set = (k, v, fn) => { const key = JSON.stringify(v); if (st[k] !== key) { st[k] = key; fn(); } };
  return {
    moveTo: (x, y) => doc.moveTo(x, y), lineTo: (x, y) => doc.lineTo(x, y), close: () => doc.close(),
    stroke(c, w, dash, ph) {
      set('dc', c, () => doc.setDrawColor(c[0], c[1], c[2]));
      set('lw', w, () => doc.setLineWidth(w));
      set('ds', [dash, ph], () => doc.setLineDashPattern(dash || [], dash ? ph || 0 : 0));
      doc.stroke();
    },
    fill(c, eo) { set('fc', c, () => doc.setFillColor(c[0], c[1], c[2])); eo ? doc.fillEvenOdd() : doc.fill(); },
    save() { doc.saveGraphicsState(); },
    restore() { doc.restoreGraphicsState(); st = {}; },
    clip(eo) { eo ? doc.clipEvenOdd() : doc.clip(); doc.discardPath(); },
    text(s, x, y, a, size, c, wf) {
      // Text- und Füllfarbe sind in PDF derselbe Zustand (rg): nach Text Füllfarbe neu setzen
      doc.setTextColor(c[0], c[1], c[2]); st.fc = undefined;
      doc.setFontSize(size / 0.718 * 72 / 25.4);
      const o = { angle: a * 180 / Math.PI, baseline: 'alphabetic' };
      if (Math.abs(wf - 1) > 0.02) o.horizontalScale = wf;
      doc.text(s, x, y, o);
    },
    dot(x, y, r, c) { set('fc', c, () => doc.setFillColor(c[0], c[1], c[2])); doc.circle(x, y, r, 'F'); },
  };
}
export function canvasBackend(ctx) {
  const css = c => `rgb(${c[0]},${c[1]},${c[2]})`;
  let open = false;
  const begin = () => { if (!open) { ctx.beginPath(); open = true; } };
  return {
    moveTo(x, y) { begin(); ctx.moveTo(x, y); }, lineTo(x, y) { ctx.lineTo(x, y); }, close() { ctx.closePath(); },
    stroke(c, w, dash, ph) { ctx.strokeStyle = css(c); ctx.lineWidth = Math.max(w, 0.6); ctx.setLineDash(dash || []); ctx.lineDashOffset = ph || 0; ctx.stroke(); open = false; },
    fill(c, eo) { ctx.fillStyle = css(c); ctx.fill(eo ? 'evenodd' : 'nonzero'); open = false; },
    save() { ctx.save(); }, restore() { ctx.restore(); },
    clip(eo) { ctx.clip(eo ? 'evenodd' : 'nonzero'); open = false; },
    text(s, x, y, a, size, c, wf) {
      const fs = size / 0.718;
      if (fs < 0.8) { ctx.fillStyle = css(c); ctx.fillRect(x, y - size, Math.max(0.5, fs * 0.5 * s.length), Math.max(0.3, size * 0.5)); return; }
      ctx.save(); ctx.translate(x, y); ctx.rotate(-a); if (wf !== 1) ctx.scale(wf, 1);
      ctx.fillStyle = css(c); ctx.font = `${fs}px Helvetica, Arial, sans-serif`; ctx.fillText(s, 0, 0); ctx.restore();
    },
    dot(x, y, r, c) { ctx.fillStyle = css(c); ctx.beginPath(); ctx.arc(x, y, Math.max(r, 0.8), 0, TAU); ctx.fill(); open = false; },
  };
}
