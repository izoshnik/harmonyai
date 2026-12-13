import assert from 'node:assert/strict';
import test from 'node:test';
import { automateListing, funpayWorker, managedTitle, matchesDelivery, openFunPay, pollFunPayAccount, renderFunPayTemplate, sealFunPay, selectFunPayReply } from '../lib/funpay-automation.js';
import { parseOrder, parseSaleIds, publicPresence } from '../lib/funpay-events.js';
import { manageAutomation, selectReviewReply } from '../lib/funpay-automation.js';

test('public replies use exact star rating, fallback and exclude hidden or answered reviews', () => {
  const rules = { review: 'Оценка $stars' };
  for (let rating = 1; rating <= 5; rating++) {
    const order = review => parseOrder({ ...providerOrder, review: { hidden: false, rating, ...review } }, '8', 'HAG0022');
    assert.equal(selectReviewReply(order(), rules), 'Оценка ' + rating);
    rules['review' + rating] = 'Спасибо за $stars!';
    assert.equal(selectReviewReply(order(), rules), 'Спасибо за ' + rating + '!');
    for (const invalid of [{hidden:true}, {reply:'Уже ответили'}, {rating:0}, {rating:2.5}]) {
      assert.equal(selectReviewReply(order(invalid), rules), '');
    }
  }
});

test('Russian commands, first contact, unknown command and buyer-specific order lookup', () => {
  const rules = { first:'Привет!', message:'На связи', unknown:'Нет $command', '!мой-заказ':'Доступно: $commands' };
  const orders = [{buyer:'19', id:'ABC01', state:'paid'}, {buyer:'19', id:'DEF02', state:'closed'}, {buyer:'20', id:'GHI03', state:'paid'}];
  const reply = (text, first=false) => selectFunPayReply({text,buyer:'19'}, orders, rules, first);
  assert.equal(reply('Здравствуйте', true), 'Привет!');
  assert.equal(reply('Здравствуйте'), 'На связи');
  assert.match(reply('  !МОЙ-Заказ  ', true), /!мой-заказ/);
  assert.equal(reply('!несуществующая'), 'Нет !несуществующая');
  assert.match(reply('!order #def02'), /DEF02/);
  assert.doesNotMatch(reply('!order GHI03'), /ABC01|GHI03/);
});

const owner = 'bb29ede0-8c36-4c4b-8cad-efbedca35d58';
const session = () => Response.json({status:'SUCCESS', data:{user_id:8, session:{csrf_token:'csrf'}}});

test('one seller has a single automation owner even with two verified sessions and a concurrent enable', async t => {
  for (const [k,v] of Object.entries({ FUNPAY_AUTOMATION_KEY:'3'.repeat(64), FUNPAY_WORKER_SECRET:'4'.repeat(64),
    SUPABASE_URL:'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY:'test' })) {
    const before = process.env[k];
    t.after(() => { if (before === undefined) delete process.env[k]; else process.env[k] = before; });
    process.env[k] = v;
  }
  const member = 'secondary-user';
  const row = { owner, seller_id:'8', credential:sealFunPay(owner, 'primary-token'), keep_online:false };
  let race = false, writes = 0, primaryPings = 0;
  const token = 'secondary-token';
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'funpay.com') {
      if (url.pathname === '/users/8/') return new Response('<span class="media-user-status">Онлайн</span>');
      if (options.headers.Cookie.includes('primary-token')) {
        if (url.pathname === '/runner/') {
          primaryPings++;
          return Response.json({objects:[{type:'chat_counter',id:8,data:{counter:0}}]});
        }
        return new Response(`<body data-app-data='{"userId":8,"csrf-token":"csrf"}'>`);
      }
      const seller = options.headers.Cookie.includes(token) ? 8 : 9;
      return new Response(`<body data-app-data='{"userId":${seller},"csrf-token":"csrf"}'>`);
    }
    if (url.pathname.endsWith('/rpc/funpay_set_rule')) {
      const {p_owner,p_name,p_body} = JSON.parse(options.body);
      assert.equal(p_owner, owner);
      row.rules ||= {};
      if (p_body === null) delete row.rules[p_name];
      else row.rules[p_name] = p_body;
      return Response.json(row.rules);
    }
    if (options.method === 'POST' && race) {
      race = false;
      return Response.json({code:'23505'}, {status:409});
    }
    if (options.method === 'GET') {
      const match = url.searchParams.get('seller_id') === 'eq.8' && !race;
      return Response.json(match ? [row] : []);
    }
    assert.equal(options.method, 'PATCH');
    assert.equal(url.searchParams.get('owner'), 'eq.' + owner);
    writes++;
    Object.assign(row, JSON.parse(options.body));
    return Response.json([row]);
  });
  const enable = () => manageAutomation('funpay.automation.enable', member, {token});
  const linked = await enable();
  assert.equal(linked.shared,true);
  const save = args => manageAutomation('funpay.automation.rule', member, {shared:true, token, ...args});
  const list = async () => (await manageAutomation('funpay.automation.rules', member, {shared:true, token})).rules;
  Object.assign(row, { cursor:{}, last_poll:new Date().toISOString(), keep_online:true,
    chat_issue:'Фоновая проверка не смогла прочитать чаты FunPay. (HTTP 400)',
    heartbeat_issue:'Опрос счётчиков вернул HTTP 400.' });
  const confirmation = await save({rule:'confirmed',reply:'Спасибо! $order'});
  assert.equal(confirmation.ready, true);
  assert.doesNotMatch(JSON.stringify(confirmation), /400/);
  const status = await manageAutomation('funpay.automation.status', member, {shared:true,token,readinessOnly:true});
  assert.equal(status.heartbeatIssue, row.heartbeat_issue);
  assert.equal(status.chatIssue, row.chat_issue);
  assert.equal((await save({rule:'!цена',reply:'100'})).chatIssue, row.chat_issue);
  row.chat_issue = 'Не удалось прочитать подтверждение заказа TEST0001 (HTTP 400).';
  assert.equal((await save({rule:'confirmed',reply:'Спасибо! $order'})).issue, row.chat_issue);
  assert.doesNotMatch(JSON.stringify(await save({rule:'confirmed',remove:true})), /400/);
  Object.assign(row, { keep_online:false, chat_issue:null, heartbeat_issue:null });
  await save({rule:'!ЦЕНА',reply:'100'});
  await save({rule:'!цена',reply:'200'});
  await save({rule:'review5',reply:'Спасибо за $stars!'});
  assert.deepEqual((await list()).slice(-2), [{rule:'!цена',reply:'200'}, {rule:'review5',reply:'Спасибо за $stars!'}]);
  await assert.rejects(save({rule:'review1',reply:'$order'}), /публичный/);
  await assert.rejects(save({rule:'review2',reply:'*ссылка на заказ*'}), /публичный/);
  await save({rule:'!цена',remove:true});
  assert.equal((await list()).some(r => r.rule === '!цена'), false);
  assert.doesNotMatch(JSON.stringify(linked), /token|credential|owner/);
  race = true;
  assert.equal((await enable()).shared,true);
  assert.equal(writes,0);
  const toggle = key => manageAutomation('funpay.automation.online', member,
    { shared:true, owner, seller_id:'8', token:key, enabled:true });
  await assert.rejects(toggle('wrong-token'), { status:409 });
  assert.equal(writes,0);
  const activation = await toggle(token);
  assert.equal(activation.visibleOnline,true);
  assert.ok(activation.lastHeartbeat);
  assert.equal(primaryPings,1);
  assert.equal(row.keep_online,true);
  await manageAutomation('funpay.automation.disable', member, {shared:true});
  assert.equal(writes,2); // opt-in and its first recorded heartbeat
  assert.equal(openFunPay(owner,row.credential),'primary-token');
});

test('public badge requires independent evidence without seller credentials', async t => {
  let html = '<span class="media-user-status">Онлайн</span>';
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://funpay.com/users/8/');
    assert.equal(opts.headers, undefined);
    return new Response(html);
  });
  assert.equal(await publicPresence('8'), true);
  html = '<span class="media-user-status">Был вчера</span>';
  assert.equal(await publicPresence('8'), false);
  html = '<div>Online</div>';
  assert.equal(await publicPresence('8'), null);
});

test('server online is opt-in, scoped to the owner, and does not disable order polling when switched off', async t => {
  const env = { FUNPAY_AUTOMATION_KEY: '1'.repeat(64), FUNPAY_WORKER_SECRET: '2'.repeat(64),
    SUPABASE_URL: 'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test' };
  for (const [k,v] of Object.entries(env)) {
    const before = process.env[k];
    t.after(() => { if (before === undefined) delete process.env[k]; else process.env[k] = before; });
    process.env[k] = v;
  }
  const row = { owner, seller_id: '8', lease_id: 'lease', credential: sealFunPay(owner, 'test-key-worker'), keep_online: false };
  let beats = 0, sales = 0;
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'supabase.invalid') {
      assert.equal(url.searchParams.get('owner'), 'eq.' + owner);
      if (url.pathname.endsWith('_lots')) return Response.json([]);
      if (options.method === 'PATCH') Object.assign(row, JSON.parse(options.body));
      return Response.json([row]);
    }
    if (url.pathname === '/api/account/get') return session();
    if (url.pathname === '/runner/') {
      beats++;
      const objects = JSON.parse(options.body.get('objects'));
      assert.deepEqual(objects.map(o => o.type), ['orders_counters', beats===1 ? 'chat_counter' : 'chat_bookmarks']);
      assert.equal(objects[0].id, 8);
      assert.equal(options.body.get('request'), 'false');
      return Response.json({ objects: [{ type: 'orders_counters', id: 8, data: beats === 1 ? {} : false }] });
    }
    if (url.pathname === '/orders/trade') {
      sales++;
      return new Response('<h1 class="page-header">Мои продажи</h1>');
    }
    return new Response('<title>Чат / FunPay</title><body data-app-data=\'{"userId":8,"csrf-token":"csrf"}\'>');
  });
  const toggle = enabled => manageAutomation('funpay.automation.online', owner, { enabled, owner: 'ignored' });
  await assert.rejects(toggle('false'), { status: 400 });
  const poll = () => pollFunPayAccount(row, Date.now() + 5000);
  await poll();
  assert.equal(beats, 0);
  assert.equal((await toggle(true)).online, true);
  assert.equal(beats,1);
  assert.ok(row.last_heartbeat);
  await poll();
  assert.ok(row.last_heartbeat);
  await poll();
  assert.match(row.heartbeat_issue, /не подтвердил/);
  assert.equal((await toggle(false)).online, false);
  await poll();
  assert.equal(beats, 3);
  assert.equal(sales, 4);
  assert.equal(row.last_heartbeat, null);
});
const sku = '01ABCDEF2345';
const title = managedTitle('Шаблон заметок', sku);
const offer = { sku, enabled: true, offer: '800', category: '2456', title };
const providerOrder = {
  order_uid: 'HAG0022', seller: { user_id: 8 }, buyer: { user_id: 19 }, status: 'paid',
  section: { type_id: 'lot', local_id: 2456 }, chat: { node_name: 'users-8-19' },
  type_data: { amount: 1, fields: { summary: { name: 'Краткое описание', value: title } } }
};

test('delivery checks the authenticated seller, buyer chat, paid state and exact listing identifier or title', () => {
  const order = parseOrder(providerOrder, '8', 'HAG0022');
  assert.ok(matchesDelivery(order, offer));
  assert.equal(matchesDelivery({ ...order, title: 'Похожий ' + title }, offer), false);
  assert.equal(matchesDelivery({ ...order, state: 'refunded' }, offer), false);
  assert.equal(matchesDelivery({ ...order, offer: '801' }, offer), false);
  assert.equal(matchesDelivery({ ...order, node: '2455' }, offer), false);
  assert.equal(matchesDelivery({ ...order, title: '', offer: '800' }, offer), true);
  assert.equal(parseOrder(providerOrder, '7', 'HAG0022'), null);
  assert.equal(parseOrder({ ...providerOrder, chat: { node_name: 'users-8-20' } }, '8', 'HAG0022'), null);
});

test('order variables remove internal SKU and do not recursively expand the product name', () => {
  const order = parseOrder(providerOrder, '8', 'HAG0022');
  assert.equal(renderFunPayTemplate('«*Название товара из описания*» — *ссылка', {order}),
    '«Шаблон заметок» — https://funpay.com/orders/HAG0022/');
  assert.equal(renderFunPayTemplate('$product', {order:{...order,title:'Курс $order'}}), 'Курс $order');
  assert.equal(renderFunPayTemplate('$product', {order:{...order,title:''}}), '');
  assert.equal(selectReviewReply({...order, review:true, rating:5}, {review5:'«$product» — $stars'}), '«Шаблон заметок» — 5');
});

test('only the buyer’s own order can be expanded into a reply, and command takes precedence', () => {
  const order = parseOrder(providerOrder, '8', 'HAG0022');
  assert.match(selectFunPayReply({ buyer: '19', text: '!order' }, [order], { message: 'Шаблон' }), /orders\/HAG0022\/.*оплачен/);
  assert.doesNotMatch(selectFunPayReply({ buyer: '20', text: '!order' }, [order], {}), /HAG0022/);
  assert.equal(selectFunPayReply({ buyer: '19', text: 'Привет' }, [order], { message: 'Добрый день' }), 'Добрый день');
  assert.equal(selectFunPayReply({ buyer: '19', text: '!help' }, [order], { '!help': '' }), '');
  assert.match(renderFunPayTemplate('Отзыв на заказ $order', { order }), /https:\/\/funpay\.com\/orders\/HAG0022/);
  assert.throws(() => parseSaleIds('<h1>Вход</h1>'), /не вернул список/);
  assert.deepEqual(parseSaleIds('<h1 class="page-header page-header-no-hr"><span>Мои продажи</span></h1>'), []);
});

test('the worker verifies the chat page, follows its canonical redirect and reports HTTP failures', async t => {
  const values = {
    FUNPAY_AUTOMATION_KEY: '1'.repeat(64), FUNPAY_WORKER_SECRET: '2'.repeat(64),
    SUPABASE_URL: 'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test'
  };
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const seller = '<body data-app-data="{&quot;userId&quot;:8,&quot;csrf-token&quot;:&quot;csrf&quot;}">';
  const row = { owner, seller_id: '8', credential: sealFunPay(owner, 'test-key-worker'), rules: {}, cursor: null, chat_issue: null };
  let chatPage = 'forbidden';
  let saved;
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'supabase.invalid') {
      if (url.pathname.endsWith('/rpc/funpay_claim_account')) return Response.json([row]);
      if (url.pathname.endsWith('/funpay_automation_lots')) return Response.json([]);
      assert.ok(url.pathname.endsWith('/funpay_automation_accounts'));
      assert.equal(options.method, 'PATCH');
      saved = JSON.parse(options.body);
      return new Response(null, { status: 204 });
    }
    assert.equal(url.origin, 'https://funpay.com');
    if (url.pathname === '/api/account/get') return session();
    if (url.pathname === '/orders/trade') return new Response('<h1 class="page-header"><span>Мои продажи</span></h1>');
    if (url.pathname === '/chat/') {
      if (chatPage === 'forbidden') return new Response('Запрещено', { status: 403 });
      if (chatPage === 'wrong-seller') return new Response('<title>Чат / FunPay</title>' + seller.replace(':8,', ':9,'));
      return new Response(null, { status: 302, headers: { location: '/en/chat/', 'set-cookie': 'PHPSESSID=chat-session; Path=/' } });
    }
    assert.equal(url.pathname, '/en/chat/');
    assert.equal(options.method, 'GET');
    assert.match(options.headers.Cookie, /PHPSESSID=chat-session/);
    return new Response('<title>Chat / FunPay</title>' + seller + '<div class="chat-bookmarks-empty"></div>');
  });
  const req = { method: 'POST', headers: { authorization: 'Bearer ' + values.FUNPAY_WORKER_SECRET } };
  const res = { setHeader() {}, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
  await funpayWorker(req, res);
  assert.deepEqual(res.body, { checked: 1, ok: true });
  assert.match(saved.chat_issue, /прочитать чаты.*HTTP 403/);
  assert.equal(saved.issue, null);
  assert.equal(saved.cursor.awaitingChatBaseline, true);
  assert.ok(saved.last_poll);
  chatPage = 'wrong-seller';
  await funpayWorker(req, res);
  assert.deepEqual(res.body, { checked: 1, ok: false });
  assert.match(saved.issue, /Сессия FunPay истекла/);
  assert.equal(saved.last_poll, undefined);
  chatPage = 'redirect';
  await funpayWorker(req, res);
  assert.deepEqual(res.body, { checked: 1, ok: true });
  assert.ok(Number.isFinite(Date.parse(saved.last_poll)));
  assert.equal(saved.issue, null);
  assert.ok(Number.isFinite(Date.parse(saved.cursor.repliesSince)));
  assert.deepEqual(saved.cursor, { chats: {}, orders: {}, latest: 0, salesHead:null, repliesSince:saved.cursor.repliesSince });
});

test('worker delivers once, handles incoming commands, and sends confirmation and review replies from verified events', async t => {
  const saved = { key: process.env.FUNPAY_AUTOMATION_KEY, url: process.env.SUPABASE_URL, db: process.env.SUPABASE_SERVICE_ROLE_KEY };
  process.env.FUNPAY_AUTOMATION_KEY = '2'.repeat(64);
  process.env.SUPABASE_URL = 'https://supabase.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
  t.after(() => {
    for (const [name, value] of Object.entries({ FUNPAY_AUTOMATION_KEY: saved.key, SUPABASE_URL: saved.url, SUPABASE_SERVICE_ROLE_KEY: saved.db })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const token = 'test_funpay_cookie';
  const encrypted = sealFunPay(owner, 'example-stock');
  assert.throws(() => openFunPay('other', encrypted));
  const row = { owner, seller_id: '8', credential: sealFunPay(owner, token), lease_id: 'lease',
    cursor: null, rules: { message: 'Здравствуйте!', confirmed: 'Спасибо за подтверждение «$product»! Оставьте отзыв на заказ *ссылка', review: 'Спасибо за отзыв о «$product»!' } };
  let buyerConfirmed = false;
  const taken = new Set();
  const sent = [];
  const reviews = [];
  let state = 'paid';
  let chatMessage = 10;
  let batch;
  const review = { text: 'Всё отлично', rating: 5, reply: '', hidden: false };
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'supabase.invalid') {
      if (url.pathname.endsWith('/funpay_automation_lots')) return Response.json([offer]);
      if (url.pathname.endsWith('/rpc/funpay_claim_event')) {
        const event = JSON.parse(options.body);
        if (taken.has(event.p_event)) return Response.json([]);
        taken.add(event.p_event);
        return Response.json([{ state: 'reserved', items: event.p_sku ? [encrypted] : [] }]);
      }
      if (url.pathname.endsWith('/funpay_automation_events')) return new Response(null, { status: 204 });
      assert.fail('unexpected DB call ' + url.pathname);
    }
    assert.equal(url.origin, 'https://funpay.com');
    assert.equal(options.headers.Cookie, 'golden_key=' + token);
    if (url.pathname === '/api/account/get') return session();
    if (url.pathname === '/chat/') return new Response('<title>Чат / FunPay</title>' +
      '<body data-app-data="{&quot;userId&quot;:8,&quot;csrf-token&quot;:&quot;page-csrf&quot;}">' +
      '<div class="contact-list"><a class="contact-item" data-id="33" data-node-msg="' + chatMessage + '"></a></div>');
    if (url.pathname === '/orders/trade') return new Response('<h1 class="page-header">Мои продажи</h1><a class="tc-item" href="/orders/HAG0022/">');
    if (url.pathname === '/api/orders/get') return Response.json({ status: 'SUCCESS', data: {
      HAG0022: { ...providerOrder, status: state, ...(state === 'closed' ? { review } : {}) }
    } });
    if (url.pathname === '/orders/review') {
      reviews.push(options.body.get('text'));
      review.reply = reviews.at(-1);
      assert.equal(options.body.get('orderId'), 'HAG0022');
      return Response.json({ content: 'saved' });
    }
    assert.equal(url.pathname, '/runner/');
    assert.equal(options.body.get('csrf_token'), 'page-csrf');
    const objects = JSON.parse(options.body.get('objects'));
    const request = JSON.parse(options.body.get('request'));
    if (request) {
      sent.push(request.data.content);
      return Response.json({ objects: [], response: { accepted: true } });
    }
    return Response.json({ objects: [{ type: 'chat_node', data: { node: { name: 'users-8-19', id: 33, silent: false }, messages: [
      ...(batch || [{ author: 19, id: chatMessage, html: '<div class="chat-msg-text">!order</div>' }]),
      { author: 8, id: chatMessage, html: '<div class="chat-msg-text">my own reply</div>' },
      ...(buyerConfirmed ? [{ author: 0, id: 12, html: '<a href="/users/19/">Покупатель</a> подтвердил заказ <a href="/orders/HAG0022/">#HAG0022</a>' }] : [])
    ] } }] });
  });
  row.cursor = (await pollFunPayAccount(row, Date.now() + 6000)).cursor;
  assert.deepEqual(sent, []);
  chatMessage = 11;
  row.cursor = (await pollFunPayAccount(row, Date.now() + 6000)).cursor;
  assert.equal(sent[0], 'example-stock');
  assert.match(sent[1], /HAG0022/);
  await pollFunPayAccount(row, Date.now() + 6000);
  assert.equal(sent.length, 2);
  state = 'closed';
  row.cursor = (await pollFunPayAccount(row, Date.now() + 6000)).cursor;
  assert.equal(sent.length, 2);
  assert.deepEqual(reviews, ['Спасибо за отзыв о «Шаблон заметок»!']);
  buyerConfirmed = true;
  row.cursor = (await pollFunPayAccount(row, Date.now()+6000)).cursor;
  assert.equal(sent[2], 'Спасибо за подтверждение «Шаблон заметок»! Оставьте отзыв на заказ https://funpay.com/orders/HAG0022/');
  assert.equal(reviews.length, 1);
  row.rules.first = 'Добро пожаловать';
  row.rules['!цена'] = '100 рублей';
  row.cursor.chats = {};
  chatMessage = 14;
  batch = ['Привет','!ЦЕНА','!help','Алло'].map((text,i) => ({
    author:19, id:11+i, html:'<div class="chat-msg-text">' + text + '</div>'
  })).reverse();
  row.cursor = (await pollFunPayAccount(row, Date.now()+6000)).cursor;
  assert.deepEqual(sent.slice(3), ['Добро пожаловать','100 рублей','Команды продавца: !help, !order, !цена.']);
  chatMessage++;
  batch.push({author:19,id:15,html:'<div class="chat-msg-text">Привет</div>'});
  await pollFunPayAccount(row, Date.now()+6000);
  assert.equal(sent.at(-1), 'Здравствуйте!');
});

test('server delivery links a disabled draft to encrypted stock before activation without native delivery fields', async t => {
  const values = {
    FUNPAY_AUTOMATION_KEY: '3'.repeat(64), FUNPAY_WORKER_SECRET: '4'.repeat(64),
    SUPABASE_URL: 'https://supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test'
  };
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const token = 'seller_test_cookie';
  const profile = { owner, credential: sealFunPay(owner, token), cursor: {}, last_poll: new Date().toISOString() };
  const writes = [];
  let stored;
  let active = false;
  let lookups = 0;
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'supabase.invalid') {
      if (url.pathname.endsWith('/funpay_automation_accounts')) return Response.json([profile]);
      assert.ok(url.pathname.endsWith('/funpay_automation_lots'));
      stored = { ...stored, ...JSON.parse(options.body) };
      writes.push(options.method === 'POST' ? 'reserve' : 'bind');
      assert.deepEqual(stored.items.map(item => openFunPay(owner, item)), ['sample-template']);
      return Response.json([stored]);
    }
    assert.equal(url.host, 'funpay.com');
    if (url.pathname === '/') return new Response("<body data-app-data='{&quot;userId&quot;:8,&quot;csrf-token&quot;:&quot;session-csrf&quot;}'>",
      { headers: { 'set-cookie': 'PHPSESSID=server-session; Path=/' } });
    if (url.pathname === '/lots/2456/trade') {
      writes.push('lookup');
      if (++lookups === 1) return new Response('<div class="user-link-name">QA</div>');
      return new Response('<div class="user-link-name">QA</div><a class="tc-item warning" data-offer="811">' +
        '<div class="tc-desc-text">' + stored.title + '</div></a>');
    }
    if (url.pathname === '/lots/offerEdit') {
      const offerId = url.searchParams.get('offer') || '';
      const formTitle = offerId === '811' ? stored.title : 'Example';
      if (active && offerId === '811') writes.push('verify');
      return new Response('<form class="form-offer-editor">' +
        '<input name="csrf_token" value="csrf"><input name="node_id" value="2456"><input name="offer_id" value="' + offerId + '">' +
        '<input name="price" value="50"><input name="amount" value="1"><input name="fields[summary][ru]" value="' + formTitle + '">' +
        '<textarea name="fields[desc][ru]">Description</textarea><input type="checkbox" name="active"' + (active ? ' checked' : '') + '></form>');
    }
    assert.equal(url.pathname, '/lots/offerSave');
    assert.match(options.headers.Cookie, /PHPSESSID=server-session/);
    assert.equal(options.headers['X-CSRF-Token'], 'session-csrf');
    assert.equal(options.body.has('secrets'), false);
    assert.equal(options.body.has('auto_delivery'), false);
    if (options.body.get('offer_id') === '0') {
      assert.equal(options.body.get('active'), '');
      assert.equal(options.body.get('fields[summary][ru]'), stored.title);
      writes.push('draft');
      throw new TypeError('connection interrupted after saving draft');
    } else {
      assert.equal(stored.offer, '811');
      assert.equal(stored.enabled, true);
      assert.equal(options.body.get('active'), 'on');
      writes.push('activate');
      active = true;
    }
    return Response.json({});
  });
  const published = await automateListing('funpay.publish', owner, {
    token, node: '2456', title: 'Шаблон для заметок', description: 'Мой цифровой шаблон', price: '50', stock: 'sample-template'
  });
  assert.deepEqual(writes, ['reserve', 'draft', 'lookup', 'lookup', 'bind', 'activate', 'verify']);
  assert.equal(published.delivery, 'server');
  assert.match(stored.title, /\[HA-[A-F0-9]{12}\]$/);
  assert.equal(published.offer, '811');
  assert.doesNotMatch(JSON.stringify(published), /sample-template/);
});
