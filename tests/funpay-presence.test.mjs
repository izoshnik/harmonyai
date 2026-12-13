import test from 'node:test';
import assert from 'node:assert/strict';
import { funpayWorker, manageAutomation, sealFunPay } from '../lib/funpay-automation.js';
import { eventClient } from '../lib/funpay-events.js';

const secret = 't'.repeat(40);
Object.assign(process.env, {
  SUPABASE_URL:'https://test.invalid', SUPABASE_SERVICE_ROLE_KEY:'test',
  FUNPAY_AUTOMATION_KEY:'2'.repeat(64), FUNPAY_WORKER_SECRET:secret
});
const page = id => new Response('<body data-app-data=\'{"userId":'+id+',"csrf-token":"signed-'+id+'"}\'>',
  {headers:{'Set-Cookie':'PHPSESSID=fp'+id+'; Path=/'}});

async function tick(authorization='Bearer '+secret) {
  let code;
  const data = await funpayWorker({method:'POST',body:{mode:'presence'},headers:{authorization}},
    {setHeader(){},status(value){code=value;return this;},json(body){return body;}});
  return {code,data};
}

test('presence-only tick isolates sellers, sessions, rejected counters and expired credentials without running sales', async t=>{
  const patches = new Map(), requests=[], faults=[];
  let lease;
  t.mock.method(globalThis,'fetch',async(address,options)=>{
    const url=new URL(address), path=url.pathname;
    requests.push(path);
    try {
      if(path.endsWith('/rpc/funpay_claim_presence')){
        lease=JSON.parse(options.body).p_lease;
        return Response.json([8,9,10,11,12].map(id=>({
          owner:'user'+id,seller_id:String(id),credential:sealFunPay('user'+id,'test-key-'+id)
        })));
      }
      if(path.endsWith('/funpay_automation_accounts')){
        const id=url.searchParams.get('seller_id').slice(3);
        assert.equal(url.searchParams.get('keep_online'),'eq.true');
        assert.equal(url.searchParams.get('owner'),'eq.user'+id);
        assert.equal(url.searchParams.get('presence_lease'),'eq.'+lease);
        assert.equal(options.method,'PATCH');
        const patch=JSON.parse(options.body);
        assert.equal(patch.presence_lease,null);
        assert.equal(patch.next_poll,undefined);
        assert.equal(patch.cursor,undefined);
        patches.set(id,patch);
        return Response.json([patch]);
      }
      if(path.startsWith('/users/')){
        assert.equal(options.headers?.Cookie,undefined);
        return new Response('<span class="media-user-status">'+(path==='/users/9/'?'Онлайн':'Был 5 минут назад')+'</span>');
      }
      const id=options.headers.Cookie.match(/test-key-(\d+)/)[1];
      if(path==='/')return page(id==='10'?77:id);
      assert.equal(path,'/runner/');
      assert.notEqual(id,'10');
      assert.equal(options.headers.Referer,'https://funpay.com/');
      assert.ok(options.headers.Cookie.endsWith('PHPSESSID=fp'+id));
      assert.equal(options.body.get('csrf_token'),'signed-'+id);
      assert.equal(options.body.get('request'),'false');
      const objects=JSON.parse(options.body.get('objects'));
      assert.deepEqual(objects.map(x=>x.type),['orders_counters','chat_counter']);
      for (const object of objects) assert.match(object.tag, /^[a-z0-9]{10}$/);
      assert.ok(objects.every(x=>x.id===Number(id)));
      if(id==='11')return new Response('',{status:429});
      if(id==='9'||id==='12')return new Response('',{status:400});
      return Response.json({objects:[{id:8,type:'chat_counter',data:{counter:0}}]});
    }catch(error){faults.push(error);throw error;}
  });
  assert.equal((await tick('Bearer invalid')).code,403);
  assert.deepEqual(requests,[]);
  const result=await tick();
  if(faults.length)throw faults[0];
  assert.deepEqual(result,{code:200,data:{checked:5,successful:2}});
  assert.equal(patches.get('8').heartbeat_issue,null);
  assert.ok(patches.get('8').last_heartbeat);
  assert.match(patches.get('9').heartbeat_issue,/HTTP 400/);
  assert.ok(patches.get('9').last_heartbeat);
  assert.equal(patches.get('12').last_heartbeat,undefined);
  assert.match(patches.get('10').heartbeat_issue,/Сессия/);
  assert.ok(Date.parse(patches.get('11').presence_due)>Date.now()+150000);
  assert.ok(!requests.some(path=>path.includes('orders')||path.includes('chat/')));
});

test('disabling during a presence check invalidates the lease and rejects its late result',async t=>{
  const row={owner:'owner8',seller_id:'8',keep_online:true,credential:sealFunPay('owner8','test-key-8'),
    presence_due:new Date().toISOString(),presence_lease:null};
  let stale=0;
  t.mock.method(globalThis,'fetch',async(address,options)=>{
    const url=new URL(address);
    if(url.pathname.endsWith('/rpc/funpay_claim_presence')){
      row.presence_lease=JSON.parse(options.body).p_lease;
      return Response.json([row]);
    }
    if(url.hostname==='test.invalid'){
      if(options.method==='PATCH'){
        const lease=url.searchParams.get('presence_lease');
        if(lease&&lease!=='eq.'+row.presence_lease){stale++;return Response.json([]);}
        Object.assign(row,JSON.parse(options.body));
      }
      return Response.json([row]);
    }
    if(url.pathname==='/')return page(8);
    await manageAutomation('funpay.automation.online',row.owner,{expectedSeller:'8',enabled:false});
    return Response.json({objects:[{id:8,type:'orders_counters',data:{seller:0}}]});
  });
  const result=await tick();
  assert.equal(result.data.successful,0);
  assert.equal(stale,1);
  assert.equal(row.keep_online,false);
  assert.equal(row.last_heartbeat,null);
});

test('HTTP 400 on chat page falls back to read-only bookmarks for this seller only',async t=>{
  let seller = 7;
  t.mock.method(globalThis,'fetch',async(address,options)=>{
    const path=new URL(address).pathname;
    if(path==='/')return page(8);
    if(path==='/chat/')return new Response('',{status:400});
    assert.equal(path,'/runner/');
    assert.equal(options.body.get('request'),'false');
    const [feed] = JSON.parse(options.body.get('objects'));
    assert.equal(feed.type, 'chat_bookmarks');
    assert.equal(feed.id, 8);
    assert.match(feed.tag, /^[a-z0-9]{10}$/);
    return Response.json({objects:[{type:'chat_bookmarks',id:seller,data:{html:'<a class="contact-item" data-id="42" data-node-msg="805"></a>'}}]});
  });
  const client=await eventClient('test-key-8');
  await assert.rejects(client.chats(),{upstreamStatus:400});
  seller = 8;
  assert.deepEqual(await client.chats(), [{chat:'42',latest:'805'}]);
});
