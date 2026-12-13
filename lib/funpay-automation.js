import { createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { supabaseRest } from './auth.js';
import { checkFunPayListing, funpay } from './funpay.js';
import { eventClient, numericId, orderLink, publicPresence } from './funpay-events.js';
import { normalizeFunPayTemplate } from './funpay-template.js';

const ACCOUNTS = 'funpay_automation_accounts';
const LOTS = 'funpay_automation_lots';
const EVENTS = 'funpay_automation_events';
const RULES = new Set(['first', 'message', 'unknown', 'paid', 'confirmed', 'refunded', 'review',
  'review1', 'review2', 'review3', 'review4', 'review5']);
const COMMAND = /^![a-zа-яё0-9_][a-zа-яё0-9_-]{0,28}$/u;
const normalize = text => text.trim().normalize('NFC').toLowerCase();
const SKU = /\[HA-([A-F0-9]{12})\]$/;
const CONTROL = new Set(['funpay.automation.status', 'funpay.automation.enable', 'funpay.automation.disable', 'funpay.automation.rule']);
CONTROL.add('funpay.automation.online');
CONTROL.add('funpay.automation.rules');
const defaults = {
  '!help': 'Команды продавца: $commands.',
  '!order': 'Текущий заказ: $order. Статус: $status.'
};
const pollIssues = {
  confirmation: 'Не удалось прочитать подтверждение заказа ',
  credential: 'Не удалось расшифровать серверное подключение FunPay. Обнови его в настройках плагина.',
  seller: 'Фоновая проверка не смогла открыть сессию продавца FunPay.',
  sales: 'Фоновая проверка не смогла прочитать продажи FunPay.',
  chats: 'Фоновая проверка не смогла прочитать чаты FunPay.',
  stock: 'Фоновая проверка не смогла прочитать серверный запас в Supabase.'
};
const failure = (status, message) => Object.assign(Error(message), { status });
function diagnostic(error) {
  const code = error.upstreamStatus || error.status;
  if (Number.isInteger(code)) return ' (HTTP ' + code + ')';
  if (error.name === 'TimeoutError') return ' (истекло время ожидания)';
  if (error instanceof SyntaxError) return ' (вместо JSON пришёл другой ответ)';
  return '';
}

function storageKey() {
  const hex = String(process.env.FUNPAY_AUTOMATION_KEY || '').trim();
  return /^[a-f\d]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
}

function available() {
  return Boolean(storageKey() && String(process.env.FUNPAY_WORKER_SECRET || '').trim().length >= 32);
}

export function sealFunPay(owner, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', storageKey(), nonce);
  cipher.setAAD(Buffer.from(owner));
  return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function openFunPay(owner, sealed) {
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', storageKey(), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(owner));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
}

function rest(table, filters = {}, method = 'GET', data, prefer) {
  const query = new URLSearchParams(filters).toString();
  return supabaseRest('/rest/v1/' + table + (query ? '?' + query : ''),
    { method, timeoutMs: 4000, ...(data === undefined ? {} : { body: JSON.stringify(data) }), ...(prefer ? { headers: { Prefer: prefer } } : {}) });
}

const rpc = (name, args) => rest('rpc/' + name, {}, 'POST', args);
const ownerFilter = owner => ({ owner: 'eq.' + owner });
const now = () => new Date().toISOString();
async function account(owner) {
  return (await rest(ACCOUNTS, ownerFilter(owner)))?.[0];
}

// The seller identity comes exclusively from FunPay. Secondary sessions never
// receive the primary credential, nor can they remove the primary connection.
async function sellerAccount(seller) {
  const [row] = await rest(ACCOUNTS, { seller_id: 'eq.' + seller });
  return row?.seller_id === seller ? row : null;
}

async function resolveProfile(owner, body) {
  if (body.shared !== true) return account(owner);
  const { seller } = await eventClient(body.token);
  const row = await sellerAccount(seller);
  if (!row && body.action !== 'funpay.automation.status') throw failure(409, 'Общее подключение отключено. Заново включи автоматизацию в настройках FunPay.');
  return row;
}

function numbers(items) {
  const lines = typeof items === 'string' && items.length <= 18000
    ? [...new Set(items.split(/\r?\n/).map(line => line.trim()).filter(Boolean))] : [];
  if (!lines.length || lines.length > 200 || lines.some(line => line.length > 900)) {
    throw failure(400, 'Укажи от 1 до 200 позиций выдачи, до 900 символов каждая.');
  }
  return lines;
}

export function managedTitle(title, sku) {
  const value = typeof title === 'string' ? title.trim() : '';
  if (!value || SKU.test(value) || value.length + sku.length + 6 > 120) {
    throw failure(400, 'Сократи название до 102 символов: HarmonyAI добавит к нему уникальный артикул.');
  }
  return value + ' [HA-' + sku + ']';
}

export function matchesDelivery(order, lot) {
  if (order.state !== 'paid' || !lot?.enabled || !lot.offer || order.node !== lot.category) return false;
  if (order.offer) return order.offer === lot.offer;
  return order.title === lot.title && order.title.match(SKU)?.[1] === lot.sku;
}

export function renderFunPayTemplate(template, { order, commands = '', command = '', stars = '', title = order?.displayTitle || order?.title } = {}) {
  const statuses = { paid: 'оплачен', closed: 'закрыт', refunded: 'возврат', partially_refunded: 'частичный возврат', unpaid: 'не оплачен' };
  const values = { order: order ? orderLink(order.id) : 'нет доступного заказа', status: statuses[order?.state] || 'не определён', commands, command, stars };
  values.product = title?.trim().replace(SKU, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const normalized = normalizeFunPayTemplate(template);
  if (!values.product && /\$product(?![\p{L}\d_])/u.test(normalized)) return '';
  return normalized.replace(/\$(order|status|commands|command|stars|product)(?![\p{L}\d_])/gu, (_, key) => values[key]).slice(0, 1700);
}

export function selectReviewReply(order, rules) {
  if (!order.review || !Number.isInteger(order.rating) || order.rating < 1 || order.rating > 5) return '';
  // Never pass the order ID or private buyer data to a public response.
  return renderFunPayTemplate(rules['review' + order.rating] ?? rules.review ?? '', { stars: order.rating, title: order.displayTitle || order.title });
}

export function selectFunPayReply(message, sales, rules, first = false) {
  const [command, arg] = normalize(message.text).split(/\s+/, 2);
  const commands = Object.fromEntries(Object.entries({ ...defaults, ...rules }).filter(([key, value]) => COMMAND.test(key) && value));
  const template = COMMAND.test(command) ? (commands[command] || rules.unknown) :
    (first && rules.first) || rules.message;
  if (!template) return '';
  const own = sales.filter(order => order.buyer === message.buyer && ['paid', 'closed'].includes(order.state));
  const order = command === '!order' && arg ? own.find(item => item.id === arg.replace(/^#/, '').toUpperCase()) :
    own.find(order => order.state === 'paid') || own[0];
  return renderFunPayTemplate(template, { order, command: COMMAND.test(command) ? command : '', commands: Object.keys(commands).sort().join(', ') });
}

function status(row) {
  const dedicated = row && Object.hasOwn(row, 'presence_due');
  const stale = row?.keep_online && (!row.last_heartbeat ||
    Date.now() - Date.parse(row.last_heartbeat) > (dedicated ? 90000 : 150000));
  return {
    available: available(),
    enabled: Boolean(row),
    ready: Boolean(row?.cursor && row.last_poll && Date.now() - Date.parse(row.last_poll) < 180000 && !row.issue),
    lastPoll: row?.last_poll || '',
    repliesSince: row?.cursor?.repliesSince || '',
    online: row?.keep_online === true,
    lastHeartbeat: row?.keep_online ? row.last_heartbeat || '' : '',
    heartbeatIssue: row?.keep_online ? row.heartbeat_issue || (stale
      ? 'Нет свежего подтверждения онлайна. Проверь расписание ' +
        (dedicated ? 'harmonyai-funpay-presence' : 'harmonyai-funpay-worker') + ' в Supabase Cron.' : '') : '',
    presenceSchedule: dedicated ? 'dedicated' : 'sales',
    chatIssue: row?.chat_issue || '',
    issue: row?.issue || '',
    rules: row ? Object.entries({ ...defaults, ...row.rules }).filter(([, value]) => value).map(([name]) => name) : []
  };
}

export function automationAction(action) { return CONTROL.has(action); }

export async function manageAutomation(action, owner, body) {
  if (!available()) {
    if (action === 'funpay.automation.status') return status();
    throw failure(503, 'Серверная автоматизация FunPay ещё не подключена администратором.');
  }
  if (action === 'funpay.automation.disable') {
    if (body.shared !== true) await rest(ACCOUNTS, ownerFilter(owner), 'DELETE');
    return status();
  }
  const row = action === 'funpay.automation.enable' ? null : await resolveProfile(owner, body);
  const shared = Boolean(row && row.owner !== owner);
  if (body.expectedSeller && row?.seller_id !== body.expectedSeller) throw failure(409, 'Серверное подключение изменилось. Повтори запрос.');
  if (row) owner = row.owner;
  if (action === 'funpay.automation.rules') {
    if (!row) throw failure(409, 'Сначала включи серверную автоматизацию FunPay.');
    return { rules: Object.entries({ ...defaults, ...row.rules }).filter(([, reply]) => reply)
      .map(([rule, reply]) => ({ rule, reply })) };
  }
  if (action === 'funpay.automation.status') {
    if (!row) return status();
    if (body.readinessOnly === true) return { ...status(row), shared, seller: row.seller_id };
    const oldReservation = new Date(Date.now() - 120000).toISOString();
    const recent = await rest(EVENTS, { ...ownerFilter(owner),
      or: '(state.in.(check,waiting),and(state.eq.reserved,created_at.lt.' + oldReservation + '))', select: 'event_key,state',
      order: 'created_at.desc', limit: '8' });
    const visibleOnline = row.keep_online ? await publicPresence(row.seller_id).catch(() => null) : null;
    const sent = await rest(EVENTS, { ...ownerFilter(owner), state: 'eq.sent',
      or: '(event_key.like.confirmed:*,event_key.like.review:*)', select: 'event_key,created_at',
      order: 'created_at.desc', limit: '5' });
    return { ...status(row), shared, seller: row.seller_id, visibleOnline,
      sent: sent.map(event => ({ event: event.event_key, at: event.created_at })),
      pending: recent.map(event => ({ event: event.event_key, state: event.state,
        reason: row.cursor?.sendFailures?.[event.event_key] })) };
  }
  if (action === 'funpay.automation.online') {
    if (typeof body.enabled !== 'boolean') throw failure(400, 'Укажи, включить или выключить серверный онлайн.');
    if (!row) throw failure(409, 'Сначала включи серверную автоматизацию в настройках FunPay.');
    if (typeof row.keep_online !== 'boolean') throw failure(503, 'Для онлайна нужна миграция FunPay от 11 декабря 2026.');
    const dedicated = Object.hasOwn(row, 'presence_due');
    const lease = body.enabled && dedicated ? randomUUID() : null;
    if (row.keep_online === body.enabled) {
      if (!body.enabled) return status(row);
      // Repeated clicks must not bypass a rate-limit cooldown.
      if ((dedicated && Date.parse(row.presence_due) > Date.now()) ||
          (row.last_heartbeat && Date.now() - Date.parse(row.last_heartbeat) < 25000)) {
        return { ...status(row), visibleOnline: await publicPresence(row.seller_id).catch(() => null) };
      }
    }
    const [updated] = await rest(ACCOUNTS, { ...ownerFilter(owner), seller_id: 'eq.' + row.seller_id,
      ...(dedicated && body.enabled ? { presence_due: 'eq.' + row.presence_due, keep_online: 'eq.' + row.keep_online } : {}) },
      'PATCH', { keep_online: body.enabled, ...(!body.enabled ? { last_heartbeat: null, heartbeat_issue: null } : {}),
        ...(dedicated ? { presence_lease: lease, presence_due: new Date(Date.now()+25000).toISOString() } : { next_poll: now() }) },
      'return=representation');
    if (updated?.keep_online !== body.enabled) throw failure(409, 'Не удалось сохранить настройку онлайна.');
    if (!body.enabled) return status(updated);
    const checked = await refreshPresence(updated, lease);
    if (!checked) throw failure(409, 'Настройка онлайна изменилась. Проверь текущий статус.');
    return { ...status(checked), visibleOnline: await publicPresence(row.seller_id).catch(() => null) };
  }
  if (action === 'funpay.automation.enable') {
    const client = await eventClient(body.token);
    const existing = await sellerAccount(client.seller);
    if (existing && existing.owner !== owner) return { ...status(existing), shared: true };
    const current = await account(owner);
    if (current && current.seller_id !== client.seller) throw failure(409, 'Сначала отключи прежний аккаунт продавца в настройках.');
    const values = { owner, seller_id: client.seller, credential: sealFunPay(owner, body.token), next_poll: now(), issue: null };
    if (current && Object.hasOwn(current, 'presence_due')) {
      Object.assign(values, { presence_due: now(), presence_lease: null, last_heartbeat: null, heartbeat_issue: null });
    }
    try {
      if (current) await rest(ACCOUNTS, { ...ownerFilter(owner), seller_id: 'eq.' + client.seller }, 'PATCH', values);
      else await rest(ACCOUNTS, {}, 'POST', values);
    } catch (error) {
      if (error.code === '23505') {
        const winner = await sellerAccount(client.seller);
        if (winner) return { ...status(winner), shared: winner.owner !== owner };
        throw failure(409, 'Профиль изменился. Обнови настройки FunPay.');
      }
      throw failure(503, 'Не удалось сохранить серверное подключение FunPay в Supabase. Проверь доступность базы и миграцию автоматизации.');
    }
    return status(await account(owner));
  }
  const name = typeof body.rule === 'string' ? normalize(body.rule) : '';
  if (!RULES.has(name) && !COMMAND.test(name)) throw failure(400, 'Укажи тип автоответа или короткую команду, начинающуюся с !.');
  const reply = typeof body.reply === 'string' ? normalizeFunPayTemplate(body.reply.trim()) : '';
  if (body.remove !== true && (!reply || reply.length > 1500)) throw failure(400, 'Укажи текст ответа до 1500 символов.');
  if (name.startsWith('review') && /\$(?:order|status|commands?)\b/i.test(reply)) throw failure(400, 'Ответ на отзыв публичный. Используй $product и $stars. Ссылку $order можно отправить покупателю после подтверждения.');
  const removed = body.remove === true;
  const saved = await rpc('funpay_set_rule', {
    p_owner: owner, p_name: name, p_body: removed ? (Object.hasOwn(defaults, name) ? '' : null) : reply
  });
  if (!saved) throw failure(409, 'Включи серверную автоматизацию FunPay в настройках плагина.');
  if ((removed && saved[name]) || (!removed && saved[name] !== reply)) {
    throw failure(409, 'Сервер не подтвердил сохранение правила.');
  }
  // A rule receipt is not a status report. Confirmation checks read an
  // individual order's chat, independently of the inbox/bookmarks poll.
  const { ready, issue, chatIssue } = status(row);
  const inbox = COMMAND.test(name) || ['first', 'message', 'unknown'].includes(name);
  const confirmation = chatIssue.startsWith(pollIssues.confirmation);
  return {
    rule: name, removed, ready,
    issue: removed ? '' : issue || (name === 'confirmed' && confirmation ? chatIssue : ''),
    chatIssue: !removed && inbox && !confirmation ? chatIssue : ''
  };
}

export async function automateListing(action, owner, body) {
  if ((body.autoDelivery || body.reuseStock || body.stockFile) && !body.stock?.trim?.()) {
    throw failure(400, 'Не удалось прочитать позиции автовыдачи. Изменения не отправлены.');
  }
  if (body.stock && typeof body.stock === 'string') {
    checkFunPayListing({ description: body.stock });
    if (body.stock.split(/\r?\n/).some(line => line.trim() &&
        [body.title, body.description].some(field => typeof field === 'string' && field.includes(line.trim())))) {
      throw failure(400, 'Позиции выдачи совпали с открытым текстом предложения. Проверь название и описание.');
    }
  }
  if (body.reuseStock === true) body = { ...body, serverDelivery: true };
  if (action === 'funpay.publish' || action === 'funpay.edit') checkFunPayListing(body);
  if (!available()) {
    if (body.serverDelivery === true) throw failure(503, 'Серверная автоматизация FunPay ещё не подключена администратором.');
    return funpay(action, body);
  }
  const publishing = action === 'funpay.publish' && (body.stock !== undefined || body.serverDelivery === true);
  const editing = ['funpay.edit', 'funpay.stock', 'funpay.delete'].includes(action) && numericId(body.offer);
  if (!publishing && !editing) return funpay(action, body);
  const profile = await resolveProfile(owner, body);
  if (body.expectedSeller && profile && body.expectedSeller !== profile.seller_id) throw failure(409, 'Серверное подключение изменилось. Повтори запрос.');
  if (body.serverDelivery === true && !profile) throw failure(409, 'Включи серверную автоматизацию FunPay в настройках плагина.');
  if (!profile) return funpay(action, body);
  owner = profile.owner;
  const token = body.shared === true ? body.token : openFunPay(owner, profile.credential);
  if (body.token && body.token !== token) throw failure(409, 'Ключ браузера отличается от серверного подключения FunPay. Обнови серверное подключение в настройках.');

  if (publishing) {
    const state = status(profile);
    if (!state.ready) throw failure(409, state.issue || 'Серверная выдача ещё не проверила аккаунт. Статус обновится после фонового запуска.');
    const items = numbers(body.stock);
    const reusable = body.reuseStock === true;
    if (reusable && items.length !== 1) throw failure(400, 'Для повторной выдачи укажи один одинаковый материал для всех покупателей.');
    const sku = randomBytes(6).toString('hex').toUpperCase();
    const title = managedTitle(body.title, sku);
    const amount = reusable ? body.amount || '1' : String(items.length);
    if (!reusable && body.amount && String(body.amount) !== amount) throw failure(400, 'Число позиций отличается от указанного количества товара.');
    await rest(LOTS, {}, 'POST', { owner, sku, category: body.node, title, items: items.map(item => sealFunPay(owner, item)), reusable });
    const { stock, ...listing } = body;
    const draft = await funpay('funpay.publish', { ...listing, token, title, amount }, { serverDelivery: true, active: false });
    const target = { ...ownerFilter(owner), sku: 'eq.' + sku };
    try {
      const saved = await rest(LOTS, target, 'PATCH', { offer: draft.offer, enabled: true }, 'return=representation');
      if (!saved?.length) throw Error('Draft was not registered');
      await funpay('funpay.edit', { token, offer: draft.offer }, { serverDelivery: true, active: true });
    } catch {
      throw Object.assign(failure(502, 'FunPay сохранил черновик №' + draft.offer + ', но активация не подтверждена. Проверь этот лот в кабинете перед повтором.'),
        { code: 'FUNPAY_PUBLICATION_UNCONFIRMED' });
    }
    return { ...draft, added: items.length, delivery: 'server', sku, reusable };
  }
  const target = { ...ownerFilter(owner), offer: 'eq.' + body.offer };
  const lot = (await rest(LOTS, target))?.[0];
  if (!lot) {
    if (body.serverDelivery === true) throw failure(409, 'Этот лот не подключён к серверной выдаче HarmonyAI.');
    return funpay(action, body);
  }
  if (action === 'funpay.delete') {
    const deleted = await funpay(action, { ...body, token });
    await rest(LOTS, target, 'PATCH', { enabled: false, items: [] });
    return deleted;
  }
  const { stock, ...changes } = body;
  const update = stock !== undefined ? numbers(stock) : [];
  if (lot.reusable && update.length > 1) throw failure(400, 'Для этого лота можно сохранить один повторно выдаваемый материал.');
  const title = body.title ? managedTitle(body.title, lot.sku) : '';
  if (body.title || body.description || body.price || body.amount) {
    await funpay('funpay.edit', { ...changes, ...(title ? { title } : {}), token }, { serverDelivery: true });
    if (title) await rest(LOTS, target, 'PATCH', { title });
  }
  if (update.length) {
    const saved = await rpc('funpay_stock_add', { p_owner: owner, p_offer: body.offer, p_items: update.map(item => sealFunPay(owner, item)) });
    if (!saved) throw failure(409, 'Не удалось пополнить серверный запас лота.');
  }
  return { offer: body.offer, node: lot.category, ...(update.length ? { added: update.length, delivery: 'server' } : {}) };
}

function workerAuthorized(req) {
  if (!available()) return false;
  const expected = Buffer.from('Bearer ' + process.env.FUNPAY_WORKER_SECRET.trim());
  const supplied = Buffer.from(String(req.headers?.authorization || ''));
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

async function sendOnce(row, event, send, lot, amount = 1) {
  const [claim] = await rpc('funpay_claim_event',
    { p_owner: row.owner, p_lease: row.lease_id, p_event: event, p_sku: lot?.sku ?? null, p_order_amount: amount });
  if (!claim || claim.state !== 'reserved') return;
  const where = { ...ownerFilter(row.owner), event_key: 'eq.' + event, state: 'eq.reserved' };
  try {
    const items = (claim.items || []).map(value => openFunPay(row.owner, value));
    await send(items);
  } catch (error) {
    await rest(EVENTS, where, 'PATCH', { state: 'check' });
    const reason = diagnostic(error) || (error.code === 'REVIEW_NOT_VISIBLE' ? ' (ответ не найден при сверке заказа)' :
      error.code === 'REVIEW_DECLINED' ? ' (ответ отклонён площадкой)' : ' (отправка не подтверждена)');
    row.sendFailures[event] = reason.trim();
    return 'FunPay не подтвердил операцию ' + event + reason + '. Проверь результат в кабинете.';
  }
  await rest(EVENTS, where, 'PATCH', { state: 'sent', items: [] });
}

async function pollStep(stage, run) {
  try {
    return await run();
  } catch (error) {
    throw Object.assign(new Error(pollIssues[stage], { cause: error }), {
      stage, status: error.status, upstreamStatus: error.upstreamStatus
    });
  }
}

// Use a normal signed-in page, its own PHP session and its CSRF token.
// Presence does not depend on the chat route, sales history or API login.
async function presencePing(token, seller) {
  const client = await eventClient(token);
  if (client.seller !== seller) throw failure(401, 'Seller changed');
  try {
    await client.heartbeat({ countersOnly: true });
    return { last_heartbeat: now(), heartbeat_issue: null };
  } catch (error) {
    if (error.upstreamStatus !== 400) throw error;
    // A successful authenticated page view is activity, but a rejected
    // counter request alone is never evidence of a public online badge.
    const visible = await publicPresence(seller).catch(() => null);
    if (visible !== true) throw error;
    return { last_heartbeat: now(), heartbeat_issue: 'Последняя проверка прошла через главную страницу и публичный профиль. Опрос счётчиков вернул HTTP 400.' };
  }
}

async function refreshPresence(row, lease) {
  const patch = lease ? { presence_lease: null } : {};
  try {
    const token = openFunPay(row.owner, row.credential);
    Object.assign(patch, await presencePing(token, row.seller_id));
  } catch (error) {
    const code = error.upstreamStatus || error.status;
    patch.heartbeat_issue = code === 401
      ? 'Обнови серверное подключение FunPay в настройках. Сессия продавца не подтверждена.'
      : 'FunPay не подтвердил опрос для онлайна' + diagnostic(error) + '.';
    if (lease && [401,403,429].includes(code)) {
      patch.presence_due = new Date(Date.now() + (code === 401 ? 900000 : 180000)).toISOString();
    }
  }
  const [saved] = await rest(ACCOUNTS, { ...ownerFilter(row.owner), seller_id: 'eq.' + row.seller_id,
    keep_online: 'eq.true', ...(lease ? { presence_lease: 'eq.' + lease } : {}),
    select: 'seller_id,heartbeat_issue,last_heartbeat,keep_online' }, 'PATCH', patch, 'return=representation');
  return saved && { ...row, ...saved, refreshed: Boolean(patch.last_heartbeat) };
}

export async function pollFunPayAccount(row, deadline) {
  const token = await pollStep('credential', () => openFunPay(row.owner, row.credential));
  const client = await pollStep('seller', () => eventClient(token, true));
  if (row.seller_id !== client.seller) throw failure(401, 'Сессия продавца FunPay изменилась.');
  if (row.keep_online && !Object.hasOwn(row, 'presence_due')) {
    const heartbeat = await client.heartbeat().then(
      () => ({ last_heartbeat: now(), heartbeat_issue: null }),
      async error => {
        const code = error.upstreamStatus || error.status;
        if (code === 400) {
          try { return await presencePing(token, row.seller_id); }
          catch (fallback) { error = fallback; }
        }
        if ([401, 429].includes(error.upstreamStatus || error.status)) throw error;
        return { heartbeat_issue: 'FunPay не подтвердил опрос событий' + diagnostic(error) + '.' };
      });
    await rest(ACCOUNTS, { ...ownerFilter(row.owner), lease_id: 'eq.' + row.lease_id, keep_online: 'eq.true' }, 'PATCH', heartbeat);
  }
  let chatIssue = null;
  const [sales, chats, lots] = await Promise.all([
    pollStep('sales', () => client.sales()), pollStep('chats', () => client.chats()).catch(error => {
      if (error.status === 401 || error.status === 429) throw error;
      const code = error.upstreamStatus || error.status;
      chatIssue = pollIssues.chats + (Number.isInteger(code) ? ' (HTTP ' + code + ')' : '');
      return [];
    }),
    pollStep('stock', () => rest(LOTS, { ...ownerFilter(row.owner), enabled: 'eq.true' }))
  ]);
  const initial = !row.cursor;
  const prior = row.cursor || { chats: {}, orders: {}, latest: 0 };
  row.sendFailures = { ...prior.sendFailures };
  // A pre-upgrade cursor may describe hours-old events or pending retries.
  // Snapshot once after deployment. Later transitions on older purchases count.
  const baseline = !prior.repliesSince;
  const next = { chats: { ...prior.chats }, orders: baseline ? {} : { ...prior.orders }, latest: prior.latest || 0,
    repliesSince: prior.repliesSince || now(),
    salesHead: sales[0]?.id || prior.salesHead || null,
    awaitingBuyer: { ...prior.awaitingBuyer } };
  const rules = row.rules || {};
  let issue;
  let completedSales = 0;
  if (!initial) {
    // A sale may be paid, closed and rated between ticks. Only count the prefix
    // above the previous newest sale. Never replay a historical page on upgrade.
    const boundary = prior.salesHead === null && !Object.keys(prior.orders).length
      ? sales.length : sales.findIndex(order => order.id === prior.salesHead);
    const fresh = new Set(sales.slice(0, Math.max(0, boundary)).map(order => order.id));
    const missingTitle = order => 'Заказ ' + order.id + ' — нет названия товара. Ответ с $product пропущен.';
    for (const order of sales) {
      if (Date.now() >= deadline) break;
      const lot = lots.find(entry => matchesDelivery(order, entry));
      if (lot && (lot.reusable || (Number.isInteger(order.amount) && order.amount >= 1 && order.amount <= 100))) {
        issue = await sendOnce(row, 'delivery:' + order.id, items => {
          const content = items.join('\n');
          if (!content || content.length > 1700) throw Error('Материал выдачи не помещается в сообщение FunPay.');
          return client.send(order.chat, content);
        }, lot, lot.reusable ? 1 : order.amount) || issue;
      }
      const previous = prior.orders[order.id];
      const newSale = !previous && fresh.has(order.id);
      const reviewRule = rules['review' + order.rating] ?? rules.review;
      if (!baseline && reviewRule && order.review && (previous || newSale) && !previous?.review) {
        if (Date.now() >= deadline) break;
        const reply = selectReviewReply(order, rules);
        if (reply) issue = await sendOnce(row, 'review:' + order.id, () => client.review(order, reply)) || issue;
        else issue = missingTitle(order);
      }
      // The buyer's system event can appear later than the closed state.
      let checks = newSale || ['paid', 'unpaid'].includes(previous?.state) ? 3 : previous?.checks || 0;
      if (!baseline && rules.confirmed && checks && order.state === 'closed') {
        if (Date.now() >= deadline) break;
        const confirmed = await client.buyerConfirmed(order).catch(error => {
          if ([401, 429].includes(error.status)) throw error;
          chatIssue = pollIssues.confirmation + order.id + diagnostic(error) + '.';
          return null;
        });
        if (Date.now() >= deadline) break;
        if (confirmed) {
          const text = renderFunPayTemplate(rules.confirmed, { order });
          if (text) issue = await sendOnce(row, 'confirmed:' + order.id, () => client.send(order.chat, text)) || issue;
          else issue = missingTitle(order);
          checks = 0;
        } else if (confirmed === false) checks--;
      } else checks = 0;
      if (rules.paid && order.state === 'paid' && (!previous || previous.state === 'unpaid') && Date.now() < deadline) {
        const text = renderFunPayTemplate(rules.paid, { order });
        if (text) issue = await sendOnce(row, 'paid:' + order.id, () => client.send(order.chat, text)) || issue;
        else issue = missingTitle(order);
      }
      if (rules.refunded && order.state === 'refunded' && previous && previous.state !== 'refunded' && Date.now() < deadline) {
        const text = renderFunPayTemplate(rules.refunded, { order });
        if (text) issue = await sendOnce(row, 'refunded:' + order.id, () => client.send(order.chat, text)) || issue;
        else issue = missingTitle(order);
      }
      delete next.orders[order.id];
      next.orders[order.id] = { state: order.state, review: Boolean((!baseline && previous?.review) || order.review || order.hasReview), ...(checks ? { checks } : {}) };
      completedSales++;
    }
    if (completedSales < sales.length) {
      if (baseline) delete next.repliesSince;
      next.salesHead = prior.salesHead;
      issue ||= 'Не все заказы проверены за один запуск. Проверка продолжится со следующего опроса.';
    }
    if (prior.awaitingChatBaseline && !chatIssue) {
      for (const chat of chats) next.chats[chat.chat] = chat.latest;
      next.latest = Math.max(0, ...chats.map(chat => Number(chat.latest)));
    }
    const changed = prior.awaitingChatBaseline ? [] :
      chats.filter(chat => Number(chat.latest) > Number(prior.chats[chat.chat] || prior.latest)).slice(0, 8);
    if (changed.length && Date.now() < deadline) {
      const messages = await client.messages(changed.map(item => item.chat)).catch(error => {
        chatIssue = pollIssues.chats + diagnostic(error);
        return null;
      });
      for (const chat of changed) {
        if (!messages || Date.now() >= deadline) break;
        const last = Number(prior.chats[chat.chat] || prior.latest);
        const history = messages.filter(message => message.chat === chat.chat);
        const pending = history.filter(message => Number(message.id) > last && Number(message.id) <= Number(chat.latest))
          .sort((a, b) => Number(a.id) - Number(b.id));
        // A system notice can open a conversation before the buyer writes.
        let first = (!prior.chats[chat.chat] || prior.awaitingBuyer?.[chat.chat]) && !history.some(message => Number(message.id) <= last);
        if (first && !pending.length) next.awaitingBuyer[chat.chat] = true;
        else delete next.awaitingBuyer[chat.chat];
        let ordinaryHandled = false;
        let complete = true;
        for (const message of pending) {
          if (Date.now() >= deadline) { complete = false; break; }
          const command = COMMAND.test(normalize(message.text).split(/\s+/, 1)[0]);
          const reply = command || !ordinaryHandled ? selectFunPayReply(message, sales, rules, first) : '';
          const event = first && !command && rules.first ? 'first:' + chat.chat : 'message:' + chat.chat + ':' + message.id;
          if (reply) issue = await sendOnce(row, event, () => client.send(chat.chat, reply)) || issue;
          if (!command) ordinaryHandled = true;
          first = false;
          next.chats[chat.chat] = message.id;
        }
        if (complete) next.chats[chat.chat] = chat.latest;
      }
    }
  } else {
    for (const order of sales) next.orders[order.id] = { state: order.state, review: order.hasReview };
    for (const chat of chats) next.chats[chat.chat] = chat.latest;
    next.latest = Math.max(0, ...chats.map(chat => Number(chat.latest)));
  }
  next.chats = Object.fromEntries(Object.entries(next.chats).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 180));
  for (const id of Object.keys(next.awaitingBuyer)) if (!next.chats[id]) delete next.awaitingBuyer[id];
  if (!Object.keys(next.awaitingBuyer).length) delete next.awaitingBuyer;
  next.orders = Object.fromEntries(Object.entries(next.orders).slice(-140));
  if (Object.keys(row.sendFailures).length) next.sendFailures = Object.fromEntries(Object.entries(row.sendFailures).slice(-20));
  if (chatIssue && (initial || prior.awaitingChatBaseline)) next.awaitingChatBaseline = true;
  return { last_poll: now(), cursor: next, issue: issue || null,
    ...(Object.hasOwn(row, 'chat_issue') ? { chat_issue: chatIssue } : {}) };
}

export async function funpayWorker(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!workerAuthorized(req)) return res.status(403).json({ error: 'Forbidden' });
  const started = Date.now();
  const deadline = started + 39000;
  const lease = randomUUID();
  try {
    if (req.body?.mode === 'presence') {
      const sellers = await rpc('funpay_claim_presence', { p_lease: lease });
      const results = await Promise.allSettled(sellers.map(row => refreshPresence(row, lease)));
      const successful = results.filter(r => r.status === 'fulfilled' && r.value?.refreshed).length;
      return res.status(results.length && !successful ? 503 : 200).json({ checked: results.length, successful });
    }
    if (req.body?.mode) return res.status(400).json({ error: 'Unknown worker mode' });
    const rows = await rpc('funpay_claim_account', { p_lease: lease });
    if (!rows.length) return res.status(200).json({ checked: 0 });
    const results = await Promise.allSettled(rows.map(async row => {
      let update;
      try {
        update = await pollFunPayAccount(row, deadline);
      } catch (error) {
        const upstream = error.upstreamStatus || error.status;
        const http = diagnostic(error.cause || error);
        update = { issue: error.status === 401 && error.stage !== 'stock'
          ? 'Сессия FunPay истекла. Обнови серверное подключение в настройках.'
          : (pollIssues[error.stage] || 'Фоновая проверка FunPay не завершилась.') + http };
        console.warn('FunPay worker check failed', { stage: error.stage || 'processing', status: upstream || null });
      }
      await rest(ACCOUNTS, { ...ownerFilter(row.owner), lease_id: 'eq.' + lease }, 'PATCH', {
        ...update, lease_until: null, lease_id: null, next_poll: new Date(update.last_poll
          ? started + 45000 : Date.now() + 180000).toISOString()
      });
      return Boolean(update.last_poll);
    }));
    if (results.every(r => r.status === 'rejected')) throw Error('Could not persist poll results');
    return res.status(200).json({ checked: rows.length, ok: results.every(r => r.value === true) });
  } catch {
    return res.status(503).json({ error: 'FunPay worker unavailable' });
  }
}
