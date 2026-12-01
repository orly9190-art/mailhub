'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- Enkripsi password (AES-256-GCM) ---------- */
function loadKey() {
  if (process.env.SECRET_KEY) return crypto.createHash('sha256').update(process.env.SECRET_KEY).digest();
  const f = path.join(DATA_DIR, 'secret.key');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
}
const KEY = loadKey();
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
function decrypt(payload) {
  const [iv, tag, enc] = payload.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

/* ---------- Penyimpanan JSON ---------- */
const load = (f, def) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
  } catch (_) {
    return def;
  }
};
const save = (f, v) => fs.writeFileSync(path.join(DATA_DIR, f), JSON.stringify(v, null, 2), { mode: 0o600 });

let accounts = load('accounts.json', []).filter((a) => a.pass); // buang akun OAuth dari versi lama
let contacts = load('contacts.json', []);
let calendar = load('calendar.json', []);
const saveAccounts = () => save('accounts.json', accounts);

/* ---------- SSE ---------- */
const sseClients = new Set();
function broadcast(payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) res.write(line);
}
setInterval(() => {
  for (const res of sseClients) res.write(': ping\n\n');
}, 25000);

/* ---------- Deteksi host dari link webmail ---------- */
function normUrl(u) {
  if (!u) return '';
  return /^https?:\/\//i.test(u) ? u : 'https://' + u;
}
function candidates(webmailUrl, email) {
  const list = [];
  try {
    const h = new URL(normUrl(webmailUrl)).hostname;
    const base = h.replace(/^(webmail|mail|imap|cpanel|roundcube|owa|www)\./i, '');
    list.push(h, 'mail.' + base, 'imap.' + base, base);
  } catch (_) {}
  const d = email.split('@')[1];
  if (d) list.push('mail.' + d, 'imap.' + d, d);
  return [...new Set(list)];
}

/* ---------- IMAP ---------- */
function makeClient(host, port, user, pass) {
  const c = new ImapFlow({
    host,
    port,
    secure: port === 993,
    auth: { user, pass },
    logger: false,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    tls: { rejectUnauthorized: !!process.env.STRICT_TLS },
  });
  c.on('error', () => {});
  return c;
}
async function testLogin(host, port, user, pass) {
  const c = makeClient(host, port, user, pass);
  try {
    await c.connect();
    await c.logout();
  } catch (e) {
    try { c.close(); } catch (_) {}
    throw e;
  }
}

const conns = new Map(); // id -> { client, status, unread, error, timer, removed }
const fmtAddr = (a) => (a ? a.name || a.address || '' : '');
const loginUser = (acc) => acc.user || acc.email;

async function refreshUnread(id) {
  const s = conns.get(id);
  if (!s || !s.client) return;
  const lock = await s.client.getMailboxLock('INBOX');
  try {
    const r = await s.client.search({ seen: false });
    s.unread = Array.isArray(r) ? r.length : 0;
  } finally {
    lock.release();
  }
}
const syncUnread = (id) =>
  refreshUnread(id)
    .then(() => broadcast({ type: 'sync', accountId: id, unread: (conns.get(id) || {}).unread || 0 }))
    .catch(() => {});

async function announceNew(id) {
  const s = conns.get(id);
  if (!s || !s.client) return;
  let info = {};
  try {
    const lock = await s.client.getMailboxLock('INBOX');
    try {
      const total = s.client.mailbox.exists;
      if (total) {
        const m = await s.client.fetchOne(String(total), { envelope: true });
        info = { from: fmtAddr(m.envelope.from && m.envelope.from[0]), subject: m.envelope.subject || '(tanpa subjek)' };
      }
    } finally {
      lock.release();
    }
    await refreshUnread(id);
  } catch (_) {}
  broadcast({ type: 'new', accountId: id, unread: s.unread, ...info });
}

function scheduleReconnect(id) {
  const s = conns.get(id);
  if (!s || s.removed || s.timer) return;
  s.timer = setTimeout(() => {
    s.timer = null;
    const acc = accounts.find((a) => a.id === id);
    if (acc && !s.removed) connect(acc);
  }, 15000);
}

async function connect(acc) {
  let s = conns.get(acc.id);
  if (!s) {
    s = { client: null, status: 'connecting', unread: 0, error: '', timer: null, removed: false };
    conns.set(acc.id, s);
  }
  s.status = 'connecting';
  broadcast({ type: 'status', accountId: acc.id, status: s.status });

  const client = makeClient(acc.host, acc.port, loginUser(acc), decrypt(acc.pass));
  client.on('close', () => {
    if (s.client === client) s.client = null;
    if (!s.removed) {
      s.status = 'offline';
      broadcast({ type: 'status', accountId: acc.id, status: 'offline' });
      scheduleReconnect(acc.id);
    }
  });
  client.on('exists', (ev) => (ev.count > ev.prevCount ? announceNew(acc.id) : syncUnread(acc.id)));
  client.on('flags', () => syncUnread(acc.id));
  client.on('expunge', () => syncUnread(acc.id));

  try {
    await client.connect();
    await client.mailboxOpen('INBOX'); // masuk mode IDLE => realtime
    s.client = client;
    s.status = 'online';
    s.error = '';
    await refreshUnread(acc.id);
    broadcast({ type: 'status', accountId: acc.id, status: 'online', unread: s.unread });
  } catch (e) {
    s.status = 'error';
    s.error = e.message;
    broadcast({ type: 'status', accountId: acc.id, status: 'error' });
    try { client.close(); } catch (_) {}
    scheduleReconnect(acc.id);
  }
}

function disconnect(id) {
  const s = conns.get(id);
  if (!s) return;
  s.removed = true;
  if (s.timer) clearTimeout(s.timer);
  try { if (s.client) s.client.close(); } catch (_) {}
  conns.delete(id);
}

const pub = (a) => {
  const s = conns.get(a.id) || {};
  return {
    id: a.id,
    email: a.email,
    name: a.name || '',
    signature: a.signature || '',
    webmailUrl: a.webmailUrl,
    host: a.host,
    port: a.port,
    smtpHost: a.smtpHost || a.host,
    smtpPort: a.smtpPort || 465,
    status: s.status || 'offline',
    unread: s.unread || 0,
    error: s.error || '',
  };
};

function online(id) {
  const s = conns.get(id);
  if (!s || !s.client || s.status !== 'online') {
    const err = new Error('Akun belum terhubung. Mencoba menyambung ulang, coba lagi sebentar.');
    err.status = 503;
    throw err;
  }
  return s.client;
}
const getAcc = (id) => {
  const a = accounts.find((x) => x.id === id);
  if (!a) {
    const e = new Error('Akun tidak ditemukan.');
    e.status = 404;
    throw e;
  }
  return a;
};

/* Buka folder tertentu, lalu kembalikan ke INBOX agar IDLE (realtime) tetap jalan */
async function withBox(id, folder, fn) {
  const client = online(id);
  const lock = await client.getMailboxLock(folder);
  try {
    return await fn(client);
  } finally {
    lock.release();
    if (folder.toUpperCase() !== 'INBOX') {
      try { (await client.getMailboxLock('INBOX')).release(); } catch (_) {}
    }
  }
}

/* ---------- Folder ---------- */
const SPECIAL = { drafts: '\\Drafts', sent: '\\Sent', junk: '\\Junk', trash: '\\Trash', archive: '\\Archive' };
const GUESS = {
  drafts: /^(inbox[./])?drafts?$/i,
  sent: /^(inbox[./])?sent( items| mail)?$/i,
  junk: /^(inbox[./])?(junk|spam)( e-?mail)?$/i,
  trash: /^(inbox[./])?(trash|deleted( items)?)$/i,
  archive: /^(inbox[./])?archives?$/i,
};
const RANK = { inbox: 0, drafts: 1, sent: 2, junk: 3, trash: 4, archive: 5 };

async function listFolders(id, withStatus) {
  const client = online(id);
  let list;
  try {
    list = withStatus ? await client.list({ statusQuery: { unseen: true } }) : await client.list();
  } catch (_) {
    list = await client.list();
  }
  const out = list.map((f) => {
    let kind = f.path.toUpperCase() === 'INBOX' ? 'inbox' : null;
    if (!kind) for (const [k, flag] of Object.entries(SPECIAL)) if (f.specialUse === flag) kind = k;
    if (!kind) for (const [k, re] of Object.entries(GUESS)) if (re.test(f.path)) kind = k;
    return { path: f.path, name: kind === 'inbox' ? 'Inbox' : f.name, kind, delimiter: f.delimiter, unseen: (f.status && f.status.unseen) || 0 };
  });
  const s = conns.get(id);
  for (const f of out) if (f.kind === 'inbox') f.unseen = s.unread;
  return out.sort((a, b) => (RANK[a.kind] ?? 9) - (RANK[b.kind] ?? 9) || a.name.localeCompare(b.name));
}

async function findFolder(id, kind, create = true) {
  const list = await listFolders(id, false);
  const hit = list.find((f) => f.kind === kind);
  if (hit) return hit.path;
  if (!create) return null;
  const pref = list.find((f) => /^INBOX[./]/i.test(f.path));
  const delim = pref ? pref.delimiter : '/';
  const name = kind[0].toUpperCase() + kind.slice(1);
  const full = pref ? `INBOX${delim}${name}` : name;
  try {
    await online(id).mailboxCreate(full);
    return full;
  } catch (_) {
    return null;
  }
}

/* ---------- Express ---------- */
const app = express();
app.use(express.json({ limit: '35mb' })); // lampiran dikirim sebagai base64

if (process.env.APP_PASSWORD) {
  const hash = (v) => crypto.createHash('sha256').update(v).digest();
  app.use((req, res, next) => {
    const h = req.headers.authorization || '';
    if (h.startsWith('Basic ')) {
      const dec = Buffer.from(h.slice(6), 'base64').toString();
      const pass = dec.slice(dec.indexOf(':') + 1);
      if (crypto.timingSafeEqual(hash(pass), hash(process.env.APP_PASSWORD))) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="MailHub"').status(401).send('Login diperlukan');
  });
}
app.use(express.static(path.join(__dirname, 'public')));

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (!res.headersSent) res.status(e.status || 500).json({ error: e.message });
  }
};
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

/* ----- Akun ----- */
app.get('/api/accounts', (req, res) => res.json(accounts.map(pub)));

app.post('/api/accounts', wrap(async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim();
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  const webmailUrl = normUrl(String(b.webmailUrl || '').trim());
  const imapHost = String(b.imapHost || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !password) return bad(res, 'Email dan password wajib diisi dengan benar.');
  if (!webmailUrl && !imapHost) return bad(res, 'Link webmail wajib diisi.');
  if (accounts.some((a) => a.email.toLowerCase() === email.toLowerCase())) return bad(res, 'Akun ini sudah ada di panel.', 409);

  const user = username || email;
  const port = Number(b.imapPort) || 993;
  const hosts = imapHost ? [imapHost] : candidates(webmailUrl, email);
  let found = null;
  let lastErr = '';
  for (const h of hosts) {
    try {
      await testLogin(h, port, user, password);
      found = h;
      break;
    } catch (e) {
      lastErr = e.message;
      if (e.authenticationFailed) {
        return bad(res, `Server ${h} menolak login. Periksa email/username dan password.`, 401);
      }
    }
  }
  if (!found) {
    return bad(res, `Tidak bisa terhubung ke server IMAP. Sudah dicoba: ${hosts.join(', ')}. Buka "Pengaturan server" dan isi IMAP host manual. (${lastErr})`, 502);
  }
  const acc = {
    id: crypto.randomUUID(),
    email,
    user,
    name: '',
    signature: '',
    webmailUrl: webmailUrl || `https://${found}`,
    host: found,
    port,
    smtpHost: String(b.smtpHost || '').trim() || found,
    smtpPort: Number(b.smtpPort) || 465,
    pass: encrypt(password),
  };
  accounts.push(acc);
  saveAccounts();
  connect(acc);
  res.json(pub(acc));
}));

app.patch('/api/accounts/:id', wrap(async (req, res) => {
  const acc = getAcc(req.params.id);
  const b = req.body || {};
  if (typeof b.name === 'string') acc.name = b.name.trim().slice(0, 100);
  if (typeof b.signature === 'string') acc.signature = b.signature.slice(0, 2000);
  if (typeof b.webmailUrl === 'string' && b.webmailUrl.trim()) acc.webmailUrl = normUrl(b.webmailUrl.trim());
  if (b.smtpHost) acc.smtpHost = String(b.smtpHost).trim();
  if (b.smtpPort) acc.smtpPort = Number(b.smtpPort) || 465;
  if (b.password) {
    try {
      await testLogin(acc.host, acc.port, loginUser(acc), String(b.password));
    } catch (e) {
      return bad(res, e.authenticationFailed ? 'Password baru ditolak oleh server.' : e.message, 401);
    }
    acc.pass = encrypt(String(b.password));
    saveAccounts();
    disconnect(acc.id);
    connect(acc);
  } else {
    saveAccounts();
  }
  res.json(pub(acc));
}));

app.delete('/api/accounts/:id', wrap(async (req, res) => {
  const i = accounts.findIndex((a) => a.id === req.params.id);
  if (i < 0) return bad(res, 'Akun tidak ditemukan.', 404);
  disconnect(req.params.id);
  accounts.splice(i, 1);
  saveAccounts();
  res.json({ ok: true });
}));

/* ----- Folder & pesan ----- */
app.get('/api/accounts/:id/folders', wrap(async (req, res) => {
  res.json(await listFolders(req.params.id, true));
}));

const hasAtt = (n) => !!n && (n.disposition === 'attachment' || (n.childNodes || []).some(hasAtt));

app.get('/api/accounts/:id/messages', wrap(async (req, res) => {
  const folder = String(req.query.folder || 'INBOX');
  const limit = Math.min(Number(req.query.limit) || 40, 200);
  const q = String(req.query.q || '').trim();
  const unreadOnly = req.query.unread === '1';
  const data = await withBox(req.params.id, folder, async (client) => {
    let range;
    let opts = {};
    let total;
    if (q || unreadOnly) {
      const query = {};
      if (unreadOnly) query.seen = false;
      if (q) query.or = [{ subject: q }, { from: q }, { to: q }];
      const uids = await client.search(query, { uid: true });
      total = uids ? uids.length : 0;
      if (!total) return { items: [], total: 0 };
      range = uids.slice(-limit).join(',');
      opts = { uid: true };
    } else {
      total = client.mailbox.exists;
      if (!total) return { items: [], total: 0 };
      range = `${Math.max(1, total - limit + 1)}:*`;
    }
    const items = [];
    for await (const m of client.fetch(range, { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true }, opts)) {
      const env = m.envelope || {};
      items.push({
        uid: m.uid,
        subject: env.subject || '(tanpa subjek)',
        from: fmtAddr(env.from && env.from[0]),
        to: fmtAddr(env.to && env.to[0]),
        date: env.date || m.internalDate,
        seen: m.flags.has('\\Seen'),
        flagged: m.flags.has('\\Flagged'),
        att: hasAtt(m.bodyStructure),
      });
    }
    return { items: items.reverse(), total };
  });
  res.json(data);
}));

async function fetchParsed(id, folder, uid) {
  return withBox(id, folder, async (client) => {
    const msg = await client.fetchOne(uid, { source: true, flags: true }, { uid: true });
    if (!msg) {
      const e = new Error('Pesan tidak ditemukan.');
      e.status = 404;
      throw e;
    }
    const parsed = await simpleParser(msg.source);
    const wasSeen = msg.flags.has('\\Seen');
    return { parsed, flags: msg.flags, wasSeen, client };
  });
}

app.get('/api/accounts/:id/messages/:uid', wrap(async (req, res) => {
  const folder = String(req.query.folder || 'INBOX');
  const uid = Number(req.params.uid);
  const r = await fetchParsed(req.params.id, folder, uid);
  const p = r.parsed;
  if (!r.wasSeen) {
    await withBox(req.params.id, folder, (c) => c.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }));
    syncUnread(req.params.id);
  }
  let html = p.html || '';
  for (const a of p.attachments || []) {
    if (a.cid && /^image\//i.test(a.contentType) && html) {
      html = html.split('cid:' + a.cid).join(`data:${a.contentType};base64,${a.content.toString('base64')}`);
    }
  }
  const addrs = (x) => (x ? x.value.map((v) => ({ name: v.name || '', address: v.address || '' })) : []);
  res.json({
    uid,
    subject: p.subject || '(tanpa subjek)',
    from: p.from ? p.from.text : '',
    fromList: addrs(p.from),
    to: p.to ? p.to.text : '',
    toList: addrs(p.to),
    ccList: addrs(p.cc),
    replyTo: addrs(p.replyTo),
    date: p.date,
    messageId: p.messageId || '',
    references: Array.isArray(p.references) ? p.references : p.references ? [p.references] : [],
    html,
    text: p.text || '',
    flagged: r.flags.has('\\Flagged'),
    attachments: (p.attachments || [])
      .map((a, idx) => ({ idx, filename: a.filename || 'lampiran', size: a.size, contentType: a.contentType, inline: !!a.related }))
      .filter((a) => !a.inline),
  });
}));

app.get('/api/accounts/:id/messages/:uid/attachments/:idx', wrap(async (req, res) => {
  const r = await fetchParsed(req.params.id, String(req.query.folder || 'INBOX'), Number(req.params.uid));
  const a = (r.parsed.attachments || [])[Number(req.params.idx)];
  if (!a) return bad(res, 'Lampiran tidak ditemukan.', 404);
  res.attachment(a.filename || 'lampiran');
  res.type(a.contentType || 'application/octet-stream');
  res.send(a.content);
}));

app.post('/api/accounts/:id/action', wrap(async (req, res) => {
  const { folder = 'INBOX', action, target } = req.body || {};
  const uids = Array.isArray(req.body.uids) ? req.body.uids.map(Number).filter(Number.isInteger).slice(0, 500) : [];
  if (!uids.length) return bad(res, 'Tidak ada pesan yang dipilih.');
  const id = req.params.id;
  const range = uids.join(',');
  const kindOf = { delete: 'trash', archive: 'archive', junk: 'junk' };
  await withBox(id, String(folder), async (client) => {
    switch (action) {
      case 'read': await client.messageFlagsAdd(range, ['\\Seen'], { uid: true }); break;
      case 'unread': await client.messageFlagsRemove(range, ['\\Seen'], { uid: true }); break;
      case 'flag': await client.messageFlagsAdd(range, ['\\Flagged'], { uid: true }); break;
      case 'unflag': await client.messageFlagsRemove(range, ['\\Flagged'], { uid: true }); break;
      case 'delete':
      case 'archive':
      case 'junk': {
        const dest = await findFolder(id, kindOf[action]);
        if (dest && dest.toUpperCase() !== String(folder).toUpperCase()) await client.messageMove(range, dest, { uid: true });
        else if (action === 'delete') await client.messageDelete(range, { uid: true });
        else throw new Error('Pesan sudah berada di folder tersebut.');
        break;
      }
      case 'move':
        if (!target || typeof target !== 'string') throw new Error('Folder tujuan tidak valid.');
        await client.messageMove(range, target, { uid: true });
        break;
      default:
        throw new Error('Aksi tidak dikenal.');
    }
  });
  syncUnread(id);
  res.json({ ok: true });
}));

/* ----- Kirim & draf ----- */
function buildMail(acc, b) {
  const list = (v) => (Array.isArray(v) ? v.join(', ') : String(v || '')).trim() || undefined;
  return {
    from: acc.name ? { name: acc.name, address: acc.email } : acc.email,
    to: list(b.to),
    cc: list(b.cc),
    bcc: list(b.bcc),
    subject: String(b.subject || '').trim() || '(tanpa subjek)',
    text: String(b.text || ''),
    inReplyTo: b.inReplyTo || undefined,
    references: b.references && b.references.length ? b.references : undefined,
    attachments: (b.attachments || []).map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.content, 'base64'),
      contentType: a.contentType || undefined,
    })),
    messageId: `<${crypto.randomUUID()}@${acc.email.split('@')[1]}>`,
    date: new Date(),
  };
}
function smtpFor(acc) {
  const port = acc.smtpPort || 465;
  return nodemailer.createTransport({
    host: acc.smtpHost || acc.host,
    port,
    secure: port === 465,
    auth: { user: loginUser(acc), pass: decrypt(acc.pass) },
    tls: { rejectUnauthorized: !!process.env.STRICT_TLS },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
  });
}
async function removeDraft(id, uid) {
  if (!uid) return;
  const drafts = await findFolder(id, 'drafts', false);
  if (drafts) await withBox(id, drafts, (c) => c.messageDelete(String(Number(uid)), { uid: true }));
}

app.post('/api/accounts/:id/send', wrap(async (req, res) => {
  const acc = getAcc(req.params.id);
  const b = req.body || {};
  if (!String(Array.isArray(b.to) ? b.to.join('') : b.to || '').trim()) return bad(res, 'Isi penerima (Kepada) terlebih dulu.');
  const mail = buildMail(acc, b);
  try {
    await smtpFor(acc).sendMail(mail);
  } catch (e) {
    return bad(res, `Gagal mengirim: ${e.message}. Cek SMTP host/port di Settings.`, 502);
  }
  try {
    const raw = await new MailComposer(mail).compile().build();
    const sent = await findFolder(acc.id, 'sent');
    if (sent) await online(acc.id).append(sent, raw, ['\\Seen']);
  } catch (_) {}
  try { await removeDraft(acc.id, b.draftUid); } catch (_) {}
  res.json({ ok: true });
}));

app.post('/api/accounts/:id/draft', wrap(async (req, res) => {
  const acc = getAcc(req.params.id);
  const mail = buildMail(acc, req.body || {});
  const raw = await new MailComposer(mail).compile().build();
  const drafts = await findFolder(acc.id, 'drafts');
  if (!drafts) return bad(res, 'Folder Drafts tidak tersedia.', 500);
  await online(acc.id).append(drafts, raw, ['\\Draft', '\\Seen']);
  try { await removeDraft(acc.id, req.body.draftUid); } catch (_) {}
  res.json({ ok: true });
}));

/* ----- Kontak ----- */
const cleanContact = (b) => ({
  name: String(b.name || '').trim().slice(0, 120),
  email: String(b.email || '').trim().slice(0, 200),
  phone: String(b.phone || '').trim().slice(0, 50),
  note: String(b.note || '').trim().slice(0, 500),
});
app.get('/api/contacts', (req, res) => res.json(contacts));
app.post('/api/contacts', wrap(async (req, res) => {
  const c = cleanContact(req.body || {});
  if (!c.name && !c.email) return bad(res, 'Isi nama atau email kontak.');
  const dup = c.email && contacts.find((x) => x.email.toLowerCase() === c.email.toLowerCase());
  if (dup) return res.json(dup);
  const item = { id: crypto.randomUUID(), ...c };
  contacts.push(item);
  save('contacts.json', contacts);
  res.json(item);
}));
app.put('/api/contacts/:id', wrap(async (req, res) => {
  const c = contacts.find((x) => x.id === req.params.id);
  if (!c) return bad(res, 'Kontak tidak ditemukan.', 404);
  Object.assign(c, cleanContact(req.body || {}));
  save('contacts.json', contacts);
  res.json(c);
}));
app.delete('/api/contacts/:id', wrap(async (req, res) => {
  contacts = contacts.filter((x) => x.id !== req.params.id);
  save('contacts.json', contacts);
  res.json({ ok: true });
}));

/* ----- Kalender ----- */
app.get('/api/calendar', (req, res) => res.json(calendar));
app.post('/api/calendar', wrap(async (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 150);
  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) return bad(res, 'Judul dan tanggal wajib diisi.');
  const ev = { id: crypto.randomUUID(), title, date: b.date, time: /^\d{2}:\d{2}$/.test(String(b.time)) ? b.time : '', note: String(b.note || '').slice(0, 500) };
  calendar.push(ev);
  save('calendar.json', calendar);
  res.json(ev);
}));
app.delete('/api/calendar/:id', wrap(async (req, res) => {
  calendar = calendar.filter((x) => x.id !== req.params.id);
  save('calendar.json', calendar);
  res.json({ ok: true });
}));

app.listen(PORT, HOST, () => {
  console.log(`MailHub berjalan di http://${HOST}:${PORT}`);
  Promise.allSettled(accounts.map((a) => connect(a)));
});
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.message));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e && e.message));
