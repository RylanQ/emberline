// Library panel: browse, search and filter the design folder, with cached thumbnails.
import { $, $$, api, esc, toast, store } from './ui.js';
import { pdfThumbnail } from './import/pdf.js';
import { importDXF } from './import/dxf.js';

const PAGE = 120;
const TYPE_GROUPS = { svg: ['svg'], pdf: ['pdf', 'ai', 'eps'], dxf: ['dxf'], img: ['png', 'jpg', 'jpeg', 'bmp', 'webp', 'gif'] };

export class Library {
  constructor(onOpen) {
    this.onOpen = onOpen;
    this.files = []; this.root = ''; this.type = 'all'; this.folder = ''; this.q = ''; this.limit = PAGE;
    this.favs = new Set();
    this.thumbQueue = []; this.thumbActive = 0;
    this.io = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) { this.io.unobserve(en.target); this.queueThumb(en.target); }
    }, { root: $('.panel.left'), rootMargin: '200px' });
    this.bind();
  }

  async init() {
    this.favs = new Set(await store.get('favourites', []));
    const lib = await api('/api/library');
    this.setData(lib);
  }

  bind() {
    $('#btnChooseFolder').onclick = async () => {
      try {
        const r = await api('/api/library/choose', { method: 'POST' });
        if (r.path) await this.setRoot(r.path);
      } catch (e) {
        if (e.message !== 'cancelled') { toast(e.message, 'err'); $('.manual-path').open = true; }
      }
    };
    $('#btnSetPath').onclick = () => this.setRoot($('#libPathInput').value);
    $('#libPathInput').onkeydown = (e) => { if (e.key === 'Enter') this.setRoot(e.target.value); };
    $('#btnRescan').onclick = async () => {
      try { const r = await api('/api/library/scan', { method: 'POST' }); this.setData(r); toast(`Found ${r.files.length} designs`); }
      catch (e) { toast(e.message, 'err'); }
    };
    $('#libSearch').oninput = (e) => { this.q = e.target.value.trim().toLowerCase(); this.limit = PAGE; this.render(); };
    $('#libTypes').onclick = (e) => {
      const b = e.target.closest('.chip'); if (!b) return;
      this.type = b.dataset.type; this.limit = PAGE;
      $$('#libTypes .chip').forEach((c) => c.classList.toggle('active', c === b));
      this.render();
    };
    $('#libFolder').onchange = (e) => { this.folder = e.target.value; this.limit = PAGE; this.render(); };
    $('#libMore').onclick = () => { this.limit += PAGE; this.render(); };
    $('#libGrid').addEventListener('click', (e) => {
      const fav = e.target.closest('.fav');
      const tile = e.target.closest('.tile');
      if (!tile) return;
      const f = this.files.find((x) => x.rel === tile.dataset.rel);
      if (!f) return;
      if (fav) { e.stopPropagation(); this.toggleFav(f.rel, fav); return; }
      this.onOpen(f);
    });
  }

  async setRoot(p) {
    if (!p.trim()) return;
    try {
      toast('Scanning folder…', '', 1500);
      const r = await api('/api/library/root', { method: 'PUT', body: { root: p } });
      this.setData(r);
      toast(`Found ${r.files.length} designs`);
    } catch (e) { toast(e.message, 'err'); }
  }

  setData({ root, files }) {
    this.root = root || ''; this.files = files || [];
    $('#libPath').textContent = this.root || 'No folder chosen yet. Choose the folder that holds your design packs.';
    $('#libPathInput').value = this.root;
    $('#btnRescan').disabled = !this.root;
    const folders = [...new Set(this.files.map((f) => f.folder))].filter(Boolean).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const sel = $('#libFolder');
    sel.innerHTML = '<option value="">All folders</option>' + folders.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('');
    if (folders.includes(this.folder)) sel.value = this.folder; else this.folder = '';
    this.render();
  }

  filtered() {
    const words = this.q.split(/\s+/).filter(Boolean);
    return this.files.filter((f) => {
      if (this.type === 'fav') { if (!this.favs.has(f.rel)) return false; }
      else if (this.type !== 'all' && !TYPE_GROUPS[this.type].includes(f.ext)) return false;
      if (this.folder && !(f.folder === this.folder || f.folder.startsWith(this.folder + '/'))) return false;
      if (words.length) { const hay = f.rel.toLowerCase(); return words.every((w) => hay.includes(w)); }
      return true;
    });
  }

  render() {
    const list = this.filtered();
    $('#libCount').textContent = this.root ? `${list.length} of ${this.files.length} designs` : '';
    const grid = $('#libGrid');
    this.thumbQueue = [];
    grid.innerHTML = list.slice(0, this.limit).map((f) => `
      <button class="tile" data-rel="${esc(f.rel)}" title="${esc(f.rel)}">
        <div class="thumb"><span class="ph">${esc(f.ext.toUpperCase())}</span></div>
        <span class="ext">${esc(f.ext)}</span>
        <span class="fav ${this.favs.has(f.rel) ? 'on' : ''}" role="button" aria-label="Favourite">★</span>
        <div class="meta"><div class="name">${esc(f.name.replace(/\.[^.]+$/, ''))}</div><div class="folder">${esc(f.folder || '—')}</div></div>
      </button>`).join('');
    $('#libMore').hidden = list.length <= this.limit;
    for (const t of grid.querySelectorAll('.tile')) this.io.observe(t);
  }

  async toggleFav(rel, el) {
    if (this.favs.has(rel)) this.favs.delete(rel); else this.favs.add(rel);
    el.classList.toggle('on', this.favs.has(rel));
    await store.set('favourites', [...this.favs]);
    if (this.type === 'fav') this.render();
  }

  fileUrl(rel) { return `/api/library/file?rel=${encodeURIComponent(rel)}`; }

  queueThumb(tile) { this.thumbQueue.push(tile); this.pumpThumbs(); }

  pumpThumbs() {
    while (this.thumbActive < 3 && this.thumbQueue.length) {
      const tile = this.thumbQueue.shift();
      if (!tile.isConnected) continue;
      this.thumbActive++;
      this.makeThumb(tile).catch(() => {}).finally(() => { this.thumbActive--; this.pumpThumbs(); });
    }
  }

  async makeThumb(tile) {
    const f = this.files.find((x) => x.rel === tile.dataset.rel);
    if (!f) return;
    const box = tile.querySelector('.thumb');
    const show = (src) => { const img = new Image(); img.alt = ''; img.src = src; img.onload = () => { box.innerHTML = ''; box.appendChild(img); }; };
    if (f.ext === 'svg') return show(this.fileUrl(f.rel)); // the browser renders SVG images safely (no scripts)
    if (f.ext === 'eps') return;
    const key = `${f.rel}|${f.mtime}|${f.size}`;
    const cached = await fetch(`/api/thumb?key=${encodeURIComponent(key)}`);
    if (cached.status === 200) return show(URL.createObjectURL(await cached.blob()));
    let canvas;
    if (f.ext === 'pdf' || f.ext === 'ai') {
      const buf = await (await fetch(this.fileUrl(f.rel))).arrayBuffer();
      canvas = await pdfThumbnail(buf, 220);
    } else if (f.ext === 'dxf') {
      const text = await (await fetch(this.fileUrl(f.rel))).text();
      canvas = drawDesignThumb(importDXF(text, { tol: 0.2 }), 220);
    } else {
      const img = new Image(); img.src = this.fileUrl(f.rel); await img.decode();
      const s = 220 / Math.max(img.naturalWidth, img.naturalHeight);
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * Math.min(1, s))); canvas.height = Math.max(1, Math.round(img.naturalHeight * Math.min(1, s)));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    }
    const dataUrl = canvas.toDataURL('image/png');
    show(dataUrl);
    api(`/api/thumb?key=${encodeURIComponent(key)}`, { method: 'PUT', body: { dataUrl } }).catch(() => {});
  }
}

export function drawDesignThumb(design, size) {
  const c = document.createElement('canvas');
  const s = (size - 10) / Math.max(design.width, design.height, 0.001);
  c.width = Math.max(1, Math.ceil(design.width * s) + 10); c.height = Math.max(1, Math.ceil(design.height * s) + 10);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(5, 5); ctx.scale(s, s);
  ctx.lineWidth = 1.2 / s;
  for (const p of design.paths) {
    ctx.beginPath();
    for (const sp of p.subpaths) { ctx.moveTo(sp.pts[0], sp.pts[1]); for (let i = 2; i < sp.pts.length; i += 2) ctx.lineTo(sp.pts[i], sp.pts[i + 1]); if (sp.closed) ctx.closePath(); }
    if (p.fill) { ctx.fillStyle = p.fill; ctx.fill('evenodd'); }
    if (p.stroke) { ctx.strokeStyle = p.stroke; ctx.stroke(); }
  }
  return c;
}
