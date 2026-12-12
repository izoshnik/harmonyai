import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { attachChatJob, readChatJob, __resetChatJobs } from '../lib/chat-jobs.js';
import { generationQueue } from '../lib/generation-queue.js';

test('real HTTP disconnect before first token, slow initial insert, final result and owner isolation', async t => {
  process.env.SUPABASE_URL='https://db.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY='test';
  __resetChatJobs();
  const rows=new Map();
  let unblock;
  const slow=new Promise(resolve=>{unblock=resolve;});
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const query=new URL(url).searchParams;
    if(options.method==='POST'){
      await slow;
      const body=JSON.parse(options.body);
      rows.set(body.id,body);
      return new Response(null,{status:201});
    }
    const row=rows.get(query.get('id')?.slice(3));
    if(!row||query.get('user_id')!=='eq.'+row.user_id)return Response.json([]);
    if(options.method==='PATCH')Object.assign(row,JSON.parse(options.body));
    return Response.json([row]);
  });
  let finish;
  const complete=new Promise(resolve=>{finish=resolve;});
  const server=createServer(async (req,res)=>{
    req.body={durable:true};
    const job=attachChatJob(req,res,{jobId:'durable1234',userId:'owner'});
    res.write(': ping\n\n');
    await once(res,'close');
    res.write('data: {"type":"delta","text":"часть"}\n\n');
    res.write('data: {"type":"done","text":"полный ответ"}\n\n');
    res.end();
    unblock();
    await job.finished;
    finish(job.clientGone);
  });
  server.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const req=get({hostname:'127.0.0.1',port:server.address().port});
  const [response]=await once(req,'response');
  await once(response,'data');
  response.destroy();
  assert.equal(await complete,true);
  assert.equal((await readChatJob('durable1234','other')).status,'missing');
  const saved=await readChatJob('durable1234','owner');
  assert.equal(saved.status,'done');
  assert.equal(saved.text,'полный ответ');
});

test('under contention Pro gets three starts, then Free; release is idempotent',async()=>{
  const pool=generationQueue(1,1000),order=[];
  const release=await pool.acquire(false);
  const waiting=['F1','P1','P2','P3','P4','F2'].map(async name=>{
    const done=await pool.acquire(name.startsWith('P'));
    order.push(name);
    done();done();
  });
  release();
  await Promise.all(waiting);
  assert.deepEqual(order,['P1','P2','P3','F1','P4','F2']);
  assert.equal(pool.busy,false);
});

const app=readFileSync(new URL('../app.html',import.meta.url),'utf8');
function browser(history,responses=[]){
  const ctx=vm.createContext({
    chatHistory:history,curUser:{id:'owner'},curChatId:'chat',hmTempChat:false,
    queueMicrotask,saveChat:async()=>{},messageNow:()=>new Date().toISOString(),
    capLongText:s=>s,slimAttachments:()=>[],slimPriorContent:s=>s,
    STORE_ASSISTANT_TEXT_LIMIT:100000,STORE_USER_TEXT_LIMIT:5000,PRIOR_TURN_TEXT_BUDGET:2000,
    LAST_ASSISTANT_TEXT_BUDGET:2000,hmFitContext:h=>h,hmT:s=>s,normalizeReplyNotation:s=>s,
    renderMd:(el,s)=>el.textContent=s,setTimeout:queueMicrotask,navigator:{onLine:true},
    setMessageActionsVisible:()=>{},maybeHandleFileDirective:async()=>{},
    hmJobFetch:async()=>{if(!responses.length)throw Error('offline');return responses.shift();},
    sb:{from:()=>({update(data){ctx.saved=data;return this;},eq(){return this;},is(){}})}
  });
  function section(start,end){
    const i=app.indexOf(start),j=app.indexOf(end,i);
    assert.ok(i>=0&&j>i);
    return app.slice(i,j);
  }
  vm.runInContext(section('function toWireHistory(', 'return forStorage?wire:hmFitContext(wire);')+'return forStorage?wire:hmFitContext(wire);}\n'+
    section('const HM_JOB_POLL_MS=', 'let hmLiveJob=')+section('async function hmPollReply(', 'async function requestChatReplyLive('),ctx);
  return ctx;
}

test('first save includes the draft, reload after an hour tolerates auth and database delays and resumes once',async()=>{
  const original=[{role:'user',content:'Реши задачу'}];
  const tab=browser(original);
  tab.hmBeginReply(['chat12345']);
  const saved=tab.toWireHistory(tab.hmHistoryWithDraft(original),{forStorage:true});
  assert.equal(saved[1].job,'chat12345');
  assert.equal(original.length,1);
  saved[1].createdAt=new Date(Date.now()-3600000).toISOString();
  const reload=browser(saved,[{status:'retry'},{status:'missing'},{status:'running',text:'часть'},{status:'done',text:'Итог'}]);
  const shell={msg:{dataset:{}}};
  await reload.hmResumeStoredJob('chat',1,shell);
  assert.equal(shell.msg.textContent,'Итог');
  assert.equal(reload.saved.history.length,2);
  assert.equal(reload.saved.history[1].content,'Итог');
  assert.equal(reload.saved.history[1].job,undefined);
});

test('continuation restores the prefix exactly once; private chats never get a durable marker',async()=>{
  const history=[{role:'user',content:'вопрос'},{role:'assistant',content:'начало '}];
  const tab=browser(history);
  tab.hmTempChat=true;
  assert.equal(tab.hmBeginReply(['private123']),null);
  tab.hmTempChat=false;
  tab.hmBeginReply(['continue123'],'начало ');
  const saved=tab.toWireHistory(tab.hmHistoryWithDraft(history),{forStorage:true});
  const reload=browser(saved,[{status:'done',text:'конец'}]);
  await reload.hmResumeStoredJob('chat',1,{msg:{dataset:{}}});
  assert.equal(reload.saved.history[1].content,'начало конец');
  assert.equal(reload.saved.history.length,2);
});

test('batch image recovery keeps order, does not render a failed URL and uses one bubble',async()=>{
  const history=[{role:'user',content:'3 картинки'}];
  const tab=browser(history);
  tab.hmBeginReply(['image001','image002','image003'],'',true);
  const saved=tab.toWireHistory(tab.hmHistoryWithDraft(history),{forStorage:true});
  const reload=browser(saved,[{status:'done',text:'https://example.org/a'},{status:'error'},{status:'done',text:'https://example.org/c'}]);
  Object.assign(reload,{appendImagesToShell:()=>{},attachImageMessageActions:()=>{},imagePromptFromHistory:()=>''});
  await reload.hmResumeStoredJob('chat',1,{msg:{dataset:{}}});
  assert.deepEqual([...reload.saved.history[1].images],['https://example.org/a','https://example.org/c']);
  assert.equal(reload.saved.history[1].imageJobs,undefined);
  assert.equal(reload.saved.history.length,2);
});

test('video start is recovered as a signed job and resumes status polling',async()=>{
  const history=[{role:'user',content:'ролик'}];
  const tab=browser(history);
  tab.hmBeginReply(['video001']).draft.videoStart=true;
  const saved=tab.toWireHistory(tab.hmHistoryWithDraft(history),{forStorage:true});
  const reload=browser(saved,[{status:'done',text:JSON.stringify({token:'signed',aspect:'9:16'})}]);
  Object.assign(reload,{hmVideoGenWaiting:()=>{},hmPollVideoGen:(_,m,token)=>{reload.token=token;}});
  await reload.hmResumeStoredJob('chat',1,{msg:{dataset:{}}});
  assert.equal(reload.token,'signed');
  assert.equal(reload.saved.history[1].videoGenToken,'signed');
  assert.equal(reload.saved.history[1].videoGenAspect,'9:16');
  assert.equal(reload.saved.history[1].job,undefined);
});
