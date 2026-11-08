// Small UI helpers: element lookup, toasts, dialogs, API calls.
export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];

export function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

export function toast(msg, kind = '', ms = 4200) {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? Math.max(ms, 7000) : ms);
}

export async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(path, init);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}

export const store = {
  async get(name, fallback) { try { const r = await api(`/api/store/${name}`); return r.value ?? fallback; } catch { return fallback; } },
  async set(name, value) { return api(`/api/store/${name}`, { method: 'PUT', body: { value } }); },
};

export function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// Simple modal. html: inner form content; returns the submit button value ('' on cancel) and form data.
export function dialog(html) {
  const dlg = $('#dlg'), form = $('#dlgForm');
  form.innerHTML = html;
  return new Promise((resolve) => {
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      resolve({ value: dlg.returnValue, data: Object.fromEntries(new FormData(form)), form });
    };
    dlg.addEventListener('close', onClose);
    dlg.returnValue = '';
    dlg.showModal();
    const first = form.querySelector('[autofocus]');
    if (first) first.focus();
  });
}

export function segmented(el, value, onChange) {
  const set = (v) => { for (const b of el.querySelectorAll('button')) b.classList.toggle('active', b.dataset.v === v); };
  set(value);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    set(b.dataset.v);
    onChange(b.dataset.v);
  });
  return set;
}

export function download(name, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
