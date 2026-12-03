async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'حدث خطأ');
  return data;
}

function showMsg(el, text, isError = true) {
  el.textContent = text;
  el.className = 'msg ' + (isError ? 'error' : 'ok');
  el.style.display = 'block';
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function openPopup(html) {
  let ov = document.getElementById('popupOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'popupOverlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);display:none;align-items:center;justify-content:center;z-index:999;padding:16px';
    ov.onclick = e => { if (e.target === ov) closePopup(); };
    document.body.appendChild(ov);
  }
  ov.innerHTML = `<div style="background:#fff;border-radius:12px;max-width:560px;width:100%;max-height:80vh;overflow-y:auto;padding:20px;position:relative;direction:rtl">
    <button onclick="closePopup()" style="position:absolute;top:10px;left:10px;background:#e5e7eb;color:#333;padding:4px 12px">✕</button>
    <div>${html}</div></div>`;
  ov.style.display = 'flex';
}

function closePopup() {
  const ov = document.getElementById('popupOverlay');
  if (ov) ov.style.display = 'none';
}

const CAT_LABEL = { quiz: 'مذاكرة', final: 'اختبار نهائي' };
const CAT_ORDER = ['quiz', 'final'];
