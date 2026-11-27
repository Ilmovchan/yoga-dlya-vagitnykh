// Сайт (статичні файли) + оплата через WayForPay.
//   POST /api/checkout              → створює замовлення, повертає підписану форму WayForPay
//   POST /pay/wayforpay/return      → WayForPay повертає сюди покупця після оплати
//   POST /api/wayforpay/callback    → WayForPay підтверджує оплату (server-to-server)
//   GET  /api/order/<ref>           → статус замовлення і особисте посилання в групу курсу
//   POST /api/tg/webhook            → Telegram повідомляє, хто увійшов у групу курсу за посиланням; прибирає службові повідомлення
//   POST /api/tg/setup              → реєструє вебхук у Telegram і перевіряє права бота
//   cron щодня                      → видаляє з групи тих, у кого закінчився рік доступу
// Налаштування: vars WFP_MERCHANT, WFP_DOMAIN?, ENV_LABEL?, PRICE?, TG_CHAT_ID?, TG_COURSE_CHAT_ID?,
//   EMAIL_FROM?, EMAIL_REPLY_TO?; secrets WFP_SECRET, TG_BOT_TOKEN?, RESEND_API_KEY?, SITE_LOCK?; KV ORDERS.
import { createHmac } from 'node:crypto';

const PRODUCT = { name: 'Йога для вагітних — онлайн-курс', price: 449, currency: 'UAH' };
const WFP_PAY_URL = 'https://secure.wayforpay.com/pay';
const DAY = 60 * 60 * 24;
const ACCESS_DAYS = 365;
const ORDER_TTL = DAY * (ACCESS_DAYS + 35); // замовлення живе трохи довше за доступ
// сюди стукають WayForPay і Telegram — завжди відкриті
const OPEN_PATHS = ['/pay/wayforpay/return', '/api/wayforpay/callback', '/api/tg/webhook'];

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (env.SITE_LOCK && !OPEN_PATHS.includes(url.pathname)) {
      const locked = siteLock(req, env, url);
      if (locked) return locked;
    }
    if (url.pathname === '/api/checkout' && req.method === 'POST') return checkout(req, env, url);
    if (url.pathname === '/pay/wayforpay/return') return paymentReturn(req, env);
    if (url.pathname === '/api/wayforpay/callback' && req.method === 'POST') return callback(req, env);
    if (url.pathname.startsWith('/api/order/') && req.method === 'GET') return orderStatus(env, url.pathname.slice(11));
    if (url.pathname === '/api/tg/webhook' && req.method === 'POST') return tgWebhook(req, env);
    if (url.pathname === '/api/tg/setup' && req.method === 'POST') return tgSetup(env, url);
    if (/^\/v\/[\w.-]+\.mp4$/.test(url.pathname)) return video(req, env, '/assets/' + url.pathname.slice(3));
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(removeExpired(env));
  }
};

// Поки сайт не запущено, його бачить лише власник: /?access=<SITE_LOCK> ставить cookie на 30 днів,
// решта відвідувачів отримує заглушку.
function siteLock(req, env, url) {
  const token = createHmac('sha256', env.SITE_LOCK).update('site-access').digest('hex');
  if (url.searchParams.get('access') === env.SITE_LOCK) {
    url.searchParams.delete('access');
    return new Response(null, { status: 303, headers: {
      Location: url.pathname + url.search,
      'Set-Cookie': `ec_access=${token}; Max-Age=${60 * 60 * 24 * 30}; Path=/; HttpOnly; Secure; SameSite=Lax`
    } });
  }
  if ((req.headers.get('Cookie') ?? '').split(/;\s*/).includes(`ec_access=${token}`)) return null;
  return new Response(LOCKED_PAGE, { status: 503, headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow'
  } });
}

const LOCKED_PAGE = `<!doctype html><html lang="uk"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Екзотичний спокій</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#f8f2ee;color:#4a2b37;font:18px/1.5 Georgia,serif;text-align:center;padding:16px">
<div><h1 style="font-weight:400;margin:0 0 8px">Екзотичний спокій</h1><p style="margin:0">Сайт скоро відкриється</p></div>`;

// Статичні файли Workers не віддають Range (206), а без нього відео стартує повільно,
// не перемотується, а Safari на iOS може взагалі не відтворити. Тому відео йдуть через /v/<файл>
// (такого шляху серед файлів немає, тож запит гарантовано потрапляє сюди), а шматок вирізаємо самі,
// потоком — без завантаження всього файлу в пам'ять.
async function video(req, env, assetPath) {
  const assetUrl = new URL(assetPath, req.url);
  const res = await env.ASSETS.fetch(assetUrl);
  if (res.status !== 200) return res;
  const headers = new Headers(res.headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  if (req.headers.get('If-None-Match') && req.headers.get('If-None-Match') === res.headers.get('ETag')) {
    res.body?.cancel();
    return new Response(null, { status: 304, headers });
  }
  const size = await assetSize(env, assetUrl, res);
  headers.set('Content-Length', String(size));

  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') ?? '');
  if (!m || (!m[1] && !m[2])) return new Response(req.method === 'HEAD' ? null : res.body, { status: 200, headers });

  let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));   // "bytes=-N" — останні N байт
  let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || start > end) {
    res.body?.cancel();
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  headers.set('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD' || !res.body) return new Response(null, { status: 206, headers });
  return new Response(res.body.pipeThrough(slice(start, end)), { status: 206, headers });
}

// Усередині воркера ASSETS не дає Content-Length, тож розмір рахуємо один раз і запам'ятовуємо
// (ключ включає ETag — після оновлення файлу розмір перерахується).
const sizes = new Map();
async function assetSize(env, assetUrl, res) {
  const key = assetUrl.pathname + (res.headers.get('ETag') ?? '');
  if (!sizes.has(key)) {
    const reader = (await env.ASSETS.fetch(assetUrl)).body.getReader();
    let n = 0;
    for (let r; !(r = await reader.read()).done;) n += r.value.byteLength;
    sizes.set(key, n);
  }
  return sizes.get(key);
}

function slice(start, end) {
  let pos = 0;
  return new TransformStream({
    transform(chunk, ctrl) {
      const from = Math.max(start - pos, 0), to = Math.min(end + 1 - pos, chunk.byteLength);
      if (from < to) ctrl.enqueue(chunk.subarray(from, to));
      pos += chunk.byteLength;
      if (pos > end) ctrl.terminate();
    }
  });
}

const sign = (secret, parts) => createHmac('md5', secret).update(parts.join(';')).digest('hex');
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const clean = (v, max = 100) => String(v ?? '').trim().slice(0, max);

async function checkout(req, env, url) {
  if (!env.WFP_MERCHANT || !env.WFP_SECRET) return json({ error: 'payments_not_configured' }, 503);

  let body;
  try { body = await req.json(); } catch { return json({ error: 'bad_request' }, 400); }
  const name = clean(body.name), email = clean(body.email), telegram = clean(body.telegram);
  if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || telegram.length < 4) return json({ error: 'invalid_fields' }, 400);
  // Курс уже оплачено з цим email чи Telegram — попереджаємо, але даємо оплатити (напр., подарунок)
  if (!body.force && (await Promise.all(paidKeys(email, telegram).map(k => env.ORDERS?.get(k)))).some(Boolean)) {
    return json({ error: 'already_paid' }, 409);
  }

  const orderReference = `EC-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`.toUpperCase();
  const orderDate = Math.floor(Date.now() / 1000);
  const merchantDomainName = env.WFP_DOMAIN || url.hostname;
  const price = Number(env.PRICE) || PRODUCT.price;

  const fields = {
    merchantAccount: env.WFP_MERCHANT,
    merchantAuthType: 'SimpleSignature',
    merchantDomainName,
    orderReference,
    orderDate,
    amount: price,
    currency: PRODUCT.currency,
    productName: [PRODUCT.name],
    productCount: [1],
    productPrice: [price],
    clientFirstName: name,
    clientEmail: email,
    language: 'UA',
    returnUrl: `${url.origin}/pay/wayforpay/return`,
    serviceUrl: `${url.origin}/api/wayforpay/callback`
  };
  fields.merchantSignature = sign(env.WFP_SECRET, [
    fields.merchantAccount, merchantDomainName, orderReference, orderDate, price, PRODUCT.currency,
    ...fields.productName, ...fields.productCount, ...fields.productPrice
  ]);

  await env.ORDERS?.put(orderReference, JSON.stringify({
    orderReference, name, email, telegram, amount: price, currency: PRODUCT.currency,
    status: 'Created', createdAt: new Date().toISOString()
  }), { expirationTtl: ORDER_TTL });

  return json({ action: WFP_PAY_URL, fields });
}

// Підпис відповіді WayForPay (returnUrl і serviceUrl мають однаковий набір полів)
const validResponse = (env, d) => d?.merchantSignature && d.merchantSignature === sign(env.WFP_SECRET, [
  d.merchantAccount, d.orderReference, d.amount, d.currency, d.authCode, d.cardPan, d.transactionStatus, d.reasonCode
]);

const resultOf = status =>
  status === 'Approved' ? 'success' :
  ['Pending', 'InProcessing', 'WaitingAuthComplete', 'Created'].includes(status) ? 'pending' : 'fail';

async function paymentReturn(req, env) {
  let status, ref;
  if (req.method === 'POST') {
    const d = Object.fromEntries(await req.formData());
    if (validResponse(env, d)) status = d.transactionStatus;
    else if (d.orderReference) status = JSON.parse(await env.ORDERS?.get(d.orderReference) ?? 'null')?.status;
    ref = d.orderReference;
  }
  // Номер замовлення лишається в адресі: після оновлення сторінки посилання в групу не зникне
  const order = /^EC-[\w-]+$/.test(ref ?? '') ? `&order=${ref}` : '';
  return Response.redirect(new URL(`/?payment=${resultOf(status)}${order}`, req.url), 303);
}

// Номер замовлення випадковий і відомий лише покупцю, тож віддаємо за ним посилання без логіну
async function orderStatus(env, ref) {
  const order = JSON.parse(await env.ORDERS?.get(ref) ?? 'null');
  if (!order) return json({ error: 'not_found' }, 404);
  const result = resultOf(order.status);
  return json({ result, name: order.name, inviteLink: result === 'success' ? order.inviteLink ?? null : null });
}

async function callback(req, env) {
  // WayForPay шле JSON у тілі; деякі інтеграції отримують його як ключ form-urlencoded
  const raw = await req.text();
  let d;
  try { d = JSON.parse(raw); } catch { try { d = JSON.parse([...new URLSearchParams(raw).keys()][0]); } catch {} }
  if (!env.WFP_SECRET || !validResponse(env, d)) return json({ error: 'bad_signature' }, 400);

  const order = JSON.parse(await env.ORDERS?.get(d.orderReference) ?? 'null') ?? { orderReference: d.orderReference };
  const firstApproval = d.transactionStatus === 'Approved' && !order.paidAt;
  Object.assign(order, { status: d.transactionStatus, reason: d.reason, updatedAt: new Date().toISOString() });
  if (firstApproval) {
    order.paidAt = order.updatedAt;
    order.paymentEmail = d.email; order.paymentPhone = d.phone;
    // Одноразове посилання: за ним увійде лише одна людина, переслати його подрузі марно.
    // Ім'я посилання = номер замовлення — так вебхук дізнається, чий це вступ.
    if (env.TG_COURSE_CHAT_ID) {
      const link = await tg(env, 'createChatInviteLink', { chat_id: env.TG_COURSE_CHAT_ID, name: d.orderReference, member_limit: 1 });
      order.inviteLink = link?.invite_link;
    }
    const keys = paidKeys(order.email ?? d.email, order.telegram);
    const repeat = (await Promise.all(keys.map(k => env.ORDERS?.get(k)))).find(ref => ref && ref !== d.orderReference);
    await Promise.all(keys.map(k => env.ORDERS?.put(k, d.orderReference, { expirationTtl: DAY * ACCESS_DAYS })));
    order.emailSent = await sendInviteEmail(env, order, order.email ?? d.email);
    await notifyTelegram(env, order, d, repeat);
  }
  await env.ORDERS?.put(d.orderReference, JSON.stringify(order), { expirationTtl: ORDER_TTL });

  const time = Math.floor(Date.now() / 1000);
  return json({ orderReference: d.orderReference, status: 'accept', time, signature: sign(env.WFP_SECRET, [d.orderReference, 'accept', time]) });
}

// Ключі «вже оплачено» за email і Telegram (нік без @ і регістру, телефон — лише цифри)
function paidKeys(email, telegram) {
  const tgId = String(telegram ?? '').trim().toLowerCase().replace(/^@/, '').replace(/^\+?[\d\s()-]{7,}$/, p => p.replace(/\D/g, ''));
  return [email && `paid:email:${String(email).trim().toLowerCase()}`, tgId && `paid:tg:${tgId}`].filter(Boolean);
}

async function notifyTelegram(env, order, d, repeat) {
  await sendToAdmins(env, [
    `${env.ENV_LABEL ? `[${env.ENV_LABEL}] ` : ''}💰 Нова оплата — ${d.amount} ${d.currency}`,
    repeat ? `⚠️ Повторна оплата: цей email або Telegram уже оплачував (${repeat}). Можливо, треба повернути кошти.` : null,
    `Ім’я: ${order.name ?? '—'}`,
    `Telegram: ${order.telegram ?? '—'}`,
    `Email: ${order.email ?? d.email ?? '—'}`,
    d.phone ? `Телефон: ${d.phone}` : null,
    `Замовлення: ${d.orderReference}`,
    order.inviteLink ? `Посилання в групу: ${order.inviteLink}` : env.TG_COURSE_CHAT_ID ? '❗️ Не вдалося створити посилання в групу — додайте людину вручну' : null,
    env.RESEND_API_KEY ? (order.emailSent ? '📧 Лист із посиланням надіслано' : '❗️ Лист покупцю не надіслано — перешліть посилання вручну') : null
  ]);
}

const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// Лист покупцю з особистим посиланням — щоб воно не загубилось, якщо закрити сторінку оплати
async function sendInviteEmail(env, order, to) {
  if (!env.RESEND_API_KEY || !to) return false;
  const name = escapeHtml(order.name), link = order.inviteLink;
  const until = new Date(new Date(order.paidAt).getTime() + DAY * 1000 * ACCESS_DAYS).toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' });
  const body = link
    ? `<p>Щоб увійти в закриту Telegram-групу курсу, натисніть кнопку:</p>
<p style="margin:24px 0"><a href="${link}" style="background:#8a5a6e;color:#fff;padding:12px 24px;border-radius:24px;text-decoration:none;display:inline-block">Увійти в групу курсу</a></p>
<p style="font-size:14px;color:#7a6070">Посилання особисте й одноразове: за ним може увійти лише одна людина, тож не пересилайте його. Доступ до курсу — до ${until}.</p>`
    : `<p>Ми додамо вас до закритої Telegram-групи курсу найближчим часом і напишемо в Telegram. Доступ до курсу — рік з дня оплати.</p>`;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.EMAIL_FROM || 'Екзотичний спокій <hello@exoticcalm.com.ua>',
        to: [to],
        reply_to: env.EMAIL_REPLY_TO || undefined,
        subject: `${env.ENV_LABEL ? `[${env.ENV_LABEL}] ` : ''}Ваш доступ до курсу «Йога для вагітних»`,
        html: `<div style="font:16px/1.5 Georgia,serif;color:#4a2b37;max-width:520px">
<p>${name ? `${name}, дякуємо` : 'Дякуємо'} за оплату курсу «Йога для вагітних»!</p>
${body}
<p>Якщо виникнуть питання — просто відповідайте на цей лист.</p>
<p>Екзотичний спокій</p></div>`,
        text: [
          `${order.name ? `${order.name}, дякуємо` : 'Дякуємо'} за оплату курсу «Йога для вагітних»!`,
          link ? `Ваше особисте одноразове посилання в Telegram-групу курсу: ${link}\nНе пересилайте його. Доступ — до ${until}.`
            : 'Ми додамо вас до Telegram-групи курсу найближчим часом. Доступ — рік з дня оплати.',
          'Якщо виникнуть питання — просто відповідайте на цей лист.', 'Екзотичний спокій'
        ].join('\n\n')
      })
    });
    if (!res.ok) console.log('[resend]', res.status, await res.text());
    return res.ok;
  } catch (e) { console.log('[resend error]', e); return false; }
}

async function sendToAdmins(env, lines) {
  const text = lines.filter(Boolean).join('\n');
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) { console.log('[telegram not configured]', text); return; }
  await tg(env, 'sendMessage', { chat_id: env.TG_CHAT_ID, text, link_preview_options: { is_disabled: true } });
}

async function tg(env, method, params) {
  if (!env.TG_BOT_TOKEN) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params)
    });
    const data = await res.json();
    if (!data.ok) console.log(`[telegram ${method}]`, data.description);
    return data.ok ? data.result : null;
  } catch (e) { console.log(`[telegram ${method} error]`, e); return null; }
}

// Telegram підписує запити на вебхук цим ключем — чужі запити відкидаємо
const webhookSecret = env => createHmac('sha256', env.TG_BOT_TOKEN).update('webhook').digest('hex');

async function tgSetup(env, url) {
  if (!env.TG_BOT_TOKEN) return json({ error: 'no_bot_token' }, 503);
  const webhook = await tg(env, 'setWebhook', {
    url: `${url.origin}/api/tg/webhook`, secret_token: webhookSecret(env), allowed_updates: ['chat_member', 'message']
  });
  const bot = await tg(env, 'getMe', {});
  const course = env.TG_COURSE_CHAT_ID && bot && await tg(env, 'getChatMember', { chat_id: env.TG_COURSE_CHAT_ID, user_id: bot.id });
  const admins = env.TG_CHAT_ID && await tg(env, 'getChat', { chat_id: env.TG_CHAT_ID });
  // ?probe=-123,-100123 — які з цих чатів бачить бот (щоб знайти правильний ID групи)
  const probe = {};
  for (const id of (url.searchParams.get('probe') ?? '').split(',').filter(Boolean).slice(0, 6)) {
    probe[id] = (await tg(env, 'getChat', { chat_id: id }))?.title ?? null;
  }
  // ?email=адреса — тестовий лист із фейковим посиланням, щоб перевірити Resend
  const testEmail = url.searchParams.get('email');
  const email = testEmail ? await sendInviteEmail(env, { name: 'Тест', paidAt: new Date().toISOString(), inviteLink: 'https://t.me/+test' }, testEmail) : undefined;
  return json({
    probe, email,
    webhook: Boolean(webhook), bot: bot?.username,
    courseGroup: course ? { status: course.status, canInvite: course.can_invite_users, canBan: course.can_restrict_members, canDelete: course.can_delete_messages } : null,
    paymentsGroup: admins?.title ?? null
  });
}

// Людина увійшла в групу курсу за особистим посиланням → запам'ятовуємо її Telegram-акаунт і дату кінця доступу
async function tgWebhook(req, env) {
  if (!env.TG_BOT_TOKEN || req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== webhookSecret(env)) return new Response('forbidden', { status: 403 });
  const update = await req.json().catch(() => null);
  // Службові «вступив(ла) / вийшов(ла)» у групі курсу прибираємо, щоб не засмічували стрічку
  const msg = update?.message;
  if (msg && String(msg.chat.id) === String(env.TG_COURSE_CHAT_ID) && (msg.new_chat_members || msg.left_chat_member)) {
    await tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
    return json({ ok: true });
  }
  const u = update?.chat_member;
  const ref = u?.invite_link?.name;
  if (!u || String(u.chat.id) !== String(env.TG_COURSE_CHAT_ID) || u.new_chat_member?.status !== 'member' || !/^EC-/.test(ref ?? '')) return json({ ok: true });

  const user = u.new_chat_member.user;
  const order = JSON.parse(await env.ORDERS?.get(ref) ?? 'null');
  if (!order || order.tgUserId) return json({ ok: true });
  const until = new Date(new Date(order.paidAt ?? Date.now()).getTime() + DAY * 1000 * ACCESS_DAYS);
  Object.assign(order, { tgUserId: user.id, tgUsername: user.username ?? null, joinedAt: new Date().toISOString(), accessUntil: until.toISOString() });
  await env.ORDERS?.put(ref, JSON.stringify(order), { expirationTtl: ORDER_TTL });
  await env.ORDERS?.put(`member:${user.id}`, JSON.stringify({ ref, name: order.name, until: order.accessUntil }), { expirationTtl: ORDER_TTL });
  await sendToAdmins(env, [
    `✅ ${order.name ?? 'Покупець'} приєднався до групи курсу`,
    `Telegram: ${user.username ? '@' + user.username : [user.first_name, user.last_name].filter(Boolean).join(' ')}`,
    `Доступ до: ${until.toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' })}`,
    `Замовлення: ${ref}`
  ]);
  return json({ ok: true });
}

// Рік минув → прибираємо з групи (ban+unban = просто вигнати, повернутися зможе після нової оплати)
async function removeExpired(env) {
  if (!env.ORDERS || !env.TG_COURSE_CHAT_ID) return;
  let cursor;
  do {
    const page = await env.ORDERS.list({ prefix: 'member:', cursor });
    for (const { name: key } of page.keys) {
      const m = JSON.parse(await env.ORDERS.get(key) ?? 'null');
      if (!m || new Date(m.until) > new Date()) continue;
      const userId = Number(key.slice(7));
      const removed = await tg(env, 'banChatMember', { chat_id: env.TG_COURSE_CHAT_ID, user_id: userId });
      await tg(env, 'unbanChatMember', { chat_id: env.TG_COURSE_CHAT_ID, user_id: userId, only_if_banned: true });
      if (!removed) continue; // спробуємо завтра
      await env.ORDERS.delete(key);
      await sendToAdmins(env, [`⏳ Рік доступу минув — ${m.name ?? 'покупця'} видалено з групи курсу`, `Замовлення: ${m.ref}`]);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}
