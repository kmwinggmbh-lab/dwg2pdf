import { buildDrawing, extents, pageLayout, render, pdfBackend, canvasBackend, paint, mul } from './core.js';

{
  const $ = id => document.getElementById(id);
  const { jsPDF } = window.jspdf;
  const meas = new jsPDF(); meas.setFont('helvetica');
  const measure = s => meas.getStringUnitWidth(s);

  const st = { d: null, name: '', space: 'model', region: null, vis: [], winMode: false, view: null, pg: null, cache: null };
  const UNIT = { 4: '1', 5: '10', 6: '1000', 1: '25.4', 2: '304.8' };

  // Download-Fähigkeit (nur im Claude-Artefakt vorhanden)
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // Offline-Fähigkeit und Installation als App (nur über http/https, nicht im Claude-Artefakt)
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !(window.claude && window.claude.use)) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  const inClaude = !!(window.claude && typeof window.claude.use === 'function');
  const dlP = inClaude ? window.claude.use('downloads').catch(() => null) : Promise.resolve(null);

  // DWG-Leser (LibreDWG als WebAssembly): erst lokale Kopie, sonst vom CDN
  let libP = null, Dwg_File_Type = null;
  const SOURCES = [new URL('./lib/', import.meta.url).href, 'https://cdn.jsdelivr.net/npm/@mlightcad/libredwg-web@0.9.10/'];
  async function loadLib() {
    let last;
    for (const base of SOURCES) {
      try {
        const m = await import(base + 'dist/libredwg-web.js');
        Dwg_File_Type = m.Dwg_File_Type;
        return await m.LibreDwg.create(base + 'wasm');
      } catch (e) { last = e; }
    }
    const e = new Error('Der DWG-Leser (WebAssembly) konnte in dieser Ansicht nicht geladen werden. Bitte die lokale Version (dwg2pdf.zip) verwenden. Technische Meldung: ' + (last && last.message ? last.message : last));
    e.loader = true; throw e;
  }
  const lib = () => (libP ||= loadLib().catch(e => { libP = null; throw e; }));
  setTimeout(() => lib().catch(() => {}), 50); // vorab laden

  /* ---------- Datei laden ---------- */
  const busy = (on, txt) => { $('busy').classList.toggle('on', on); if (txt) $('busytxt').textContent = txt; };
  const tick = () => new Promise(r => setTimeout(r, 30));

  async function openFile(f) {
    if (!f) return;
    const isDxf = /\.dxf$/i.test(f.name);
    if (!/\.(dwg|dxf)$/i.test(f.name)) { status('Bitte eine .dwg- oder .dxf-Datei wählen.'); return; }
    busy(true, 'Lade DWG-Leser …');
    try {
      const L = await lib();
      busy(true, `Lese ${f.name} …`); await tick();
      const buf = await f.arrayBuffer();
      const raw = L.dwg_read_data(buf, isDxf ? Dwg_File_Type.DXF : Dwg_File_Type.DWG);
      if (!raw) throw new Error('Datei konnte nicht gelesen werden.');
      const db = L.convert(raw);
      try { L.dwg_free(raw); } catch { /* Speicher wird beim nächsten Laden überschrieben */ }
      busy(true, 'Bereite Zeichnung auf …'); await tick();
      const d = buildDrawing(db, measure);
      st.d = d; st.name = f.name; st.region = null; st.space = 'model';
      st.vis = d.layers.map(l => l.on);
      setupUi(db);
      $('empty').hidden = true;
      $('go').disabled = false;
      status('');
      fitView(); redraw();
    } catch (err) {
      console.error(err);
      status(err && err.loader ? err.message : 'Die Datei konnte nicht gelesen werden: ' + (err && err.message ? err.message : err));
    } finally { busy(false); }
  }

  function setupUi(db) {
    const d = st.d;
    const cnt = d.model.length;
    $('fileinfo').textContent = `${st.name} · ${d.layers.length} Layer · ${d.layouts.length} Layout${d.layouts.length === 1 ? '' : 's'} · ${cnt.toLocaleString('de-DE')} Zeichenelemente`;
    const sk = [...d.skipped].sort((a, b) => b[1] - a[1]);
    $('skipped').hidden = !sk.length;
    $('skipped').textContent = sk.length ? 'Nicht ausgegeben: ' + sk.map(([t, n]) => `${t} (${n})`).join(', ') + '. 3D-Körper, Bilder, Abdeckungen und unendliche Linien werden nicht geplottet.' : '';
    const sp = $('space'); sp.textContent = '';
    const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; sp.append(o); };
    add('model', 'Modellbereich');
    d.layouts.forEach((l, i) => add(String(i), 'Layout: ' + l.name));
    if (d.layouts.length > 1) add('all', 'Alle Layouts (mehrseitiges PDF)');
    sp.value = 'model';
    $('unit').value = UNIT[d.insunits] || '1';
    layerList();
  }

  function layerList() {
    const box = $('layers'), f = $('lfilter').value.trim().toLowerCase();
    box.textContent = '';
    if (!st.d) return;
    st.d.layers.forEach((l, i) => {
      if (f && !l.name.toLowerCase().includes(f)) return;
      const lab = document.createElement('label');
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = st.vis[i];
      cb.addEventListener('change', () => { st.vis[i] = cb.checked; changed(); });
      const sw = document.createElement('span'); sw.className = 'sw';
      const c = l.color || [20, 22, 26]; sw.style.background = `rgb(${c[0]},${c[1]},${c[2]})`;
      const nm = document.createElement('span'); nm.className = 'lname'; nm.textContent = l.name;
      nm.title = l.name + (l.noplot ? ' (nicht plotten)' : l.frozen ? ' (gefroren)' : l.off ? ' (aus)' : '');
      lab.append(cb, sw, nm);
      box.append(lab);
    });
  }

  /* ---------- Einstellungen ---------- */
  const radio = n => document.querySelector(`input[name=${n}]:checked`).value;
  function opts() {
    return {
      paper: $('paper').value, orient: $('orient').value,
      scaleMode: radio('sm'), scaleN: Math.max(+$('scaleN').value || 1, 1e-6),
      unitMm: +$('unit').value || 1, margin: Math.max(0, +$('margin').value || 0),
    };
  }
  const ropts = () => ({ textFront: $('textfront').checked, vis: st.vis, colorMode: $('color').value, darken: $('darken').checked, lwMode: $('lw').value, lwFactor: 1, minLw: 0.05 });
  function current(i) {
    const d = st.d;
    if (i == null) i = st.space;
    if (i === 'model') return { prims: d.model, model: null, label: '' };
    if (i === 'all') i = '0';
    const l = d.layouts[+i];
    return { prims: l.prims, model: d.model, label: l.name };
  }
  function pageFor(set, useRegion) {
    const ext = (useRegion && radio('reg') === 'win' && st.region) || extents(set.prims, st.vis);
    if (!ext) return null;
    return pageLayout(ext, opts());
  }

  /* ---------- Vorschau ---------- */
  const cv = $('cv'), ctx = cv.getContext('2d');
  let W = 0, H = 0, dpr = 1;
  const ro = new ResizeObserver(() => { resize(); if (st.view && !st.view.user) fitView(); redraw(); });
  ro.observe($('stage'));
  function resize() {
    const r = $('stage').getBoundingClientRect(); dpr = window.devicePixelRatio || 1;
    W = r.width; H = r.height; cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  }
  function fitView() {
    if (!st.d) return;
    const pg = pageFor(current(), true); if (!pg) return;
    const top = 56, pad = 24;
    const z = Math.min((W - 2 * pad) / pg.w, (H - top - pad) / pg.h);
    st.view = { z, ox: (W - pg.w * z) / 2, oy: top + (H - top - pad - pg.h * z) / 2, user: false };
  }
  let raf = 0;
  function redraw() { cancelAnimationFrame(raf); raf = requestAnimationFrame(draw); }
  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = getComputedStyle($('stage')).backgroundColor; ctx.fillRect(0, 0, W, H);
    $('pageinfo').hidden = !st.d;
    if (!st.d || !st.view) return;
    const set = current(), pg = pageFor(set, true);
    st.pg = pg;
    if (!pg) { $('pageinfo').textContent = 'Keine sichtbaren Objekte'; return; }
    const { z, ox, oy } = st.view;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = 18; ctx.shadowOffsetY = 4;
    ctx.fillStyle = '#fff'; ctx.fillRect(ox, oy, pg.w * z, pg.h * z);
    ctx.restore();
    ctx.save();
    ctx.beginPath(); ctx.rect(ox, oy, pg.w * z, pg.h * z); ctx.clip();
    const m = opts().margin;
    if (m > 0) { ctx.strokeStyle = '#d7dbde'; ctx.setLineDash([4, 4]); ctx.lineWidth = 1; ctx.strokeRect(ox + m * z, oy + m * z, (pg.w - 2 * m) * z, (pg.h - 2 * m) * z); ctx.setLineDash([]); }
    ctx.lineCap = 'butt'; ctx.lineJoin = 'round';
    render(canvasBackend(ctx), set.prims, { M: mul([z, 0, 0, z, ox, oy], pg.M), sc: pg.k * z, mm: z }, ropts(), set.model);
    if ($('stamp').checked) {
      const s = stampText(pg, set.label), sz = 2 * z / 0.718;
      if (sz > 3) { ctx.fillStyle = '#555'; ctx.font = `${sz}px Helvetica, Arial, sans-serif`; ctx.textAlign = 'right'; ctx.fillText(s, ox + (pg.w - Math.max(m, 3)) * z, oy + (pg.h - Math.max(m / 2 - 1, 1.5)) * z); ctx.textAlign = 'left'; }
    }
    ctx.restore();
    if (st.drag && st.drag.win) {
      const { x0, y0, x1, y1 } = st.drag;
      ctx.strokeStyle = '#4fb3ad'; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0)); ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(79,179,173,.12)'; ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    }
    const o = opts(), real = o.unitMm / pg.k;
    const fmt = $('paper').value === 'fit' ? `${Math.round(pg.w)} × ${Math.round(pg.h)} mm` : `${$('paper').value} ${pg.w > pg.h ? 'quer' : 'hoch'}`;
    $('pageinfo').textContent = `${fmt} · 1 : ${niceN(real)}`;
    $('scaleinfo').textContent = o.scaleMode === 'fit' ? `Ergibt etwa 1 : ${niceN(real)} (bei Einheit ${$('unit').selectedOptions[0].textContent}).` : '';
  }
  const niceN = n => (n >= 10 ? Math.round(n) : Math.round(n * 100) / 100).toLocaleString('de-DE');
  function stampText(pg, label) {
    const o = opts(), n = niceN(o.unitMm / pg.k);
    const dt = new Date().toLocaleDateString('de-DE');
    return `${st.name}${label ? ' · ' + label : ''} · M 1:${n}${o.scaleMode === 'fit' ? ' (eingepasst)' : ''} · ${dt}`;
  }

  /* Maus/Finger: ziehen = verschieben, Rad oder zwei Finger = zoomen, im Fenstermodus Rechteck aufziehen */
  const ptrs = new Map();
  const pos = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  cv.addEventListener('pointerdown', e => {
    if (!st.d || !st.view) return;
    cv.setPointerCapture(e.pointerId);
    const [x, y] = pos(e); ptrs.set(e.pointerId, [x, y]);
    if (ptrs.size === 2 && !st.winMode) {
      const [p, q] = [...ptrs.values()];
      st.drag = { pinch: true, d: Math.hypot(p[0] - q[0], p[1] - q[1]) || 1, cx: (p[0] + q[0]) / 2, cy: (p[1] + q[1]) / 2 };
      return;
    }
    st.drag = st.winMode ? { win: true, x0: x, y0: y, x1: x, y1: y } : { x, y, ox: st.view.ox, oy: st.view.oy };
  });
  cv.addEventListener('pointermove', e => {
    if (!st.drag || !ptrs.has(e.pointerId)) return;
    const [x, y] = pos(e); ptrs.set(e.pointerId, [x, y]);
    const dr = st.drag;
    if (dr.pinch) {
      if (ptrs.size < 2) return;
      const [p, q] = [...ptrs.values()];
      const d = Math.hypot(p[0] - q[0], p[1] - q[1]) || 1, cx = (p[0] + q[0]) / 2, cy = (p[1] + q[1]) / 2;
      st.view.ox += cx - dr.cx; st.view.oy += cy - dr.cy;
      zoomAt(cx, cy, d / dr.d);
      dr.d = d; dr.cx = cx; dr.cy = cy; return;
    }
    if (dr.win) { dr.x1 = x; dr.y1 = y; }
    else { st.view.ox = dr.ox + x - dr.x; st.view.oy = dr.oy + y - dr.y; st.view.user = true; }
    redraw();
  });
  const up = e => {
    ptrs.delete(e.pointerId);
    const dr = st.drag;
    if (dr && dr.pinch) { if (!ptrs.size) st.drag = null; return; }
    st.drag = null;
    if (dr && dr.win) {
      st.winMode = false; $('stage').classList.remove('win');
      if (Math.abs(dr.x1 - dr.x0) > 6 && Math.abs(dr.y1 - dr.y0) > 6) {
        const { z, ox, oy } = st.view, M = st.pg.M;
        const w = (sx, sy) => { const mx = (sx - ox) / z, my = (sy - oy) / z; return [(mx - M[4]) / M[0], (my - M[5]) / M[3]]; };
        const a = w(dr.x0, dr.y0), b = w(dr.x1, dr.y1);
        st.region = { x0: Math.min(a[0], b[0]), y0: Math.min(a[1], b[1]), x1: Math.max(a[0], b[0]), y1: Math.max(a[1], b[1]) };
        document.querySelector('input[name=reg][value=win]').checked = true;
        $('wininfo').textContent = 'Fenster gesetzt';
        fitView();
      }
      redraw();
    }
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('wheel', e => {
    if (!st.view) return; e.preventDefault();
    const r = cv.getBoundingClientRect(); zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });
  cv.addEventListener('dblclick', () => { fitView(); redraw(); });
  function zoomAt(x, y, f) {
    const v = st.view; const nz = Math.min(Math.max(v.z * f, 0.05), 400); f = nz / v.z;
    v.ox = x - (x - v.ox) * f; v.oy = y - (y - v.oy) * f; v.z = nz; v.user = true; redraw();
  }
  $('zin').onclick = () => st.view && zoomAt(W / 2, H / 2, 1.5);
  $('zout').onclick = () => st.view && zoomAt(W / 2, H / 2, 1 / 1.5);
  $('zfit').onclick = () => { fitView(); redraw(); };

  /* ---------- Bedienelemente ---------- */
  function changed(refit = true) { if (refit) fitView(); redraw(); }
  $('file').addEventListener('change', e => openFile(e.target.files[0]));
  $('drop').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
  for (const el of [$('drop'), $('stage')]) {
    el.addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('over'); });
    el.addEventListener('dragleave', () => $('drop').classList.remove('over'));
    el.addEventListener('drop', e => { e.preventDefault(); $('drop').classList.remove('over'); openFile(e.dataTransfer.files[0]); });
  }
  $('space').addEventListener('change', () => {
    st.space = $('space').value; st.region = null; $('wininfo').textContent = '';
    document.querySelector('input[name=reg][value=all]').checked = true;
    if (st.space !== 'model') { // Layouts sind in Papiereinheiten (mm) gezeichnet
      $('unit').value = '1'; $('scaleN').value = '1';
      document.querySelector('input[name=sm][value=scale]').checked = true;
      $('paper').value = 'fit'; $('margin').value = '0';
    } else {
      $('unit').value = UNIT[st.d.insunits] || '1';
      document.querySelector('input[name=sm][value=fit]').checked = true;
      $('paper').value = 'A3'; $('margin').value = '10';
    }
    changed();
  });
  for (const id of ['paper', 'orient', 'margin', 'unit', 'scaleN']) $(id).addEventListener('input', () => {
    if (id === 'scaleN') document.querySelector('input[name=sm][value=scale]').checked = true;
    changed();
  });
  for (const id of ['color', 'lw', 'darken', 'stamp', 'textfront']) $(id).addEventListener('input', () => changed(false));
  document.querySelectorAll('input[name=sm],input[name=reg]').forEach(r => r.addEventListener('change', () => {
    if (radio('reg') === 'win' && !st.region) startWin(); else changed();
  }));
  function startWin() {
    if (!st.d) return;
    st.winMode = true; $('stage').classList.add('win');
    document.querySelector('input[name=reg][value=all]').checked = true; st.region = null;
    fitView(); redraw();
    $('wininfo').textContent = 'In der Vorschau ein Rechteck aufziehen';
  }
  $('pickwin').onclick = startWin;
  $('lfilter').addEventListener('input', layerList);
  $('lall').onclick = () => { st.vis = st.vis.map(() => true); layerList(); changed(); };
  $('lnone').onclick = () => { st.vis = st.vis.map(() => false); layerList(); changed(); };
  $('lreset').onclick = () => { if (st.d) { st.vis = st.d.layers.map(l => l.on); layerList(); changed(); } };

  /* ---------- PDF ---------- */
  function status(t) { $('status').textContent = t; }
  $('go').addEventListener('click', async () => {
    if (!st.d) return;
    $('go').disabled = true; status('Erzeuge PDF …'); await tick();
    try {
      const keys = st.space === 'all' ? st.d.layouts.map((_, i) => String(i)) : [st.space];
      let doc = null;
      for (const k of keys) {
        const set = current(k), pg = pageFor(set, keys.length === 1);
        if (!pg) continue;
        const or = pg.w > pg.h ? 'l' : 'p';
        if (!doc) doc = new jsPDF({ unit: 'mm', format: [pg.w, pg.h], orientation: or, compress: true });
        else doc.addPage([pg.w, pg.h], or);
        doc.setFont('helvetica');
        doc.setLineCap('butt'); doc.setLineJoin('round');
        render(pdfBackend(doc), set.prims, { M: pg.M, sc: pg.k, mm: 1 }, ropts(), set.model);
        if ($('stamp').checked) {
          const m = opts().margin;
          doc.setLineDashPattern([], 0); doc.setTextColor(85, 85, 85); doc.setFontSize(2 / 0.718 * 72 / 25.4);
          doc.text(stampText(pg, set.label), pg.w - Math.max(m, 3), pg.h - Math.max(m / 2 - 1, 1.5), { align: 'right' });
        }
      }
      if (!doc) { status('Keine sichtbaren Objekte – bitte Layer prüfen.'); return; }
      doc.setProperties({ title: st.name.replace(/\.(dwg|dxf)$/i, ''), creator: 'DWG zu PDF' });
      const blob = doc.output('blob');
      const lab = st.space === 'model' || st.space === 'all' ? '' : '_' + current().label.replace(/[^\w\-äöüÄÖÜß ]+/g, '');
      const fname = st.name.replace(/\.(dwg|dxf)$/i, '') + lab + '.pdf';
      await save(blob, fname);
    } catch (err) {
      console.error(err); status('Fehler beim Erzeugen: ' + (err && err.message ? err.message : err));
    } finally { $('go').disabled = false; }
  });

  async function save(blob, fname) {
    const size = (blob.size / 1048576).toLocaleString('de-DE', { maximumFractionDigits: 1 }) + ' MB';
    if (inClaude) {
      status('Warte auf Speicherfreigabe …');
      const dl = await Promise.race([dlP, new Promise(r => setTimeout(() => r(null), 15000))]);
      if (dl) {
        try { await dl.save({ filename: fname, data: blob }); status(`${fname} gespeichert (${size}).`); }
        catch (e) {
          const c = e && e.code;
          status(c === 'declined' ? 'Speichern abgebrochen.' : c === 'rate_limited' ? 'Es ist bereits ein Speicherdialog offen – bitte kurz warten und erneut versuchen.'
            : c === 'host_unavailable' ? 'Diese App kann hier keine Dateien speichern. Bitte im Browser oder am Computer öffnen.' : 'Speichern nicht möglich: ' + (e && e.message ? e.message : c));
        }
        return;
      }
    }
    // iPad/iPhone: Teilen-Menü („In Dateien sichern“, AirDrop, Mail …)
    const file = typeof File === 'function' ? new File([blob], fname, { type: 'application/pdf' }) : null;
    if (isIOS && file && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: fname }); status(`${fname} erstellt (${size}).`); return; }
      catch (e) { if (e && e.name === 'AbortError') { status('Teilen abgebrochen. Erneut auf „PDF erstellen“ tippen, um es noch einmal zu versuchen.'); return; } }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = fname;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    status(`${fname} erstellt (${size}).`);
  }

  resize(); draw();
}
