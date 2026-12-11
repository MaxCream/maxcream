// Max Cream — закрытый сервер: админка, гости, пуш-рассылка (Web Push).
// Секреты (ADMIN_PASSWORD) задаются в Cloudflare, в коде их нет.
// Ключи для пушей сервер создаёт сам при первом запуске и хранит в своей базе.

const APP_ORIGIN = 'https://maxcream.github.io';
const enc = new TextEncoder();

/* ---------- base64url ---------- */
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const concat = (...arrs) => { const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- хранилище ключей ---------- */
async function kvGet(env, k) { const r = await env.DB.prepare('SELECT v FROM kv WHERE k=?').bind(k).first(); return r ? r.v : null; }
async function kvSet(env, k, v) { await env.DB.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').bind(k, v).run(); }

async function sessionSecret(env) {
  let s = await kvGet(env, 'session_secret');
  if (!s) { s = b64u(crypto.getRandomValues(new Uint8Array(32))); await kvSet(env, 'session_secret', s); }
  return s;
}

async function vapidKeys(env) {
  const saved = await kvGet(env, 'vapid');
  if (saved) return JSON.parse(saved);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey));
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const v = { pub, priv };
  await kvSet(env, 'vapid', JSON.stringify(v));
  return v;
}

/* ---------- HKDF (RFC 5869) ---------- */
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
async function hkdf(salt, ikm, info, len) {
  const prk = await hmac(salt, ikm);
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, len);
}

/* ---------- Web Push: шифрование (RFC 8291) и VAPID (RFC 8292) ---------- */
async function sendPush(env, sub, payload) {
  const v = await vapidKeys(env);
  const uaPub = unb64u(sub.p256dh), authSecret = unb64u(sub.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);
  const body = concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);

  const aud = new URL(sub.endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:maxcreamrest@yandex.kz' })));
  const signKey = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signKey, enc.encode(header + '.' + claims));
  const jwt = header + '.' + claims + '.' + b64u(sig);

  return fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: `vapid t=${jwt}, k=${v.pub}`, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal' },
    body,
  });
}

/* ---------- сессия админа ---------- */
async function sign(env, value) { return b64u(await hmac(enc.encode(await sessionSecret(env)), enc.encode(value))); }
async function isAdmin(req, env) {
  const m = (req.headers.get('Cookie') || '').match(/(?:^|;\s*)mc_admin=([^;]+)/);
  if (!m) return false;
  const [ts, sig] = decodeURIComponent(m[1]).split('.');
  if (!ts || !sig || Date.now() - Number(ts) > 7 * 864e5) return false;
  return sig === await sign(env, ts);
}
function safeEqual(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

/* ---------- ответы ---------- */
const cors = (req) => {
  const o = req.headers.get('Origin');
  return o === APP_ORIGIN ? { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', Vary: 'Origin' } : {};
};
const json = (req, data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(req) } });
const html = (body, status = 200, extra = {}) => new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...extra } });
const redirect = (to, extra = {}) => new Response(null, { status: 303, headers: { Location: to, ...extra } });

/* ---------- страницы админки ---------- */
function page(title, active, content) {
  const nav = [['/admin', 'Главная'], ['/admin/push', 'Пуш-рассылка'], ['/admin/guests', 'Гости']]
    .map(([h, l]) => `<a href="${h}" class="${h === active ? 'on' : ''}">${l}</a>`).join('');
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · Админка Max Cream</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Oswald:wght@600&family=Manrope:wght@400;600;700;800&display=swap">
<style>
*{box-sizing:border-box;min-width:0}body{margin:0;background:#f5f5f3;color:#141414;font:16px/1.5 Manrope,system-ui,sans-serif}
.tri{height:5px;background:linear-gradient(90deg,#2f9e44 0 33.3%,#fff 33.3% 66.6%,#e8232a 66.6%)}
.wrap{display:flex;flex-wrap:wrap;min-height:calc(100vh - 5px)}
aside{flex:1 1 220px;max-width:260px;background:#fff;border-right:1px solid #e6e6e2;padding:18px 14px;display:flex;flex-direction:column;gap:4px}
aside img{width:100%;height:auto;margin-bottom:14px}
aside a{display:flex;align-items:center;min-height:44px;padding:0 14px;border-radius:12px;text-decoration:none;color:#141414;font-weight:700}
aside a.on{background:#141414;color:#fff}
aside form{margin-top:auto}
main{flex:999 1 560px;padding:28px clamp(16px,3vw,40px) 40px}
h1{font:600 34px/1.1 Oswald,sans-serif;margin:0 0 6px}h2{font:600 22px Oswald,sans-serif;margin:0 0 12px}
.muted{color:#5a5a5a;margin:0 0 20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin-bottom:20px}
.card{background:#fff;border:1px solid #e6e6e2;border-radius:18px;padding:18px}
.card small{color:#5a5a5a;font-weight:600}.card b{display:block;font:600 32px/1.1 Oswald,sans-serif;margin-top:6px}
label{display:block;font-weight:700;font-size:14px;margin:14px 0 6px}
input,textarea{width:100%;min-height:46px;border-radius:12px;border:1.5px solid #dcdcd8;padding:10px 12px;font:16px Manrope,sans-serif;background:#fff}
textarea{min-height:90px;resize:vertical}
button{min-height:48px;padding:0 22px;border-radius:999px;border:0;background:#e8232a;color:#fff;font:800 15px Manrope,sans-serif;cursor:pointer;margin-top:16px}
button.ghost{background:#fff;color:#141414;border:1.5px solid #141414;width:100%}
.note{padding:12px 14px;border-radius:12px;font-weight:600;margin-bottom:16px}.ok{background:#e9f6ec;color:#1f6b30}.err{background:#fde8e8;color:#9b1c1c}
.tbl{background:#fff;border:1px solid #e6e6e2;border-radius:18px;overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:14px;min-width:640px}th,td{padding:12px 16px;text-align:left;border-top:1px solid #f0f0ed}th{color:#5a5a5a;font-size:12px;border-top:0}
td.n{text-align:right}
:focus-visible{outline:3px solid #2f9e44;outline-offset:2px}
</style></head><body><div class="tri"></div><div class="wrap">
<aside><img src="${APP_ORIGIN}/maxcream/logo.jpg" alt="Katana / Rucola / Max Cream">${nav}
<form method="post" action="/admin/logout"><button class="ghost" type="submit">Выйти</button></form></aside>
<main>${content}</main></div></body></html>`;
}

function loginPage(error) {
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Вход · Админка Max Cream</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f5f3;font:16px/1.5 Manrope,system-ui,sans-serif;color:#141414}
form{background:#fff;border-radius:20px;padding:28px;width:min(92vw,380px);border-top:6px solid #e8232a}
h1{margin:0 0 4px;font-size:24px}p{margin:0 0 16px;color:#5a5a5a}
input{width:100%;box-sizing:border-box;min-height:48px;border-radius:12px;border:1.5px solid #dcdcd8;padding:0 14px;font-size:16px}
button{width:100%;min-height:50px;margin-top:14px;border:0;border-radius:999px;background:#e8232a;color:#fff;font-weight:800;font-size:16px;cursor:pointer}
.err{color:#9b1c1c;font-weight:600;margin-top:10px}</style></head><body>
<form method="post" action="/admin/login"><h1>Админка Max Cream</h1><p>Katana · Rucola · Max Cream</p>
<label for="p" style="font-weight:700;font-size:14px">Пароль</label><input id="p" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Войти</button>${error ? `<div class="err">${esc(error)}</div>` : ''}</form></body></html>`;
}


/* ---------- вход гостя по номеру и коду ---------- */
const normPhone = (p) => { let d = String(p || '').replace(/\D/g, ''); if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1); return /^77\d{9}$/.test(d) ? d : null; };
async function sha(s) { return b64u(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function guestToken(env, phone) { const ts = String(Date.now()); return `${phone}.${ts}.${await sign(env, 'g:' + phone + ':' + ts)}`; }
async function guestFromToken(env, req) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer (\d{11})\.(\d+)\.([\w-]+)$/);
  if (!m || Date.now() - Number(m[2]) > 90 * 864e5) return null;
  return m[3] === await sign(env, 'g:' + m[1] + ':' + m[2]) ? m[1] : null;
}
async function sendCode(env, phone, code) {
  if (!env.WAZZUP_API_KEY || !env.WAZZUP_CHANNEL_ID) return false;
  const r = await fetch('https://api.wazzup24.com/v3/message', {
    method: 'POST', headers: { Authorization: `Bearer ${env.WAZZUP_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: env.WAZZUP_CHANNEL_ID, chatType: 'whatsapp', chatId: phone, text: `Код для входа в Katana · Rucola · Max Cream: ${code}. Никому его не сообщайте.` }),
  });
  return r.ok;
}
/* ---------- iikoCloud: баланс гостя ---------- */
const IIKO = 'https://api-ru.iiko.services';
async function iikoToken(env) {
  const c = await kvGet(env, 'iiko_token');
  if (c) { const t = JSON.parse(c); if (Date.now() - t.at < 45 * 60e3) return t; }
  const tok = (await (await fetch(IIKO + '/api/1/access_token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiLogin: env.IIKO_API_LOGIN }) })).json()).token;
  if (!tok) throw new Error('iiko auth');
  const orgs = (await (await fetch(IIKO + '/api/1/organizations', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: '{}' })).json()).organizations || [];
  const want = (env.IIKO_ORG_NAME || '').toLowerCase();
  const org = orgs.find((o) => want && o.name.toLowerCase().includes(want)) || orgs.find((o) => !/чебурек/i.test(o.name)) || orgs[0];
  const t = { token: tok, org: org && org.id, at: Date.now() };
  await kvSet(env, 'iiko_token', JSON.stringify(t));
  return t;
}
async function guestInfo(env, phone) {
  const t = await iikoToken(env);
  const r = await fetch(IIKO + '/api/1/loyalty/iiko/customer/info', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t.token }, body: JSON.stringify({ organizationId: t.org, type: 'phone', phone: '+' + phone }) });
  if (!r.ok) return null;
  const c = await r.json();
  const wallets = (c.walletBalances || []).map((w) => ({ name: w.name, balance: w.balance }));
  return { name: [c.name, c.surname].filter(Boolean).join(' '), balance: wallets.reduce((a, w) => a + (Number(w.balance) || 0), 0), wallets, level: (c.categories || []).map((x) => x.name).join(', ') };
}

/* ---------- маршруты ---------- */
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });

    /* --- для приложения гостя --- */
    if (p === '/api/vapid') return json(req, { key: (await vapidKeys(env)).pub });

    if (p === '/api/subscribe' && req.method === 'POST') {
      if (req.headers.get('Origin') !== APP_ORIGIN) return json(req, { error: 'forbidden' }, 403);
      let b; try { b = await req.json(); } catch { return json(req, { error: 'bad json' }, 400); }
      const s = b && b.subscription;
      if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 1000 || !s.keys || !s.keys.p256dh || !s.keys.auth) return json(req, { error: 'bad subscription' }, 400);
      await env.DB.prepare('INSERT OR REPLACE INTO subscriptions (endpoint, p256dh, auth) VALUES (?, ?, ?)').bind(s.endpoint, String(s.keys.p256dh).slice(0, 200), String(s.keys.auth).slice(0, 100)).run();
      return json(req, { ok: true });
    }


    if (p === '/api/otp/start' && req.method === 'POST') {
      if (req.headers.get('Origin') !== APP_ORIGIN) return json(req, { error: 'forbidden' }, 403);
      const b = await req.json().catch(() => ({}));
      const phone = normPhone(b.phone);
      if (!phone) return json(req, { error: 'Введите номер полностью: +7 7XX XXX XX XX' }, 400);
      if (!env.WAZZUP_API_KEY || !env.IIKO_API_LOGIN) return json(req, { error: 'soon' }, 503);
      const prev = await env.DB.prepare('SELECT sent_at FROM otps WHERE phone=?').bind(phone).first();
      if (prev && Date.now() - prev.sent_at < 60e3) return json(req, { error: 'Код уже отправлен. Повторить можно через минуту.' }, 429);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0');
      await env.DB.prepare('INSERT OR REPLACE INTO otps (phone, code_hash, expires, attempts, sent_at) VALUES (?, ?, ?, 0, ?)').bind(phone, await sha(phone + ':' + code), Date.now() + 10 * 60e3, Date.now()).run();
      if (!(await sendCode(env, phone, code))) return json(req, { error: 'Не удалось отправить код. Попробуйте позже.' }, 502);
      return json(req, { ok: true });
    }
    if (p === '/api/otp/verify' && req.method === 'POST') {
      if (req.headers.get('Origin') !== APP_ORIGIN) return json(req, { error: 'forbidden' }, 403);
      const b = await req.json().catch(() => ({}));
      const phone = normPhone(b.phone), code = String(b.code || '').replace(/\D/g, '');
      const row = phone && await env.DB.prepare('SELECT * FROM otps WHERE phone=?').bind(phone).first();
      if (!row || row.expires < Date.now() || row.attempts >= 5) return json(req, { error: 'Код устарел. Запросите новый.' }, 400);
      if (row.code_hash !== await sha(phone + ':' + code)) { await env.DB.prepare('UPDATE otps SET attempts=attempts+1 WHERE phone=?').bind(phone).run(); return json(req, { error: 'Неверный код' }, 400); }
      await env.DB.prepare('DELETE FROM otps WHERE phone=?').bind(phone).run();
      return json(req, { token: await guestToken(env, phone) });
    }
    if (p === '/api/me') {
      const phone = await guestFromToken(env, req);
      if (!phone) return json(req, { error: 'auth' }, 401);
      if (!env.IIKO_API_LOGIN) return json(req, { error: 'soon' }, 503);
      try {
        const g = await guestInfo(env, phone);
        if (!g) return json(req, { phone, notFound: true });
        await env.DB.prepare('INSERT OR REPLACE INTO guests (phone, name, balance, updated_at) VALUES (?, ?, ?, datetime(\'now\'))').bind(phone, g.name, g.balance).run();
        return json(req, { phone, ...g });
      } catch (e) { return json(req, { error: 'iiko' }, 502); }
    }
    /* --- админка --- */
    if (p === '/' ) return redirect('/admin');
    if (p === '/admin/login' && req.method === 'POST') {
      const f = await req.formData();
      const pass = String(f.get('password') || '');
      if (!env.ADMIN_PASSWORD) return html(loginPage('Пароль админки ещё не задан (секрет ADMIN_PASSWORD).'), 500);
      if (!safeEqual(pass, env.ADMIN_PASSWORD)) { await new Promise((r) => setTimeout(r, 1200)); return html(loginPage('Неверный пароль'), 401); }
      const ts = String(Date.now());
      return redirect('/admin', { 'Set-Cookie': `mc_admin=${encodeURIComponent(ts + '.' + (await sign(env, ts)))}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800` });
    }
    if (p === '/admin/logout' && req.method === 'POST') return redirect('/admin', { 'Set-Cookie': 'mc_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });

    if (p.startsWith('/admin')) {
      if (!(await isAdmin(req, env))) return html(loginPage(''));

      if (p === '/admin') {
        const subs = (await env.DB.prepare('SELECT COUNT(*) n FROM subscriptions').first()).n;
        const guests = (await env.DB.prepare('SELECT COUNT(*) n FROM guests').first()).n;
        const last = await env.DB.prepare('SELECT * FROM broadcasts ORDER BY id DESC LIMIT 5').all();
        const rows = last.results.map((b) => `<tr><td>${esc(b.created_at)}</td><td>${esc(b.title)}</td><td>${esc(b.body)}</td><td class="n">${b.sent}</td><td class="n">${b.failed}</td></tr>`).join('') || '<tr><td colspan="5">Рассылок пока не было</td></tr>';
        return html(page('Главная', '/admin', `<h1>Главная</h1><p class="muted">Сводка по приложению гостя.</p>
<div class="grid"><div class="card"><small>Подписаны на уведомления</small><b>${subs}</b></div><div class="card"><small>Гостей в базе</small><b>${guests}</b><small>${guests ? '' : 'появятся после подключения iikoCard'}</small></div></div>
<h2>Последние рассылки</h2><div class="tbl"><table><thead><tr><th>Когда (UTC)</th><th>Заголовок</th><th>Текст</th><th>Доставлено</th><th>Ошибок</th></tr></thead><tbody>${rows}</tbody></table></div>`));
      }

      if (p === '/admin/push') {
        let msg = '';
        if (req.method === 'POST') {
          const f = await req.formData();
          const title = String(f.get('title') || '').trim().slice(0, 60) || 'Katana · Rucola · Max Cream';
          const body = String(f.get('body') || '').trim().slice(0, 240);
          const link = String(f.get('url') || '').trim();
          const okUrl = /^https:\/\/maxcream\.github\.io\//.test(link) ? link : `${APP_ORIGIN}/maxcream/app/#home`;
          if (!body) msg = '<div class="note err">Напишите текст уведомления.</div>';
          else {
            const subs = (await env.DB.prepare('SELECT * FROM subscriptions').all()).results;
            const payload = JSON.stringify({ title, body, url: okUrl });
            let sent = 0, failed = 0;
            for (let i = 0; i < subs.length; i += 50) {
              const part = subs.slice(i, i + 50);
              const res = await Promise.allSettled(part.map((s) => sendPush(env, s, payload)));
              for (let k = 0; k < res.length; k++) {
                const r = res[k];
                if (r.status === 'fulfilled' && r.value.ok) sent++;
                else {
                  failed++;
                  if (r.status === 'fulfilled' && (r.value.status === 404 || r.value.status === 410)) await env.DB.prepare('DELETE FROM subscriptions WHERE endpoint=?').bind(part[k].endpoint).run();
                }
              }
            }
            await env.DB.prepare('INSERT INTO broadcasts (title, body, url, sent, failed) VALUES (?, ?, ?, ?, ?)').bind(title, body, okUrl, sent, failed).run();
            msg = `<div class="note ok">Отправлено: ${sent}. Не доставлено: ${failed}${failed ? ' (отписавшиеся удалены из базы)' : ''}.</div>`;
          }
        }
        const n = (await env.DB.prepare('SELECT COUNT(*) n FROM subscriptions').first()).n;
        return html(page('Пуш-рассылка', '/admin/push', `<h1>Пуш-рассылка</h1><p class="muted">Уведомление придёт всем, кто включил уведомления в приложении: сейчас это ${n}.</p>${msg}
<form method="post" class="card" style="max-width:640px">
<label for="t">Заголовок</label><input id="t" name="title" maxlength="60" value="Katana · Rucola · Max Cream">
<label for="b">Текст</label><textarea id="b" name="body" maxlength="240" required placeholder="Завтра стейк 1+1. Забронируйте стол заранее."></textarea>
<label for="u">Куда ведёт уведомление</label><input id="u" name="url" value="${APP_ORIGIN}/maxcream/app/#home">
<button type="submit">Отправить всем</button></form>`));
      }

      if (p === '/admin/guests') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
        const st = q ? env.DB.prepare('SELECT * FROM guests WHERE phone LIKE ? OR name LIKE ? ORDER BY last_visit DESC LIMIT 200').bind(`%${q}%`, `%${q}%`) : env.DB.prepare('SELECT * FROM guests ORDER BY last_visit DESC LIMIT 200');
        const rows = (await st.all()).results.map((g) => `<tr><td>${esc(g.name)}</td><td>${esc(g.phone)}</td><td class="n">${esc(g.balance)}</td><td class="n">${esc(g.visits)}</td><td>${esc(g.last_visit)}</td><td>${esc(g.birthday)}</td></tr>`).join('') || '<tr><td colspan="6">Гостей пока нет — база заполнится после подключения iikoCard.</td></tr>';
        return html(page('Гости', '/admin/guests', `<h1>Гости</h1><p class="muted">База гостей из iikoCard. Показаны первые 200.</p>
<form method="get" style="max-width:420px;margin-bottom:16px"><input name="q" type="search" value="${esc(q)}" placeholder="Имя или телефон" aria-label="Поиск гостя"></form>
<div class="tbl"><table><thead><tr><th>Гость</th><th>Телефон</th><th>Бонусы</th><th>Визиты</th><th>Последний визит</th><th>День рождения</th></tr></thead><tbody>${rows}</tbody></table></div>`));
      }
      return html(page('Не найдено', '', '<h1>Страница не найдена</h1>'), 404);
    }
    return new Response('Not found', { status: 404 });
  },
};
