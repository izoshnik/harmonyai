import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { funpayWorker, sealFunPay } from '../lib/funpay-automation.js';
import { publicPresence } from '../lib/funpay-events.js';

// Separate HTTP peer: check the wire format, cookies, rotation, polling, writes,
// read-back and durable event claims. No production credentials or buyer writes.
test('cron → session → sales → runner → reviews → second cron, including partial failure', async t => {
  const nativeFetch = globalThis.fetch;
  const events = new Map(), reviews = [], sent = [], failures = [];
  const pending = new Set(['PAID0001']);
  let sales = ['OLD00001'], offline = false, rejectReview = false, lease, row, serial = 0;
  const sessionHeaders = () => ({'Set-Cookie':'PHPSESSID=fp_test.' + serial + '; Path=/; HttpOnly'});
  const server = createServer(async (req,res) => {
    try {
      const url = new URL(req.url,'http://localhost'), path = url.pathname;
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const json = (v,headers={}) => {res.writeHead(200,{'Content-Type':'application/json',...headers});res.end(JSON.stringify(v));};
      if (path.startsWith('/rest/v1/')) {
        const body = raw && JSON.parse(raw);
        if (path.endsWith('/funpay_claim_account')) {
          lease = body.p_lease;
          return json([{...row,lease_id:lease}]);
        }
        if (path.endsWith('/funpay_automation_lots')) return json([]);
        if (path.endsWith('/funpay_claim_event')) {
          assert.equal(body.p_lease,lease);
          if (events.has(body.p_event)) return json([]);
          events.set(body.p_event,'reserved');
          return json([{state:'reserved',items:[]}]);
        }
        if (path.endsWith('/funpay_automation_events')) {
          const key = url.searchParams.get('event_key').slice(3);
          assert.equal(events.get(key),'reserved');
          events.set(key,body.state);
          return json(null);
        }
        assert.equal(url.searchParams.get('lease_id'),'eq.'+lease);
        Object.assign(row,body);
        return json(null);
      }
      if (path === '/api/account/get') {
        serial++;
        return json({status:'SUCCESS',data:{user_id:8,session:{csrf_token:'session'+serial}}},sessionHeaders());
      }
      assert.ok(req.headers.cookie.includes('PHPSESSID=fp_test.'+serial));
      if (path === '/orders/trade') return res.end('<h1 class="page-header">Мои продажи</h1>' +
        sales.map(id=>'<a class="tc-item" href="/orders/'+id+'/">' +
          (id==='HTML0001'?'<div class="order-desc"><div>Мой &amp; ваш курс</div><div class="text-muted">Категория</div></div>':'')+'</a>').join(''));
      if (path === '/api/orders/get') {
        const data = {};
        for (const id of JSON.parse(raw).order_uids) data[id] = {
          order_uid:id,seller:{user_id:8},buyer:{user_id:19},chat:{node_name:'users-8-19'},status:pending.has(id)?'paid':'closed',
          type_data:{fields:{summary:{value:/^(HTML|NONE)/.test(id)?{}:{en:'Book',ru:'Книга [HA-AABBCC112233]'}},
            payment_msg:{value:'private delivery data'}}},
          review:pending.has(id)?null:{rating:id==='NEW00002'?4:5,hidden:0,reply:reviews.find(r=>r.id===id)?.reply || ''}
        };
        return json({status:'SUCCESS',data});
      }
      const form = new URLSearchParams(raw);
      assert.equal(form.get('csrf_token'),'session'+serial);
      if (path === '/orders/review') {
        assert.equal(form.get('authorId'),'8');
        if (!rejectReview) reviews.push({id:form.get('orderId'),reply:form.get('text')});
        // HTML alone must not count as a published review.
        return json({content:'<div class="review-container"></div>'});
      }
      assert.equal(path,'/runner/');
      const objects = JSON.parse(form.get('objects')), action = JSON.parse(form.get('request'));
      if (objects[0].type==='orders_counters') return json({objects:[
        {type:'chat_bookmarks',id:8,data:{html:''}},{type:'orders_counters',id:8,data:{seller:1}}]});
      assert.equal(objects[0].tag,'');
      assert.equal(objects[0].data.last_message,0);
      if (offline) {res.writeHead(503);return res.end();}
      if (action) {
        assert.equal(action.data.last_message,0);
        assert.equal(action.data.node,'users-8-19');
        sent.push(action.data.content);
        return json({objects:[],response:{accepted:true}});
      }
      const messages = sales.map(id => ({author:0,html:'Покупатель <a href="/users/19/">Tester</a> подтвердил успешное выполнение заказа <a href="/orders/'+id+'/">#'+id+'</a> и отправил деньги продавцу Seller.'}));
      return json({objects:[{type:'chat_node',data:{node:{name:'users-8-19'},messages}}]});
    } catch (e) {failures.push(e);res.writeHead(500);res.end();}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:'+server.address().port;
  const settings = {SUPABASE_URL:origin,SUPABASE_SERVICE_ROLE_KEY:'test',FUNPAY_WORKER_SECRET:'s'.repeat(40),FUNPAY_AUTOMATION_KEY:'2'.repeat(64)};
  const old = {...process.env};
  t.after(()=>{server.close(); for (const k of Object.keys(settings)) if (old[k]===undefined) delete process.env[k]; else process.env[k]=old[k];});
  Object.assign(process.env,settings);
  t.mock.method(globalThis,'fetch',(url,init)=>{
    const target = new URL(url);
    assert.ok([origin,'https://funpay.com'].includes(target.origin));
    return nativeFetch(origin+target.pathname+target.search,init);
  });
  row = {owner:'seller',seller_id:'8',credential:sealFunPay('seller','local-key'),keep_online:true,
    rules:{confirmed:'Спасибо! $order',review5:'Спасибо за покупку $product'},chat_issue:null};
  const tick = async()=>{
    await funpayWorker({method:'POST',headers:{authorization:'Bearer '+settings.FUNPAY_WORKER_SECRET}},
      {setHeader(){},status(n){assert.equal(n,200);return this;},json(v){assert.equal(v.checked,1);}});
    if (failures.length) throw failures[0];
    assert.ok(row.cursor,row.issue);
  };
  await tick();
  assert.ok(row.last_heartbeat);
  assert.equal(events.size,0);
  sales.unshift('NEW00002','NEW00001');
  offline=true;
  await tick();
  assert.match(row.chat_issue,/503/);
  assert.deepEqual(reviews,[{id:'NEW00001',reply:'Спасибо за покупку Книга'}]);
  assert.equal(sent.length,0);
  offline=false;
  await tick();
  await tick();
  assert.deepEqual(sent,['Спасибо! https://funpay.com/orders/NEW00002/','Спасибо! https://funpay.com/orders/NEW00001/']);
  assert.equal(events.size,3);
  assert.equal(row.chat_issue,null);
  rejectReview=true;
  sales.unshift('NEW00003');
  await tick();
  assert.equal(events.get('review:NEW00003'),'check');
  assert.equal(events.get('confirmed:NEW00003'),'sent');
  assert.equal(sent.length,3);

  // Upgrade from 0.8.129 with pending checks, old reviews and an outdated sales head.
  rejectReview=false;
  row.cursor={orders:{OLD00001:{state:'paid',review:false,checks:3}},chats:{},latest:0,salesHead:'OLD00001'};
  sales=['PAID0001','BEFORE01','OLD00001'];
  row.rules.confirmed='Спасибо за покупку «$product»! $order';
  const count=events.size;
  await tick();
  await tick();
  assert.equal(events.size,count);
  const since = row.cursor.repliesSince;
  pending.clear();
  await tick();
  assert.equal(sent.at(-1),'Спасибо за покупку «Книга»! https://funpay.com/orders/PAID0001/');
  assert.equal(reviews.at(-1).id,'PAID0001');
  sales.unshift('NONE0001','HTML0001');
  await tick();
  assert.match(row.issue,/нет названия/);
  assert.equal(reviews.at(-1).reply,'Спасибо за покупку Мой & ваш курс');
  assert.equal(events.has('review:NONE0001'),false);
  assert.equal(events.has('confirmed:NONE0001'),false);
  assert.equal(events.size,count+4);
  await tick();
  assert.equal(row.cursor.repliesSince,since);
  assert.equal(events.size,count+4);
  assert.ok(!JSON.stringify([reviews,sent]).includes('private delivery data'));
});

test('optional public presence check without seller cookies', {skip:!process.env.FUNPAY_PUBLIC_TEST_ID}, async()=>{
  const online = await publicPresence(process.env.FUNPAY_PUBLIC_TEST_ID);
  assert.notEqual(online,null);
  console.log('Public FunPay presence:', online ? 'online' : 'offline');
});
