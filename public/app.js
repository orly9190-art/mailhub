'use strict';

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const J = { 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(url, opt) {
  const r = await fetch(url, opt);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
const post = (url, body, method = 'POST') => api(url, { method, headers: J, body: JSON.stringify(body) });

function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), 4500);
}
const fmtDate = (d) => {
  if (!d) return '';
  const x = new Date(d);
  return x.toDateString() === new Date().toDateString()
    ? x.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
    : x.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
};
const statusText = { online: 'Terhubung', connecting: 'Menyambung…', offline: 'Terputus', error: 'Gagal' };

/* ================= State ================= */
let accounts = [];
let view = 'dash'; // dash | mail | contacts | calendar | settings
let selId = null;

let folders = [];
let folder = 'INBOX';
let msgs = [];
let total = 0;
let checked = new Set();
let openUid = null;
let current = null;
let showRemote = false;
let freshUids = new Set();
const opt = { unread: false, threads: false, select: false, limit: 40, q: '' };

let contacts = [];
let editingContact = null;
let events = [];
let calMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
const feed = [];

const acct = () => accounts.find((a) => a.id === selId);
const folderKind = () => (folders.find((f) => f.path === folder) || {}).kind || null;
const targets = () => (checked.size ? [...checked] : openUid ? [openUid] : []);

/* ================= Panel kiri ================= */
function renderPanel() {
  $('#navDash').classList.toggle('active', view === 'dash');
  const ul = $('#accounts');
  if (!accounts.length) {
    ul.innerHTML = '<li class="panel-empty">Belum ada akun. Klik "+ Tambah".</li>';
    return;
  }
  ul.innerHTML = accounts
    .map(
      (a) => `
    <li class="acc ${view !== 'dash' && a.id === selId ? 'active' : ''}" data-id="${esc(a.id)}">
      <span class="email">${esc(a.email)}</span>
      <a class="wm" href="${esc(a.webmailUrl)}" target="_blank" rel="noopener noreferrer">${esc(a.webmailUrl.replace(/^https?:\/\//, ''))}</a>
      ${a.status !== 'online' ? `<span class="off">${esc(statusText[a.status] || a.status)}</span>` : ''}
      ${a.unread ? `<span class="badge">${a.unread}</span>` : ''}
      <button class="del" data-del="${esc(a.id)}">Hapus</button>
    </li>`
    )
    .join('');
}

async function removeAccount(id) {
  const a = accounts.find((x) => x.id === id);
  if (!a || !confirm(`Hapus ${a.email} dari panel?`)) return;
  try {
    await api('/api/accounts/' + id, { method: 'DELETE' });
    accounts = accounts.filter((x) => x.id !== id);
    if (selId === id) showDash();
    else renderPanel();
  } catch (err) {
    toast(err.message);
  }
}

$('#accounts').addEventListener('click', (e) => {
  const del = e.target.closest('[data-del]');
  if (del) {
    e.stopPropagation();
    removeAccount(del.dataset.del);
    return;
  }
  if (e.target.closest('a.wm')) return;
  const li = e.target.closest('.acc');
  if (li) openAccount(li.dataset.id);
});
$('#navDash').addEventListener('click', showDash);

function showDash() {
  view = 'dash';
  selId = null;
  renderPanel();
  renderMain();
}

function openAccount(id, v = 'mail') {
  if (selId !== id) {
    folders = [];
    folder = 'INBOX';
    msgs = [];
    checked = new Set();
    openUid = null;
    current = null;
    freshUids = new Set();
    opt.q = '';
    opt.limit = 40;
  }
  selId = id;
  view = v;
  renderPanel();
  renderMain();
}

/* ================= Main ================= */
function renderMain() {
  if (view === 'dash') return renderDash();
  const a = acct();
  if (!a) return showDash();
  const tab = (v, label) => `<button class="tab ${view === v ? 'active' : ''}" data-a="tab" data-v="${v}">${label}</button>`;
  $('#main').innerHTML = `
    <div class="acct">
      <div class="tabs">
        <span class="who">${esc(a.email)}</span>
        <button class="tab compose" data-a="compose">Compose</button>
        ${tab('mail', 'Mail')}${tab('contacts', 'Contacts')}${tab('calendar', 'Calendar')}${tab('settings', 'Settings')}
        <a class="tab" href="${esc(a.webmailUrl)}" target="_blank" rel="noopener noreferrer">Webmail Home</a>
        <span class="live" id="live"></span>
      </div>
      <div class="body" id="body"></div>
    </div>`;
  renderLive();
  if (view === 'mail') renderMail();
  else if (view === 'contacts') renderContacts();
  else if (view === 'calendar') renderCalendar();
  else renderSettings();
}

function renderLive() {
  const el = $('#live');
  const a = acct();
  if (!el || !a) return;
  const on = a.status === 'online';
  el.className = 'live' + (on ? '' : ' off');
  el.textContent = on ? 'Realtime aktif' : statusText[a.status] || a.status;
}

/* ================= Dashboard ================= */
function renderDash() {
  const n = accounts.length;
  const on = accounts.filter((a) => a.status === 'online').length;
  const unread = accounts.reduce((s, a) => s + (a.unread || 0), 0);
  const rows = accounts
    .map(
      (a) => `
      <tr data-a="open" data-id="${esc(a.id)}">
        <td><strong>${esc(a.email)}</strong>${a.status === 'error' && a.error ? `<div class="err-note">${esc(a.error)}</div>` : ''}</td>
        <td class="hide-sm">${esc(a.host)}</td>
        <td><span class="st ${esc(a.status)}">${esc(statusText[a.status] || a.status)}</span></td>
        <td class="num ${a.unread ? 'unread-n' : ''}">${a.unread}</td>
      </tr>`
    )
    .join('');
  $('#main').innerHTML = `
    <div class="page">
      <h1>Dashboard</h1>
      <p class="sub">Semua kotak masuk dalam satu tempat. Email baru muncul otomatis.</p>
      <div class="stats">
        <div class="stat"><b>${n}</b><span>Akun</span></div>
        <div class="stat"><b>${on}</b><span>Terhubung</span></div>
        <div class="stat blue"><b>${unread}</b><span>Belum dibaca</span></div>
      </div>
      <div class="sec-wrap">
        <h2 class="sec">Akun</h2>
        ${
          n
            ? `<table class="tbl"><thead><tr><th>Email</th><th class="hide-sm">Server</th><th>Status</th><th class="num">Belum dibaca</th></tr></thead><tbody>${rows}</tbody></table>`
            : '<div class="box">Belum ada akun. Klik "+ Tambah" di panel kiri, lalu isi link webmail, email, dan password.</div>'
        }
      </div>
      <div class="sec-wrap">
        <h2 class="sec">Email masuk terbaru</h2>
        ${
          feed.length
            ? `<ul class="feed">${feed
                .slice(0, 12)
                .map((f) => `<li><strong>${esc(f.subject)}</strong><div class="meta">${esc(f.from)} · ${esc(f.email)} · ${f.t.toLocaleTimeString('id-ID')}</div></li>`)
                .join('')}</ul>`
            : '<p class="empty">Belum ada email baru sejak halaman dibuka.</p>'
        }
      </div>
    </div>`;
}

/* ================= Mail ================= */
function renderMail() {
  $('#body').innerHTML = `
    <div class="mail">
      <nav class="folders" id="folders"></nav>
      <section class="listcol">
        <div class="ltools">
          <button class="small ${opt.select ? 'on' : ''}" data-a="select">Select</button>
          <button class="small ${opt.threads ? 'on' : ''}" data-a="threads">Threads</button>
          <select class="small" id="optSel" aria-label="Options">
            <option value="">Options</option>
            <option value="unread">${opt.unread ? '✓ ' : ''}Hanya belum dibaca</option>
            <option value="markall">Tandai semua dibaca</option>
          </select>
          <button class="small" data-a="refresh">Refresh</button>
        </div>
        <div class="search"><input type="search" id="q" placeholder="Search..." value="${esc(opt.q)}"></div>
        <div class="list" id="list"></div>
      </section>
      <section class="readcol">
        <div class="rtools" id="rtools"></div>
        <div class="reader" id="reader"></div>
      </section>
    </div>`;
  renderFolders();
  renderList();
  renderReader();
  renderTools();

  $('#list').addEventListener('click', onListClick);
  $('#optSel').addEventListener('change', (e) => {
    const v = e.target.value;
    e.target.value = '';
    if (v === 'unread') {
      opt.unread = !opt.unread;
      renderMail();
      loadMsgs();
    } else if (v === 'markall') {
      const ids = msgs.filter((m) => !m.seen).map((m) => m.uid);
      if (!ids.length) return toast('Semua pesan di daftar ini sudah dibaca.');
      checked = new Set(ids);
      doAction('read');
      checked = new Set();
    }
  });
  let t;
  $('#q').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(() => {
      opt.q = e.target.value.trim();
      opt.limit = 40;
      loadMsgs();
    }, 400);
  });
  loadFolders();
  loadMsgs();
}

async function loadFolders() {
  const id = selId;
  if (!id) return;
  try {
    const f = await api(`/api/accounts/${id}/folders`);
    if (id !== selId) return;
    folders = f;
    if (view === 'mail') {
      renderFolders();
      renderTools();
    }
  } catch (_) {}
}

function renderFolders() {
  const el = $('#folders');
  if (!el) return;
  const list = folders.length ? folders : [{ path: 'INBOX', name: 'Inbox', unseen: 0 }];
  el.innerHTML = list
    .map((f) => `<button class="fold ${f.path === folder ? 'active' : ''}" data-a="folder" data-path="${esc(f.path)}"><span>${esc(f.name)}</span>${f.unseen ? `<span class="n">${f.unseen}</span>` : ''}</button>`)
    .join('');
}

async function loadMsgs(markFresh = false) {
  const id = selId;
  const f = folder;
  const before = new Set(msgs.map((m) => m.uid));
  const qs = new URLSearchParams({ folder: f, limit: opt.limit });
  if (opt.q) qs.set('q', opt.q);
  if (opt.unread) qs.set('unread', '1');
  if (!msgs.length && $('#list')) $('#list').innerHTML = '<p class="empty pad8">Memuat pesan…</p>';
  try {
    const d = await api(`/api/accounts/${id}/messages?${qs}`);
    if (id !== selId || f !== folder || view !== 'mail') return;
    msgs = d.items;
    total = d.total;
    freshUids = markFresh && before.size ? new Set(msgs.filter((m) => !before.has(m.uid)).map((m) => m.uid)) : new Set();
    renderList();
  } catch (err) {
    if (id === selId && f === folder && $('#list')) $('#list').innerHTML = `<p class="empty pad8">${esc(err.message)}</p>`;
  }
}

const normSubject = (s) => s.replace(/^(\s*(re|fwd?|fw|balas|tr)\s*:\s*)+/i, '').trim().toLowerCase();

function renderList() {
  const el = $('#list');
  if (!el) return;
  let items = msgs.map((m) => ({ ...m, count: 1 }));
  if (opt.threads) {
    const seen = new Map();
    items = items.filter((m) => {
      const k = normSubject(m.subject);
      const g = seen.get(k);
      if (g) {
        g.count++;
        if (!m.seen) g.seen = false;
        return false;
      }
      seen.set(k, m);
      return true;
    });
  }
  if (!items.length) {
    el.innerHTML = `<p class="empty pad8">${opt.q || opt.unread ? 'Tidak ada pesan yang cocok.' : 'Folder ini kosong.'}</p>`;
    return;
  }
  const kind = folderKind();
  const showTo = kind === 'sent' || kind === 'drafts';
  el.innerHTML =
    (opt.select
      ? `<div class="selall"><input type="checkbox" id="selAll" ${checked.size && checked.size === msgs.length ? 'checked' : ''}> Pilih semua${checked.size ? ` (${checked.size} dipilih)` : ''}</div>`
      : '') +
    items
      .map(
        (m) => `
    <div class="msg ${m.seen ? '' : 'unread'} ${m.uid === openUid ? 'active' : ''} ${freshUids.has(m.uid) ? 'fresh' : ''}" data-uid="${m.uid}">
      ${opt.select ? `<input type="checkbox" class="chk" ${checked.has(m.uid) ? 'checked' : ''}>` : ''}
      <div class="txt">
        <div class="top"><span class="from">${m.flagged ? '<span class="star">★</span>' : ''}${esc((showTo ? m.to : m.from) || '(tanpa nama)')}${m.count > 1 ? ` (${m.count})` : ''}</span><span class="when">${esc(fmtDate(m.date))}</span></div>
        <div class="subj">${esc(m.subject)}${m.att ? '<span class="tag">Lampiran</span>' : ''}</div>
      </div>
    </div>`
      )
      .join('') +
    (total > msgs.length ? '<button class="small more" id="moreBtn">Muat lebih banyak</button>' : '');
}

function onListClick(e) {
  if (e.target.id === 'selAll') {
    if (e.target.checked) msgs.forEach((m) => checked.add(m.uid));
    else checked.clear();
    renderList();
    renderTools();
    return;
  }
  if (e.target.id === 'moreBtn') {
    opt.limit += 40;
    loadMsgs();
    return;
  }
  const row = e.target.closest('.msg');
  if (!row) return;
  const uid = Number(row.dataset.uid);
  if (e.target.classList.contains('chk')) {
    if (e.target.checked) checked.add(uid);
    else checked.delete(uid);
    renderList();
    renderTools();
    return;
  }
  openMessage(uid);
}

async function openMessage(uid) {
  openUid = uid;
  current = null;
  showRemote = false;
  const m = msgs.find((x) => x.uid === uid);
  if (m) m.seen = true;
  renderList();
  renderTools();
  $('#reader').innerHTML = '<p class="placeholder">Memuat…</p>';
  try {
    const d = await api(`/api/accounts/${selId}/messages/${uid}?folder=${encodeURIComponent(folder)}`);
    if (openUid !== uid) return;
    current = d;
    if (m) m.flagged = d.flagged;
    renderReader();
    renderTools();
    loadFolders();
  } catch (err) {
    if (openUid === uid) $('#reader').innerHTML = `<p class="placeholder">${esc(err.message)}</p>`;
  }
}

const plainText = (m) => {
  if (m.text) return m.text;
  if (m.html) return new DOMParser().parseFromString(m.html, 'text/html').body.textContent || '';
  return '';
};

function renderReader() {
  const el = $('#reader');
  if (!el) return;
  const m = current;
  if (!m) {
    if (!openUid) el.innerHTML = '<p class="placeholder">Pilih email di daftar untuk membacanya.</p>';
    return;
  }
  const hasHtml = !!m.html;
  const isDraft = folderKind() === 'drafts';
  el.innerHTML = `
    <div class="rhead">
      <h2>${esc(m.subject)}</h2>
      <div>Dari: ${esc(m.from)}</div>
      <div>Kepada: ${esc(m.to)}</div>
      ${m.ccList.length ? `<div>Cc: ${esc(m.ccList.map((x) => x.address).join(', '))}</div>` : ''}
      <div>${m.date ? esc(new Date(m.date).toLocaleString('id-ID')) : ''}</div>
      <div class="tools">
        ${isDraft ? '<button class="small" data-a="editdraft">Edit draf</button>' : ''}
        ${hasHtml ? `<button class="small" data-a="imgs">${showRemote ? 'Sembunyikan gambar eksternal' : 'Tampilkan gambar eksternal'}</button>` : ''}
      </div>
    </div>
    <div class="rbody" id="rbody"></div>
    ${
      m.attachments.length
        ? `<div class="atts"><span>Lampiran:</span>${m.attachments
            .map((a) => `<a class="small" href="/api/accounts/${esc(selId)}/messages/${m.uid}/attachments/${a.idx}?folder=${encodeURIComponent(folder)}" download>${esc(a.filename)}</a>`)
            .join('')}</div>`
        : ''
    }`;
  const body = $('#rbody');
  if (hasHtml) {
    const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src data: ${showRemote ? 'https: http:' : ''}`;
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    f.srcdoc = `<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><style>body{font-family:system-ui,sans-serif;margin:16px;color:#222;word-wrap:break-word}img{max-width:100%;height:auto}</style>${m.html}`;
    body.appendChild(f);
  } else {
    const pre = document.createElement('pre');
    pre.textContent = m.text || '(isi kosong)';
    body.appendChild(pre);
  }
}

function renderTools() {
  const el = $('#rtools');
  if (!el) return;
  const cur = current ? '' : 'disabled';
  const tg = targets().length ? '' : 'disabled';
  const dests = folders.filter((f) => f.path !== folder).map((f) => `<option value="move:${esc(f.path)}">Pindahkan ke ${esc(f.name)}</option>`).join('');
  el.innerHTML = `
    <button class="small" data-a="act" data-act="reply" ${cur}>Reply</button>
    <button class="small" data-a="act" data-act="replyall" ${cur}>Reply all</button>
    <button class="small" data-a="act" data-act="forward" ${cur}>Forward</button>
    <button class="small" data-a="act" data-act="delete" ${tg}>Delete</button>
    <button class="small" data-a="act" data-act="archive" ${tg}>Archive</button>
    <button class="small" data-a="act" data-act="junk" ${tg}>Junk</button>
    <select class="small" id="markSel" ${tg} aria-label="Mark">
      <option value="">Mark</option>
      <option value="read">Sebagai dibaca</option>
      <option value="unread">Sebagai belum dibaca</option>
      <option value="flag">Beri bintang</option>
      <option value="unflag">Hapus bintang</option>
    </select>
    <select class="small" id="moreSel" ${tg} aria-label="More">
      <option value="">More</option>
      ${current ? '<option value="savecontact">Simpan pengirim ke kontak</option>' : ''}
      ${dests}
    </select>`;
  $('#markSel').onchange = (e) => {
    const v = e.target.value;
    e.target.value = '';
    if (v) doAction(v);
  };
  $('#moreSel').onchange = (e) => {
    const v = e.target.value;
    e.target.value = '';
    if (v === 'savecontact') saveSender();
    else if (v.startsWith('move:')) doAction('move', v.slice(5));
  };
}

async function doAction(action, target) {
  const uids = targets();
  if (!uids.length) return;
  try {
    await post(`/api/accounts/${selId}/action`, { folder, uids, action, target });
    if (['delete', 'archive', 'junk', 'move'].includes(action)) {
      msgs = msgs.filter((m) => !uids.includes(m.uid));
      if (uids.includes(openUid)) {
        openUid = null;
        current = null;
      }
      checked = new Set();
      toast({ delete: 'Pesan dihapus', archive: 'Pesan diarsipkan', junk: 'Dipindahkan ke Junk', move: 'Pesan dipindahkan' }[action]);
    } else {
      for (const m of msgs) {
        if (!uids.includes(m.uid)) continue;
        if (action === 'read') m.seen = true;
        if (action === 'unread') m.seen = false;
        if (action === 'flag') m.flagged = true;
        if (action === 'unflag') m.flagged = false;
      }
    }
    renderList();
    renderReader();
    renderTools();
    loadFolders();
  } catch (err) {
    toast(err.message);
  }
}

async function saveSender() {
  if (!current) return;
  const f = current.fromList[0];
  if (!f || !f.address) return toast('Alamat pengirim tidak ditemukan.');
  try {
    await post('/api/contacts', { name: f.name, email: f.address });
    contacts = await api('/api/contacts');
    fillDatalist();
    toast(`${f.address} disimpan ke Contacts`);
  } catch (err) {
    toast(err.message);
  }
}

/* ================= Compose ================= */
let comp = { draftUid: null, inReplyTo: '', references: [], attachments: [] };
const composeDlg = $('#composeDlg');

function fillDatalist() {
  $('#contactList').innerHTML = contacts
    .filter((c) => c.email)
    .map((c) => `<option value="${esc(c.email)}">${esc(c.name)}</option>`)
    .join('');
}

function sigText() {
  const a = acct();
  return a && a.signature ? `-- \n${a.signature}` : '';
}

function openCompose(o = {}) {
  const a = acct();
  if (!a) return;
  comp = { draftUid: o.draftUid || null, inReplyTo: o.inReplyTo || '', references: o.references || [], attachments: [] };
  $('#cFrom').textContent = 'Dari: ' + (a.name ? `${a.name} <${a.email}>` : a.email);
  $('#cTo').value = o.to || '';
  $('#cCc').value = o.cc || '';
  $('#cBcc').value = '';
  $('#cSubject').value = o.subject || '';
  $('#cBody').value = o.body != null ? o.body : sigText() ? `\n\n${sigText()}` : '';
  $('#ccRows').hidden = !o.cc;
  $('#cError').textContent = '';
  renderAtt();
  composeDlg.showModal();
  const body = $('#cBody');
  if (o.to) {
    body.setSelectionRange(0, 0);
    body.focus();
  } else {
    $('#cTo').focus();
  }
}

function renderAtt() {
  $('#cAtt').innerHTML = comp.attachments
    .map((a, i) => `<li>${esc(a.filename)} (${Math.max(1, Math.round(a.size / 1024))} KB) <button type="button" data-rm="${i}">hapus</button></li>`)
    .join('');
}

const readB64 = (f) =>
  new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] || '');
    r.onerror = () => rej(new Error('Gagal membaca file.'));
    r.readAsDataURL(f);
  });

$('#cFiles').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  for (const f of files) {
    const used = comp.attachments.reduce((s, a) => s + a.size, 0);
    if (used + f.size > 20 * 1024 * 1024) {
      $('#cError').textContent = 'Total lampiran maksimal 20 MB.';
      break;
    }
    comp.attachments.push({ filename: f.name, contentType: f.type, size: f.size, content: await readB64(f) });
  }
  renderAtt();
});
$('#cAtt').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rm]');
  if (!b) return;
  comp.attachments.splice(Number(b.dataset.rm), 1);
  renderAtt();
});
$('#ccToggle').onclick = () => ($('#ccRows').hidden = !$('#ccRows').hidden);
$('#cClose').onclick = () => composeDlg.close();

async function submitCompose(kind) {
  const btns = [$('#cSend'), $('#cDraft')];
  $('#cError').textContent = '';
  btns.forEach((b) => (b.disabled = true));
  const label = $('#cSend').textContent;
  if (kind === 'send') $('#cSend').textContent = 'Mengirim…';
  try {
    await post(`/api/accounts/${selId}/${kind}`, {
      to: $('#cTo').value,
      cc: $('#cCc').value,
      bcc: $('#cBcc').value,
      subject: $('#cSubject').value,
      text: $('#cBody').value,
      inReplyTo: comp.inReplyTo,
      references: comp.references,
      attachments: comp.attachments.map(({ filename, content, contentType }) => ({ filename, content, contentType })),
      draftUid: comp.draftUid,
    });
    composeDlg.close();
    toast(kind === 'send' ? 'Email terkirim' : 'Draf disimpan');
    if (view === 'mail') {
      loadFolders();
      if (['sent', 'drafts'].includes(folderKind())) {
        openUid = null;
        current = null;
        loadMsgs();
        renderReader();
        renderTools();
      }
    }
  } catch (err) {
    $('#cError').textContent = err.message;
  } finally {
    btns.forEach((b) => (b.disabled = false));
    $('#cSend').textContent = label;
  }
}
$('#composeForm').addEventListener('submit', (e) => {
  e.preventDefault();
  submitCompose('send');
});
$('#cDraft').onclick = () => submitCompose('draft');

function quoteOf(m) {
  const who = m.from || 'pengirim';
  const when = m.date ? new Date(m.date).toLocaleString('id-ID') : '';
  return `Pada ${when}, ${who} menulis:\n` + plainText(m).split('\n').map((l) => '> ' + l).join('\n');
}
function startReply(all) {
  const m = current;
  const a = acct();
  if (!m || !a) return;
  const me = a.email.toLowerCase();
  const first = ((m.replyTo[0] || m.fromList[0] || {}).address || '').trim();
  let cc = [];
  if (all) {
    cc = [...new Set([...m.toList, ...m.ccList].map((x) => x.address).filter((x) => x && x.toLowerCase() !== me && x !== first))];
  }
  const sig = sigText();
  openCompose({
    to: first,
    cc: cc.join(', '),
    subject: /^re:/i.test(m.subject) ? m.subject : 'Re: ' + m.subject,
    body: `\n${sig ? '\n' + sig : ''}\n\n${quoteOf(m)}`,
    inReplyTo: m.messageId,
    references: [...m.references, m.messageId].filter(Boolean),
  });
}
function startForward() {
  const m = current;
  if (!m) return;
  const sig = sigText();
  openCompose({
    subject: /^fwd?:/i.test(m.subject) ? m.subject : 'Fwd: ' + m.subject,
    body: `\n${sig ? '\n' + sig : ''}\n\n---------- Pesan diteruskan ----------\nDari: ${m.from}\nTanggal: ${m.date ? new Date(m.date).toLocaleString('id-ID') : ''}\nSubjek: ${m.subject}\nKepada: ${m.to}\n\n${plainText(m)}`,
  });
  if (m.attachments.length) toast('Lampiran dari pesan asli tidak ikut diteruskan.');
}
function editDraft() {
  const m = current;
  if (!m) return;
  openCompose({
    to: m.toList.map((x) => x.address).join(', '),
    cc: m.ccList.map((x) => x.address).join(', '),
    subject: m.subject === '(tanpa subjek)' ? '' : m.subject,
    body: plainText(m),
    draftUid: m.uid,
  });
}

/* ================= Contacts ================= */
async function renderContacts() {
  $('#body').innerHTML = `
    <div class="pad">
      <h1>Contacts</h1>
      <div class="row">
        <input type="search" id="kSearch" placeholder="Cari kontak...">
        <button class="primary" data-a="kadd">Tambah kontak</button>
      </div>
      <div id="kList"></div>
    </div>`;
  $('#kSearch').addEventListener('input', drawContacts);
  try {
    contacts = await api('/api/contacts');
    fillDatalist();
  } catch (_) {}
  drawContacts();
}

function drawContacts() {
  const el = $('#kList');
  if (!el) return;
  const q = ($('#kSearch').value || '').toLowerCase();
  const list = contacts
    .filter((c) => !q || `${c.name} ${c.email} ${c.phone}`.toLowerCase().includes(q))
    .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
  if (!list.length) {
    el.innerHTML = '<div class="box">Belum ada kontak. Tambahkan manual, atau simpan pengirim dari menu More saat membaca email.</div>';
    return;
  }
  el.innerHTML = `<table class="tbl"><thead><tr><th>Nama</th><th>Email</th><th class="hide-sm">Telepon</th><th></th></tr></thead><tbody>${list
    .map(
      (c) => `<tr class="plain"><td><strong>${esc(c.name || '-')}</strong></td><td>${esc(c.email)}</td><td class="hide-sm">${esc(c.phone)}</td>
      <td class="acts"><button class="small" data-a="kmail" data-id="${esc(c.id)}">Tulis</button><button class="small" data-a="kedit" data-id="${esc(c.id)}">Edit</button><button class="small" data-a="kdel" data-id="${esc(c.id)}">Hapus</button></td></tr>`
    )
    .join('')}</tbody></table>`;
}

const contactDlg = $('#contactDlg');
function openContactDlg(id) {
  editingContact = id || null;
  const c = contacts.find((x) => x.id === id) || {};
  $('#contactTitle').textContent = id ? 'Edit kontak' : 'Tambah kontak';
  $('#kName').value = c.name || '';
  $('#kEmail').value = c.email || '';
  $('#kPhone').value = c.phone || '';
  $('#kNote').value = c.note || '';
  $('#kError').textContent = '';
  contactDlg.showModal();
}
$('#kCancel').onclick = () => contactDlg.close();
$('#contactForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { name: $('#kName').value, email: $('#kEmail').value, phone: $('#kPhone').value, note: $('#kNote').value };
  try {
    if (editingContact) await post('/api/contacts/' + editingContact, body, 'PUT');
    else await post('/api/contacts', body);
    contacts = await api('/api/contacts');
    fillDatalist();
    contactDlg.close();
    drawContacts();
  } catch (err) {
    $('#kError').textContent = err.message;
  }
});

/* ================= Calendar ================= */
async function renderCalendar() {
  try {
    events = await api('/api/calendar');
  } catch (_) {}
  drawCalendar();
}
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function drawCalendar() {
  const y = calMonth.getFullYear();
  const mo = calMonth.getMonth();
  const startDow = (new Date(y, mo, 1).getDay() + 6) % 7; // minggu dimulai Senin
  const days = new Date(y, mo + 1, 0).getDate();
  const cells = Math.ceil((startDow + days) / 7) * 7;
  const today = isoDay(new Date());
  let grid = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].map((d) => `<div class="dow">${d}</div>`).join('');
  for (let i = 0; i < cells; i++) {
    const d = new Date(y, mo, 1 - startDow + i);
    const iso = isoDay(d);
    const evs = events.filter((e) => e.date === iso).sort((a, b) => (a.time || '').localeCompare(b.time || ''));
    grid += `<div class="day ${d.getMonth() !== mo ? 'dim' : ''} ${iso === today ? 'today' : ''}" data-a="cday" data-date="${iso}">
      <span class="dn">${d.getDate()}</span>
      ${evs.slice(0, 3).map((e) => `<span class="ev">${esc(e.time ? e.time + ' ' : '')}${esc(e.title)}</span>`).join('')}
      ${evs.length > 3 ? `<span class="ev">+${evs.length - 3} lagi</span>` : ''}
    </div>`;
  }
  const monthEvents = events
    .filter((e) => e.date.startsWith(`${y}-${String(mo + 1).padStart(2, '0')}`))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  $('#body').innerHTML = `
    <div class="pad">
      <h1>Calendar</h1>
      <div class="cal-head">
        <button class="small" data-a="cprev">Sebelumnya</button>
        <h2>${esc(calMonth.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }))}</h2>
        <button class="small" data-a="cnext">Berikutnya</button>
        <button class="small" data-a="ctoday">Hari ini</button>
        <span style="flex:1"></span>
        <button class="primary" data-a="cday" data-date="${today}">Tambah acara</button>
      </div>
      <div class="cal">${grid}</div>
      <h2 class="sec" style="margin-top:22px">Acara bulan ini</h2>
      ${
        monthEvents.length
          ? `<table class="tbl"><tbody>${monthEvents
              .map(
                (e) => `<tr class="plain"><td style="width:150px">${esc(new Date(e.date + 'T00:00').toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }))}${e.time ? ' · ' + esc(e.time) : ''}</td><td><strong>${esc(e.title)}</strong>${e.note ? `<div class="err-note">${esc(e.note)}</div>` : ''}</td><td class="acts"><button class="small" data-a="evdel" data-id="${esc(e.id)}">Hapus</button></td></tr>`
              )
              .join('')}</tbody></table>`
          : '<p class="empty">Belum ada acara di bulan ini. Klik tanggal untuk menambah.</p>'
      }
    </div>`;
}

const eventDlg = $('#eventDlg');
function openEventDlg(date) {
  $('#eTitle').value = '';
  $('#eDate').value = date;
  $('#eTime').value = '';
  $('#eNote').value = '';
  $('#eError').textContent = '';
  eventDlg.showModal();
  $('#eTitle').focus();
}
$('#eCancel').onclick = () => eventDlg.close();
$('#eventForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await post('/api/calendar', { title: $('#eTitle').value, date: $('#eDate').value, time: $('#eTime').value, note: $('#eNote').value });
    events = await api('/api/calendar');
    eventDlg.close();
    if (view === 'calendar') drawCalendar();
  } catch (err) {
    $('#eError').textContent = err.message;
  }
});

/* ================= Settings ================= */
function renderSettings() {
  const a = acct();
  $('#body').innerHTML = `
    <div class="pad">
      <h1>Settings</h1>
      <p class="kv">IMAP: <b>${esc(a.host)}:${a.port}</b> · SMTP: <b>${esc(a.smtpHost)}:${a.smtpPort}</b></p>
      <div class="form-grid">
        <label>Nama pengirim<input id="sName" value="${esc(a.name)}" placeholder="Nama yang tampil di email keluar"></label>
        <label>Tanda tangan<textarea id="sSig" rows="4">${esc(a.signature)}</textarea></label>
        <label>Link webmail<input id="sUrl" value="${esc(a.webmailUrl)}"></label>
        <label>SMTP host<input id="sSmtpHost" value="${esc(a.smtpHost)}"></label>
        <label>SMTP port<input id="sSmtpPort" type="number" value="${a.smtpPort}"></label>
        <label>Password baru (kosongkan bila tidak diganti)<input id="sPass" type="password" autocomplete="new-password"></label>
        <p class="form-error" id="sMsg" role="alert"></p>
        <div><button class="primary" data-a="ssave">Simpan pengaturan</button></div>
      </div>
      <div class="danger"><button data-a="sdel">Hapus akun dari panel</button></div>
    </div>`;
}

async function saveSettings() {
  const btn = $('[data-a="ssave"]');
  $('#sMsg').textContent = '';
  btn.disabled = true;
  try {
    const upd = await post(`/api/accounts/${selId}`, {
      name: $('#sName').value,
      signature: $('#sSig').value,
      webmailUrl: $('#sUrl').value,
      smtpHost: $('#sSmtpHost').value,
      smtpPort: $('#sSmtpPort').value,
      password: $('#sPass').value,
    }, 'PATCH');
    const i = accounts.findIndex((x) => x.id === selId);
    accounts[i] = { ...accounts[i], ...upd };
    $('#sPass').value = '';
    renderPanel();
    toast('Pengaturan disimpan');
  } catch (err) {
    $('#sMsg').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

/* ================= Klik terpusat ================= */
$('#main').addEventListener('click', (e) => {
  const el = e.target.closest('[data-a]');
  if (!el) return;
  const a = el.dataset.a;
  switch (a) {
    case 'open': return openAccount(el.dataset.id);
    case 'tab': view = el.dataset.v; return renderMain();
    case 'compose': return openCompose();
    case 'select':
      opt.select = !opt.select;
      if (!opt.select) checked = new Set();
      el.classList.toggle('on', opt.select);
      renderList();
      return renderTools();
    case 'threads':
      opt.threads = !opt.threads;
      el.classList.toggle('on', opt.threads);
      return renderList();
    case 'refresh': loadFolders(); return loadMsgs();
    case 'folder':
      folder = el.dataset.path;
      openUid = null;
      current = null;
      checked = new Set();
      msgs = [];
      total = 0;
      opt.q = '';
      opt.limit = 40;
      if ($('#q')) $('#q').value = '';
      renderFolders();
      renderList();
      renderReader();
      renderTools();
      return loadMsgs();
    case 'act': {
      const act = el.dataset.act;
      if (act === 'reply') return startReply(false);
      if (act === 'replyall') return startReply(true);
      if (act === 'forward') return startForward();
      return doAction(act);
    }
    case 'editdraft': return editDraft();
    case 'imgs': showRemote = !showRemote; return renderReader();
    case 'kadd': return openContactDlg();
    case 'kedit': return openContactDlg(el.dataset.id);
    case 'kmail': {
      const c = contacts.find((x) => x.id === el.dataset.id);
      return c && openCompose({ to: c.email });
    }
    case 'kdel':
      if (!confirm('Hapus kontak ini?')) return;
      return api('/api/contacts/' + el.dataset.id, { method: 'DELETE' }).then(() => {
        contacts = contacts.filter((x) => x.id !== el.dataset.id);
        fillDatalist();
        drawContacts();
      });
    case 'cprev': calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() - 1, 1); return drawCalendar();
    case 'cnext': calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 1); return drawCalendar();
    case 'ctoday': calMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1); return drawCalendar();
    case 'cday': return openEventDlg(el.dataset.date);
    case 'evdel':
      return api('/api/calendar/' + el.dataset.id, { method: 'DELETE' }).then(() => {
        events = events.filter((x) => x.id !== el.dataset.id);
        drawCalendar();
      });
    case 'ssave': return saveSettings();
    case 'sdel': return removeAccount(selId);
  }
});

/* ================= Tambah akun ================= */
const dlg = $('#dlg');
$('#addBtn').onclick = () => {
  $('#addForm').reset();
  $('#formError').textContent = '';
  dlg.showModal();
};
$('#cancelBtn').onclick = () => dlg.close();
$('#addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#saveBtn');
  $('#formError').textContent = '';
  btn.disabled = true;
  btn.textContent = 'Menghubungkan…';
  try {
    const acc = await post('/api/accounts', Object.fromEntries(new FormData(e.target)));
    accounts.push(acc);
    dlg.close();
    toast(`${acc.email} berhasil ditambahkan`);
    openAccount(acc.id);
  } catch (err) {
    $('#formError').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Hubungkan akun';
  }
});

/* ================= Realtime (SSE) ================= */
function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    const d = JSON.parse(e.data);
    const a = accounts.find((x) => x.id === d.accountId);
    if (!a) return;
    if (typeof d.unread === 'number') a.unread = d.unread;
    if (d.status) a.status = d.status;
    if (d.type === 'new') {
      feed.unshift({ t: new Date(), email: a.email, from: d.from || '', subject: d.subject || '(email baru)' });
      toast(`Email baru di ${a.email}${d.subject ? ': ' + d.subject : ''}`);
    }
    renderPanel();
    if (view === 'dash') return renderDash();
    if (selId !== a.id) return;
    renderLive();
    if (view !== 'mail') return;
    if (d.type === 'new' || (d.type === 'status' && d.status === 'online')) {
      loadFolders();
      if (folder === 'INBOX' && !opt.q) loadMsgs(true);
    } else if (d.type === 'sync') {
      loadFolders();
    }
  };
}

/* ================= Mulai ================= */
(async function init() {
  try {
    accounts = await api('/api/accounts');
  } catch (err) {
    toast(err.message);
  }
  try {
    contacts = await api('/api/contacts');
    fillDatalist();
  } catch (_) {}
  renderPanel();
  renderDash();
  connectEvents();
})();

// Cegah Enter di kolom input Compose mengirim email secara tidak sengaja
$('#composeForm').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault();
});
