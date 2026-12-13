import { randomBytes } from 'node:crypto';
import { decodeFunPayHtml as decode, funpaySession, sellerPageData } from './funpay.js';

export const orderId = value => /^[A-Z0-9]{5,24}$/.test(String(value || '')) ? String(value) : '';
export const numericId = value => /^[1-9]\d{0,14}$/.test(String(value || '')) ? String(value) : '';
export const orderLink = id => 'https://funpay.com/orders/' + id + '/';
const orderStatus = new Set(['unpaid', 'paid', 'closed', 'refunded', 'partially_refunded']);

function attribute(markup, name) {
  const value = markup.match(new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i'));
  return decode(value?.[1] ?? value?.[2] ?? '');
}

function plain(html) {
  return decode(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')).trim();
}

// Read the public view without seller cookies. Missing markup is not an offline signal.
export async function publicPresence(seller) {
  if (!numericId(seller)) return null;
  const response = await fetch('https://funpay.com/users/' + seller + '/', {
    redirect: 'error', signal: AbortSignal.timeout(4500), cache: 'no-store'
  });
  if (!response.ok) return null;
  const html = await response.text();
  const status = plain(html.match(/<span\b[^>]*class=["'][^"']*\bmedia-user-status\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1]);
  if (/^(онлайн|online)$/iu.test(status)) return true;
  return /^(был|была|заходил|заходила|last seen|offline|офлайн)(?:\s|$)/iu.test(status) ? false : null;
}

export function parseSeller(html) {
  const data = sellerPageData(html) || {};
  const id = numericId(data.userId);
  const csrf = typeof data['csrf-token'] === 'string' ? data['csrf-token'] : '';
  if (!id || !csrf) throw Object.assign(Error('FunPay не подтвердил сессию продавца.'), { status: 401 });
  return { id, csrf };
}

export function parseSaleIds(html, titles = new Map()) {
  const headings = String(html).matchAll(/(<h1\b[^>]*>)([\s\S]*?)<\/h1>/gi);
  if (![...headings].some(([, tag, text]) => attribute(tag, 'class').split(/\s+/).includes('page-header') &&
      /^(?:мои продажи|my sales|мої продажі)(?=\s|$)/iu.test(plain(text).replace(/\s+/g, ' ')))) {
    throw Error('FunPay не вернул список продаж.');
  }
  const ids = new Set();
  for (const {0:tag,index} of String(html).matchAll(/<a\b[^>]*>/gi)) {
    if (!attribute(tag, 'class').split(/\s+/).includes('tc-item')) continue;
    const match = attribute(tag, 'href').match(/^(?:https:\/\/funpay\.com)?\/(?:(?:en|uk)\/)?orders\/([A-Z0-9]{5,24})\/?$/);
    if (!match) continue;
    ids.add(match[1]);
    // Restrict the fallback to the first public description in this sale row.
    const row = html.slice(index + tag.length, index + tag.length + 12000).split(/<\/?a\b/i, 1)[0];
    const desc = row.match(/<div\b[^>]*class=["'][^"']*\border-desc\b[^"']*["'][^>]*>\s*<div\b[^>]*>([\s\S]*?)<\/div>/i)?.[1];
    if (desc && !/<div\b/i.test(desc)) titles.set(match[1], plain(desc));
  }
  return [...ids];
}

function shortTitle(fields) {
  const choices = [];
  for (const [key, field] of Object.entries(fields)) {
    const match = key.match(/^(?:summary|fields\[summary\])(?:\[(ru|en|uk)\])?$/i);
    if (!match && !/^(?:краткое описание|short description|короткий опис)$/iu.test(field?.name || '')) continue;
    const value = field?.value ?? field;
    if (typeof value === 'string') choices.push([match?.[1] || 'ru', value]);
    else for (const lang of ['ru', 'en', 'uk']) if (typeof value?.[lang] === 'string') choices.push([lang, value[lang]]);
  }
  for (const lang of ['ru', 'en', 'uk']) {
    const title = choices.find(([key, text]) => key === lang && text.trim());
    if (title) return title[1].trim();
  }
  return '';
}

export function parseOrder(raw, expectedSeller, expectedId) {
  if (orderId(raw?.order_uid) !== expectedId || numericId(raw.seller?.user_id) !== expectedSeller ||
      !orderStatus.has(raw.status)) return null;
  const buyer = numericId(raw.buyer?.user_id);
  if (!buyer || buyer === expectedSeller) return null;
  const pair = raw.chat?.node_name?.match(/^users-(\d+)-(\d+)$/)?.slice(1);
  if (!pair?.includes(expectedSeller) || !pair.includes(buyer)) return null;
  const fields = raw.type_data?.fields || {};
  const explicitOffer = numericId(raw.offer_id || raw.type_data?.offer_id);
  const node = raw.section?.type_id === 'lot' ? numericId(raw.section?.local_id) : '';
  return {
    id: expectedId, buyer, chat: raw.chat.node_name, state: raw.status, node, offer: explicitOffer,
    title: shortTitle(fields),
    amount: Number(raw.type_data?.amount),
    hasReview: /^[1-5]$/.test(String(raw.review?.rating)),
    review: Boolean(raw.review && [false, 0, '0'].includes(raw.review.hidden) && !raw.review.reply &&
      /^[1-5]$/.test(String(raw.review.rating))),
    rating: Number(raw.review?.rating)
  };
}

function parseChats(html) {
  const chats = [];
  for (const [tag] of String(html || '').matchAll(/<a\b[^>]*>/gi)) {
    if (!attribute(tag, 'class').split(/\s+/).includes('contact-item')) continue;
    const chat = numericId(attribute(tag, 'data-id'));
    const latest = numericId(attribute(tag, 'data-node-msg'));
    if (chat && latest) chats.push({ chat, latest });
  }
  return chats;
}

function parseChatPage(html, sellerId) {
  const data = sellerPageData(html);
  if (numericId(data?.userId) !== sellerId) {
    throw Object.assign(Error('Страница чатов не подтвердила аккаунт продавца.'), { status: 401 });
  }
  const title = plain(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  if (!/(?:чат(?:ы)?|chat(?:s)?)\s*\/\s*funpay$/iu.test(title) &&
      !/\b(?:data-bookmarks-tag|class\s*=\s*["'][^"']*\b(?:contact-list|chat-bookmarks-empty|chat-bookmarks-nonempty)\b)/i.test(html)) {
    throw Error('FunPay вернул страницу без списка чатов.');
  }
  return { chats: parseChats(html), csrf: data['csrf-token'] };
}

// Each worker starts without a cached runner tag. Ask for a fresh snapshot.
function sellerObject(type, seller) {
  return { type, id: Number(seller), tag: randomBytes(5).toString('hex'), data: false };
}

function chatObject(id) {
  return { type: 'chat_node', id, tag: '', data: { node: id, last_message: 0, content: '' } };
}

export function isBuyerConfirmation(message, order) {
  if (message.author !== 0 && message.author !== '0') return false;
  const html = String(message.html || '');
  const text = plain(html).replace(/\s+/g, ' ');
  const links = [...html.matchAll(/<a\b[^>]*>/gi)].map(([tag]) => attribute(tag, 'href'));
  const actor = links.map(href => href.match(/^(?:https:\/\/funpay\.com)?\/(?:(?:en|uk)\/)?users\/(\d+)\/?$/)?.[1]).find(Boolean);
  if (actor && actor !== order.buyer) return false;
  const linked = links.some(href => href.match(/^(?:https:\/\/funpay\.com)?\/(?:(?:en|uk)\/)?orders\/([A-Z0-9]+)\/?$/)?.[1] === order.id);
  const number = text.match(/#([A-Z0-9]+)\b/)?.[1];
  if (number ? number !== order.id : !linked) return false;
  if (/(?:администратор|administrator|автоматически|automatically)/iu.test(text)) return false;
  return (actor || /(?:покупатель|the buyer|покупець)/iu.test(text)) &&
    /(?:подтвердил[а]?\s+(?:успешное\s+)?(?:выполнение\s+)?заказ|підтвердив\s+(?:успішне\s+)?(?:виконання\s+)?замовлення|confirmed\s+(?:that\s+|completion\s+of\s+)?(?:the\s+)?order)/iu.test(text);
}

export async function eventClient(token, worker = false) {
  const request = funpaySession(token);
  let seller;
  if (worker) {
    const account = JSON.parse(await request('/api/account/get'));
    const id = numericId(account.data?.user_id);
    const csrf = account.data?.session?.csrf_token;
    if (account.status !== 'SUCCESS' || !id || account.data.banned || !csrf) {
      throw Object.assign(Error('Сессия FunPay не подтверждена.'), { status: 401 });
    }
    seller = { id, csrf };
  } else seller = parseSeller(await request('/'));
  let chatCsrf = seller.csrf;
  let bookmarks;
  const callback = async (objects, action, referer = '/chat/') => {
    const body = new URLSearchParams({ objects: JSON.stringify(objects), request: action ? JSON.stringify(action) : 'false', csrf_token: chatCsrf });
    const data = JSON.parse(await request('/runner/', { body, referer }));
    if (!Array.isArray(data?.objects) || data.error || data.response?.url || (!action && data.response?.error)) {
      throw Error('FunPay не вернул события чата.');
    }
    return data;
  };
  return {
    seller: seller.id,
    async heartbeat({ countersOnly = false } = {}) {
      // The independent presence tick needs no inbox HTML or chat contents.
      const objects = ['orders_counters', countersOnly ? 'chat_counter' : 'chat_bookmarks']
        .map(type => sellerObject(type, seller.id));
      const result = await callback(objects, null, countersOnly ? '/' : '/chat/');
      const html = result.objects.find(item => item.type === 'chat_bookmarks' && numericId(item.id) === seller.id)?.data?.html;
      if (typeof html === 'string') bookmarks = parseChats(html);
      // This confirms a seller event poll, not the public presence badge.
      if (!result.objects.some(item => item && numericId(item.id) === seller.id &&
          objects.some(obj => obj.type === item.type) && item.data && typeof item.data === 'object')) {
        throw Error('FunPay не подтвердил опрос событий продавца.');
      }
    },
    async sales() {
      const titles = new Map();
      const ids = parseSaleIds(await request('/orders/trade'), titles).slice(0, 40);
      const orders = [];
      for (let i = 0; i < ids.length; i += 10) {
        const batch = ids.slice(i, i + 10);
        const body = JSON.stringify({ order_uids: batch, include: ['details', 'users', 'review'] });
        const reply = JSON.parse(await request('/api/orders/get', { body, referer: '/orders/trade' }));
        if (reply.status !== 'SUCCESS' || !reply.data) throw Error('FunPay не подтвердил детали заказов.');
        for (const id of batch) {
          const order = parseOrder(reply.data[id], seller.id, id);
          if (order) {
            // HTML is for display only, never for matching inventory.
            order.displayTitle = order.title || titles.get(id) || '';
            orders.push(order);
          }
        }
      }
      if (ids.length && !orders.length) throw Error('Нет подтверждённых данных о продажах.');
      return orders;
    },
    async chats() {
      if (bookmarks) return bookmarks;
      let html;
      try {
        html = await request('/chat/', { chatRedirects: 2 });
      } catch (error) {
        if (error.upstreamStatus !== 400) throw error;
        // The chat page can be unavailable while the site's bookmark feed works.
        // Never retry a write, and never treat missing HTML as an empty inbox.
        const result = await callback([sellerObject('chat_bookmarks', seller.id)], null, '/');
        const list = result.objects.find(item => item?.type === 'chat_bookmarks' && numericId(item.id) === seller.id)?.data?.html;
        if (typeof list !== 'string') throw error;
        return parseChats(list);
      }
      const page = parseChatPage(html, seller.id);
      if (typeof page.csrf === 'string' && page.csrf) chatCsrf = page.csrf;
      return page.chats;
    },
    async messages(chats) {
      const result = await callback(chats.map(chat => chatObject(Number(chat))));
      return result.objects.flatMap(object => {
        if (object.type !== 'chat_node' || !object.data?.node || object.data.node.silent) return [];
        const chat = numericId(object.data.node.id);
        const ids = object.data.node.name?.match(/^users-(\d+)-(\d+)$/)?.slice(1);
        if (!chats.includes(chat) || !ids?.includes(seller.id)) return [];
        const buyer = ids.find(id => id !== seller.id);
        if (!numericId(buyer)) return [];
        return (object.data.messages || []).flatMap(raw => {
          const id = numericId(raw.id);
          if (!id || numericId(raw.author) !== buyer) return [];
          const content = String(raw.html || '');
          if (/chat-msg-author-label|chat-img-link/.test(content)) return [];
          const text = plain(content.match(/<div\b[^>]*class=["'][^"']*\bchat-msg-text\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1]);
          return text ? [{ id, chat, buyer, text }] : [];
        });
      });
    },
    async send(chat, text) {
      if (!numericId(chat) && !/^users-[1-9]\d*-[1-9]\d*$/.test(chat)) throw Error('Неизвестный чат FunPay.');
      const target = numericId(chat) ? Number(chat) : chat;
      const data = await callback([chatObject(target)], { action: 'chat_message', data: { node: target, last_message: 0, content: text } });
      if (!data.response || data.response.error) throw Error('FunPay не подтвердил отправку сообщения.');
    },
    async buyerConfirmed(order) {
      const data = await callback([chatObject(order.chat)]);
      const node = data.objects.find(item => item.type === 'chat_node' && item.data?.node?.name === order.chat)?.data;
      if (!Array.isArray(node?.messages)) throw Error('Нет истории заказа.');
      return node.messages.some(message => isBuyerConfirmation(message, order));
    },
    async review(order, text) {
      const id = order.id;
      if (!orderId(id)) throw Error('Неизвестный заказ.');
      const body = new URLSearchParams({ authorId: seller.id, text, rating: '', csrf_token: chatCsrf, orderId: id });
      const response = JSON.parse(await request('/orders/review', { body, referer: '/orders/' + id + '/' }));
      if (response.error) throw Object.assign(Error('FunPay отклонил ответ на отзыв.'), {code:'REVIEW_DECLINED'});
      const result = JSON.parse(await request('/api/orders/get', {
        body: JSON.stringify({ order_uids: [id], include: ['details', 'users', 'review'] }), referer: '/orders/' + id + '/'
      }));
      const raw = result.data?.[id];
      if (result.status !== 'SUCCESS' || parseOrder(raw, seller.id, id)?.buyer !== order.buyer ||
          raw.review?.reply?.trim() !== text.trim()) throw Object.assign(Error('Ответ не виден в заказе.'), {code:'REVIEW_NOT_VISIBLE'});
    }
  };
}
