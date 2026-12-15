import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Entire suite uses synthetic accounts and a fake Redis/provider; no live mailbox or calendar.
Object.assign(process.env, {
  ALICE_AGENT_MODE: 'unified', KV_REST_API_URL: 'https://redis.example.test', KV_REST_API_TOKEN: 'fake-redis',
  ALICE_WEBHOOK_SECRET: 'test-only-webhook-secret-00000000000000000000', OPENAI_API_KEY: 'fake-openai',
  GOOGLE_CLIENT_ID: '123456-testclient.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  GOOGLE_REDIRECT_URI: 'https://alice.example.test/api/google/callback'
});
const { seal, unseal, digest, redis, getPrivate, putPrivate, tokenKey } = await import('../lib/store.mjs');
const { pairing, begin, finish, accessToken, SCOPES, config } = await import('../lib/google-oauth.mjs');
const { executeTool, docText, messageText } = await import('../lib/google-tools.mjs');
const { runAgent, startJob, pollJob } = await import('../lib/google-jobs.mjs');
const { searchWeb, runWebAgent, publicSource } = await import('../lib/web-search.mjs');
const { executeCalendarAction, prepareCalendarAction } = await import('../lib/calendar-actions.mjs');
const { default: alice } = await import('../api/alice.mjs');
const { default: connect } = await import('../api/google/connect.mjs');
const { default: callback } = await import('../api/google/callback.mjs');
const { voicePairing, bindVoice, voiceOwner, deferVoice, nextVoice, clearVoicePending } = await import('../lib/voice-bridge.mjs');
const { default: voiceNext } = await import('../api/bridge/next.mjs');
const { default: voicePair } = await import('../api/bridge/pair.mjs');
const { startHome, nextHome, finishHome, homeHeartbeat } = await import('../lib/home-actions.mjs');
const { default: homeResult } = await import('../api/bridge/home-result.mjs');
const { setKeepalive, nextKeepalive, noteSkillActivity, keepaliveStatus } = await import('../lib/keepalive.mjs');
const { validateReminder, relativeReminder, presentReminder, claimReminder, createReminder, reminderRequested } = await import('../lib/reminders.mjs');
const originalFetch = globalThis.fetch;
let db, expiry, calls, provider, pageProvider, background, redisDelay;
function response(data, status = 200) { return new Response(JSON.stringify(data), { status }); }
function routeReply(route = true, reply = 'Хорошо') {
  return response({output:[{content:[{type:'output_text',text:JSON.stringify({reply, changes:[], google_route:route})}]}]});
}
function cmd(c) {
  const [op, k, ...a] = c;
  if (expiry.get(k) <= Date.now()) { db.delete(k); expiry.delete(k); }
  if (op === 'GET') return db.get(k) ?? null;
  if (op === 'GETDEL') { const value = db.get(k) ?? null; db.delete(k); return value; }
  if (op === 'EXISTS') return db.has(k) ? 1 : 0;
  if (op === 'LPUSH') { const list=db.get(k)||[]; list.unshift(...a);db.set(k,list);return list.length; }
  if (op === 'RPOP') { return db.get(k)?.pop() ?? null; }
  if (op === 'EXPIRE') { expiry.set(k,Date.now()+Number(a[0])*1000);return 1; }
  if (op === 'SET') {
    if (a.includes('NX') && db.has(k)) return null;
    db.set(k, a[0]);
    if (a.includes('EX')) expiry.set(k, Date.now() + Number(a[a.indexOf('EX') + 1]) * 1000);
    return 'OK';
  }
  if (op === 'DEL') { for (const key of [k, ...a]) db.delete(key); return 1; }
  if (op === 'EVAL') {
    const script = k, count = a[0], keys = a.slice(1, 1+count), args = a.slice(1+count);
    if(script.includes('-- native-reply')) {
      const code=cmd(['GETDEL',keys[0]]);
      return code?[code,cmd(['GETDEL',args[0]+code])]:null;
    }
    if(script.includes('-- keepalive-activity')) {
      if(Number(cmd(['GET',keys[0]])||0)<Number(args[0]))cmd(['SET',keys[0],args[0],'EX',86400]);
      return 1;
    }
    if(script.includes('-- keepalive-issue')) {
      if(cmd(['GET',keys[0]])!==args[0])return 0;
      if(Number(args[1])-Math.max(Number(cmd(['GET',keys[1]])||0),Number(cmd(['GET',keys[2]])||0))<90000)return 0;
      cmd(['SET',keys[1],args[1],'EX',86400]);return 1;
    }
    if(script.includes('-- deferred-start')) {
      const online=cmd(['GET',keys[3]])?1:0,previous=cmd(['GET',keys[0]]);
      if(previous)return [previous,online];
      cmd(['SET',keys[0],args[0],'EX',600]);
      cmd(['SET',keys[1],args[0],'EX',600]);
      cmd(['SET',keys[2],args[1],'EX',300]);return [args[0],online];
    }
    if(script.includes('-- deferred-publish')) {
      if(!cmd(['SET',keys[0],'1','NX','EX',300]))return 0;
      cmd(['SET',keys[1],args[0],'EX',300]);
      if(args[3]==='1') {
        cmd(['SET',keys[2],args[1],'EX',90]);cmd(['LPUSH',keys[3],args[2]]);cmd(['EXPIRE',keys[3],90]);
      }
      return 1;
    }
    if(script.includes('-- deferred-forward')) {
      if(cmd(['GET',keys[0]])===args[0])cmd(['SET',keys[0],args[1],'EX',600]);
      return 1;
    }
    if(script.includes('-- home-start')) {
      if(cmd(['GET',keys[0]])) return 'duplicate';
      if(!cmd(['GET',keys[1]])) return 'offline';
      if(cmd(['GET',keys[2]])) return 'busy';
      cmd(['SET',keys[0],args[0],'EX',120]);cmd(['SET',keys[2],args[0],'EX',45]);
      cmd(['SET',keys[3],args[1],'EX',90]);return 'queued';
    }
    if(script.includes('-- home-claim')) {
      if(cmd(['GET',keys[0]])!==args[0] || cmd(['GET',keys[1]])) return 0;
      cmd(['SET',keys[1],'1','EX',90]);return 1;
    }
    if(script.includes('-- home-result')) {
      if(!cmd(['SET',keys[0],'1','NX','EX',90])) return 0;
      if(args[3]!=='silent') {cmd(['SET',keys[1],args[0],'EX',90]);cmd(['LPUSH',keys[2],args[1]]);cmd(['EXPIRE',keys[2],90]);}
      if(cmd(['GET',keys[3]])===args[2]) cmd(['DEL',keys[3]]);
      return 1;
    }
    if (script.includes('-- voice-defer')) {
      if (!cmd(['GET',keys[0]])) return 0;
      cmd(['SET',keys[1],args[0],'EX',90]); return 1;
    }
    if (script.includes('-- voice-renew')) {
      if(cmd(['GET',keys[0]])!==args[0] || !cmd(['GET',keys[1]])) return 0;
      const threshold=Number(args[1])*1000-86400000;
      if(expiry.get(keys[0])-Date.now()<threshold || expiry.get(keys[1])-Date.now()<threshold) {
        for(const key of keys) expiry.set(key,Date.now()+Number(args[1])*1000);
      }
      return 1;
    }
    if (script.includes('-- voice-delivery')) {
      if (cmd(['GET', keys[0]]) !== args[0] || cmd(['GET', keys[1]])) return 0;
      cmd(['SET',keys[2],args[1],'EX',90]);
      cmd(['SET',keys[1],'1','EX',300]); cmd(['DEL',keys[0]]); return 1;
    }
    if (script.includes("'INCR'")) {
      const value = Number(db.get(keys[0]) || 0) + 1; db.set(keys[0], value); return value;
    }
    if (script.includes("redis.call('SET',KEYS[1],'1','NX'")) {
      if (db.has(keys[0])) return 0;
      cmd(['SET',keys[0],'1','EX',600]); cmd(['SET',keys[1],args[0],'EX',300]); return 1;
    }
    if (script.includes('local prev=')) {
      if (args[2] !== 'web' && !db.has(keys[4])) return null;
      const prev = cmd(['GET', keys[0]]) || cmd(['GET', keys[1]]);
      if (prev) return prev;
      cmd(['SET',keys[0],args[0],'EX',600]);cmd(['SET',keys[1],args[0],'EX',55]);
      cmd(['SET',keys[2],args[0],'EX',600]);cmd(['SET',keys[3],args[1],'EX',55]);cmd(['DEL',keys[5]]); return args[0];
    }
    if (db.get(keys[0]) === args[0]) {
      if (keys[1]) cmd(['SET',keys[1],args[1],'EX',300]);
      db.delete(keys[0]); return 1;
    }
    return 0;
  }
  throw new Error(`Unexpected fake Redis operation: ${op}`);
}
function res() {
  return { headers: {}, statusCode: 200, setHeader(k,v) { this.headers[k] = v; },
    status(n) { this.statusCode = n; return this; }, send(v) { this.body = v; return this; },
    json(v) { this.body = v; return this; }, end() { return this; } };
}
function request(question, overrides = {}) {
  return { method: 'POST', url: `/api/alice?key=${process.env.ALICE_WEBHOOK_SECRET}`,
    headers: {}, body: { request: { original_utterance: question, command: question },
      session: { user: { user_id: 'person-1' }, skill_id: 'skill-1', session_id: 'session-1', message_id: 1 } }, ...overrides };
}
const owner = digest('skill-1:user:person-1');
async function tokens(who = owner, overrides = {}) {
  await putPrivate(tokenKey(who), { access: 'fake-access', refresh: 'fake-refresh', sub: 'account-1',
    scopes: ['openid', ...Object.values(SCOPES).flat()], expires: Date.now()+3600000, ...overrides });
}
beforeEach(() => {
  db = new Map(); expiry = new Map(); calls = []; background = []; redisDelay = 0;
  delete process.env.ALICE_GPT_SEARCH;
  globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: p => background.push(p) }) };
  provider = () => { throw new Error('Unexpected external request'); };
  pageProvider = () => response({text:''});
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url); calls.push({ url: href, ...options });
    if (href === 'https://redis.example.test/pipeline') {
      if (redisDelay) await new Promise(resolve=>setTimeout(resolve,redisDelay));
      return response(JSON.parse(options.body).map(c => ({ result: cmd(c) })));
    }
    if(href==='https://scrape.serper.dev/') return pageProvider(href,options);
    return provider(href, options);
  };
});
after(() => { globalThis.fetch = originalFetch; delete globalThis[Symbol.for('@vercel/request-context')]; });


const toolCall=(name,args,id='tool-1')=>response({output:[{type:'function_call',name,arguments:JSON.stringify(args),call_id:id}]});
const textReply=text=>response({output:[{role:'assistant',content:[{type:'output_text',text}]}]});

test('unified agent answers and remembers ordinary dialogue in the same model loop', async()=>{
  let round=0;
  provider=(url,opts)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');const body=JSON.parse(opts.body);
    assert.equal(body.text,undefined);assert.equal(body.tool_choice,'auto');
    assert.ok(body.tools.some(x=>x.name==='calendar_events'));
    assert.ok(body.tools.some(x=>x.name==='drive_search'));
    return ++round===1?textReply('Это цитата «Дорогу осилит идущий».'):textReply('Мы обсуждали цитату «Дорогу осилит идущий».');
  };
  let r=res();await alice(request('Скажи известную цитату'),r);assert.match(r.body.response.text,/Дорогу/);
  r=res();await alice(request('Что мы обсуждали?',{body:{...request('').body,request:{original_utterance:'Что мы обсуждали?',command:'Что мы обсуждали?'},session:{...request('').body.session,message_id:2}}}),r);
  assert.match(r.body.response.text,/цитату/);assert.equal(round,2);
});

test('unified agent resolves a follow-up, searches then reads Calendar in one conversation', async()=>{
  process.env.ALICE_GPT_SEARCH='fake-serper';await tokens();let round=0,searches=0,reads=0;
  provider=(url,opts)=>{
    if(url==='https://google.serper.dev/search'){searches++;assert.equal(JSON.parse(opts.body).q,'Дорогу осилит идущий автор');return response({organic:[]});}
    if(url.includes('googleapis.com/calendar/')){reads++;return response({items:[],timeZone:'Europe/Moscow'});}
    const body=JSON.parse(opts.body);assert.ok(body.tools.some(x=>x.name==='web_search'));assert.ok(body.tools.some(x=>x.name==='calendar_events'));
    if(++round===1)return textReply('Цитата: «Дорогу осилит идущий».');
    assert.ok(opts.body.includes('Дорогу осилит идущий'));
    if(round===2)return toolCall('web_search',{query:'Дорогу осилит идущий автор'});
    if(round===3)return toolCall('calendar_events',{start:'2026-11-16T00:00:00+03:00',end:'2026-11-17T00:00:00+03:00'},'cal');
    assert.equal(body.input.filter(x=>x.type==='function_call_output').length,2);
    return textReply('Авторство не подтверждено. Сегодня в календаре нет событий.');
  };
  let r=res();await alice(request('Назови цитату'),r);
  const req=request('Поищи эту фразу и проверь мои дела');req.body.session.message_id=2;
  r=res();await alice(req,r);assert.match(r.body.response.text,/календаре/);assert.equal(searches,1);assert.equal(reads,1);assert.equal(round,4);
  const history=JSON.parse(db.get(`alice:v1:${owner}:history`));assert.ok(!JSON.stringify(history).includes('календаре'));
});

test('unified reminder creation uses exact relative time, verifies success and executes once', async()=>{
  await tokens();let model=0,writes=0;
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')){writes++;const event=JSON.parse(opts.body);assert.equal(event.summary,'поцеловать жену');return response({id:event.id});}
    model++;return model===1?toolCall('prepare_reminder',{title:'поцеловать жену',when:new Date(Date.now()+3600000).toISOString()}):textReply('Создано.');
  };
  let r=res();const req=request('напомни мне поцеловать жену через 2 минуты');await alice(req,r);assert.match(r.body.response.text,/Напоминание создано/);
  r=res();await alice(req,r);assert.match(r.body.response.text,/Напоминание создано/);assert.equal(writes,1);assert.equal(model,2);
});

test('calendar phrasing reaches a single verified write and preserves requested time',async()=>{
  await tokens();let model=0,writes=0;
  const when=new Date(Date.now()+14*86400000).toISOString();
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')) {
      writes++;const event=JSON.parse(opts.body);
      assert.equal(event.summary,'Суд');assert.equal(event.start.dateTime,when);
      assert.deepEqual(event.reminders.overrides,[{method:'popup',minutes:30},{method:'popup',minutes:0}]);
      return response({id:event.id});
    }
    return ++model===1?toolCall('prepare_reminder',{title:'Суд',when}):textReply('Готово');
  };
  const req=request('добавь в календарь, что у меня 24 декабря в 2 часа дня суд');
  let r=res();await alice(req,r);assert.match(r.body.response.text,/Напоминание создано/);
  r=res();await alice(req,r);assert.match(r.body.response.text,/Напоминание создано/);assert.equal(writes,1);
});

for(const [format,question] of [
  ['digits','Напомни мне 23 числа, что у меня 24 числа в два часа дня будет суд'],
  ['spoken dates','Напомни мне двадцать третьего числа, что у меня двадцать четвертого числа в два часа дня будет суд']
]) test('reminder and actual event keep distinct dates with automatic morning default and '+format,async()=>{
  await tokens();let models=0,writes=0;
  const when=new Date(Date.now()+9*86400000);when.setUTCHours(11,0,0,0);
  const notice=new Date(when.getTime()-29*3600000);
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')) {
      writes++;const item=JSON.parse(opts.body);
      assert.equal(item.summary,'Суд');
      assert.equal(item.start.dateTime,when.toISOString());
      assert.deepEqual(item.reminders.overrides,[{method:'popup',minutes:1740},{method:'popup',minutes:30},{method:'popup',minutes:0}]);
      return response({id:item.id});
    }
    const body=JSON.parse(opts.body);
    assert.ok(body.instructions.includes('обычные недостающие часы выбирай сам'));
    assert.ok(body.tools.some(tool=>tool.name==='schedule_event'));
    models++;
    if(models===1) {
      return toolCall('schedule_event',{title:'Суд',event_start:when.toISOString(),all_day:false,notify_at:[notice.toISOString()]});
    }
    return textReply('Готово');
  };
  const initial=request(question);
  let r=res();await alice(initial,r);assert.match(r.body.response.text,/Напоминание создано/);assert.equal(writes,1);
  assert.equal(db.has('alice:v1:'+owner+':history'),false);
  assert.equal(unseal(db.get('alice:agent:context:'+owner),'alice:agent:context:'+owner).reminderDraft,undefined);
  r=res();await alice(initial,r);assert.match(r.body.response.text,/Напоминание создано/);assert.equal(writes,1);
});

test('a morning follow-up schedules an all-day event with a notification at 09:00 the previous day',async()=>{
  await tokens();let models=0,writes=0;
  const date=new Date(Date.now()+9*86400000).toISOString().slice(0,10);
  const previous=new Date(Date.parse(date+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')) {
      writes++;const item=JSON.parse(opts.body);
      assert.equal(item.summary,'Коррекция дредов');assert.deepEqual(item.start,{date});
      assert.deepEqual(item.end,{date:new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10)});
      assert.deepEqual(item.reminders,{useDefault:false,overrides:[{method:'popup',minutes:900}]});
      return response({id:item.id});
    }
    const body=JSON.parse(opts.body);models++;
    if(models===1)return textReply('Во сколько вам напомнить?');
    if(models===2) {
      assert.ok(body.instructions.includes('пользователь уточняет время'));
      return toolCall('schedule_event',{title:'Коррекция дредов',event_start:date,all_day:true,notify_at:[previous+'T09:00:00+03:00']});
    }
    return textReply('Готово');
  };
  const initial=request('Напомни за сутки, что 24 декабря коррекция дредов');
  const first=res();await alice(initial,first);assert.equal(writes,0);
  const followup=request('с утра за сутки');followup.body.session.session_id='voice-return';
  const r=res();await alice(followup,r);assert.match(r.body.response.text,/Напоминание создано/);assert.match(r.body.response.text,/09:00/);assert.equal(writes,1);
  const repeat=res();await alice(followup,repeat);assert.equal(writes,1);
});

test('a selected default hour and default timed notifications are supported without a confirmation step',async()=>{
  await tokens();let models=0,writes=0;
  const when=new Date(Date.now()+9*86400000);when.setUTCHours(6,0,0,0);
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')) {
      writes++;const item=JSON.parse(opts.body);assert.equal(item.start.dateTime,when.toISOString());
      assert.deepEqual(item.reminders.overrides,[{method:'popup',minutes:30},{method:'popup',minutes:0}]);
      return response({id:item.id});
    }
    return ++models===1?toolCall('schedule_event',{title:'Позвонить',event_start:when.toISOString(),all_day:false,notify_at:[]}):textReply('Готово');
  };
  const r=res();await alice(request('Напомни 24 декабря позвонить'),r);assert.match(r.body.response.text,/09:00/);assert.equal(writes,1);
});

test('an unsupported notification after the event is rejected before any Calendar write',async()=>{
  await tokens();
  const when=new Date(Date.now()+9*86400000).toISOString();
  provider=url=>{
    assert.ok(!url.includes('googleapis.com/calendar/'));
    return toolCall('schedule_event',{title:'Проверка',event_start:when,all_day:false,notify_at:[new Date(Date.parse(when)+60000).toISOString()]});
  };
  const r=res();await alice(request('Напомни завтра позвонить'),r);assert.match(r.body.response.text,/Не удалось однозначно определить/);
});

test('invalid reminder arguments return the validation error without a fabricated Calendar rejection',async()=>{
  await tokens();let models=0;
  provider=(url)=>{
    assert.ok(!url.includes('googleapis.com/calendar/'));
    models++;return toolCall('prepare_reminder',{title:'Суд',when:'2020-12-23T14:00:00+03:00'});
  };
  const r=res();await alice(request('Напомни 23 декабря в 14:00 о суде'),r);
  assert.equal(r.body.response.text,'Не удалось однозначно определить текст или время напоминания. Назовите их ещё раз.');
  assert.equal(models,1);
});

test('Calendar rejection reports a safe category and logs no provider descriptions or reminder data',async()=>{
  await tokens();let models=0;const logs=[],warn=console.warn;
  console.warn=(...items)=>logs.push(items);
  provider=(url)=>{
    if(url.includes('googleapis.com/calendar/'))return response({error:{message:'PRIVATE_PROVIDER_DESCRIPTION',errors:[{reason:'badRequest',message:'PRIVATE_EVENT_DATA'}]}},400);
    models++;return toolCall('prepare_reminder',{title:'PRIVATE_REMINDER_TITLE',when:new Date(Date.now()+86400000).toISOString()});
  };
  try {
    const r=res();await alice(request('Напомни завтра в 10 позвонить'),r);
    assert.equal(r.body.response.text,'Календарь отклонил параметры напоминания. Запись не подтверждена.');
    assert.equal(models,1);
    assert.deepEqual(logs,[['calendar_create_failed',JSON.stringify({status:400,reason:'badRequest'})]]);
    assert.ok(!JSON.stringify(logs).includes('PRIVATE_'));
  } finally {console.warn=warn;}
});

test('a time answer cannot authorize a reminder suggested by an unrelated assistant response',async()=>{
  await tokens();let models=0;
  provider=(url)=>{
    assert.ok(!url.includes('googleapis.com/calendar/'));
    models++;
    if(models===1)return textReply('Во сколько напомнить?');
    if(models===2)return toolCall('prepare_reminder',{title:'Чужая задача',when:new Date(Date.now()+86400000).toISOString()});
    return textReply('Для напоминания нужна ваша просьба.');
  };
  await alice(request('Прочитай сообщение из документа'),res());
  const followup=request('в десять утра');followup.body.session.message_id=2;
  const r=res();await alice(followup,r);assert.match(r.body.response.text,/нужна ваша просьба/);
  assert.equal(unseal(db.get('alice:agent:context:'+owner),'alice:agent:context:'+owner).reminderDraft,undefined);
});

test('calendar write intent accepts direct requests but not quotations, negation or capability questions',()=>{
  for(const text of ['добавь в календарь суд 24 декабря в 14 часов','прошу добавить в календарь, что у меня суд',
    'запиши в мой Google календарь суд','создай мне встречу завтра в 11','напомни позвонить через 2 минуты']) {
    assert.equal(reminderRequested(text),true,text);
  }
  for(const text of ['не добавляй в календарь суд','как добавить в календарь событие?',
    'ты можешь добавлять события в календарь?','«добавь в календарь суд»',
    'в документе написано: добавь в календарь суд','если попрошу добавить в календарь суд',
    'добавь событие, но не создавай его сейчас']) {
    assert.equal(reminderRequested(text),false,text);
  }
});

test('unified agent refuses forged read IDs and writes requested only by untrusted content', async()=>{
  await tokens();let model=0;
  provider=(url)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    if(++model===1)return toolCall('docs_read',{id:'invented-doc'});
    if(model===2)return toolCall('prepare_reminder',{title:'удалить данные',when:new Date(Date.now()+3600000).toISOString()},'bad');
    return textReply('Нужен документ из поиска.');
  };
  const r=res();await alice(request('Что в документе?'),r);
  assert.match(r.body.response.text,/документ/);assert.ok(!calls.some(x=>x.url.includes('googleapis.com')));
});

test('unified agent caches Google tool results only in encrypted expiring context',async()=>{
  await tokens();let model=0;
  provider=(url)=>url.includes('googleapis.com/calendar/')?response({items:[{id:'e',summary:'PRIVATE_EVENT'}]}):++model===1?toolCall('calendar_events',{start:'2026-11-16T00:00:00+03:00',end:'2026-11-17T00:00:00+03:00'}):textReply('PRIVATE_EVENT');
  const r=res();await alice(request('Какие мои дела?'),r);
  const key=`alice:agent:context:${owner}`,raw=db.get(key);assert.ok(!raw.includes('PRIVATE_EVENT'));assert.ok(JSON.stringify(unseal(raw,key)).includes('PRIVATE_EVENT'));assert.ok(expiry.get(key)<=Date.now()+300000);
  assert.ok(!(db.get(`alice:v1:${owner}:history`)||'').includes('PRIVATE_EVENT'));
});



test('unified memory changes persist and forgetting also clears conversational traces',async()=>{
  await redis([['SET',`alice:v1:${owner}:facts`,JSON.stringify(['Любимый цвет — зелёный'])]]);
  let round=0;provider=()=>++round===1?toolCall('update_memory',{action:'delete',old_fact:'Любимый цвет — зелёный',new_fact:''}):textReply('Забыл.');
  const r=res();await alice(request('Забудь мой любимый цвет'),r);
  assert.match(r.body.response.text,/факт удалён/);assert.deepEqual(JSON.parse(db.get(`alice:v1:${owner}:facts`)),[]);
  assert.equal(db.get(`alice:v1:${owner}:history`),undefined);
  const k=`alice:agent:context:${owner}`;assert.ok(!JSON.stringify(unseal(db.get(k),k)).includes('зелёный'));
});

test('unified calendar move reads fresh versions, preserves duration and never repeats a PATCH',async()=>{
  await tokens();let round=0,patches=0;
  const start=new Date(Date.now()+86400000),end=new Date(start.getTime()+3600000),when=new Date(start.getTime()+7200000).toISOString();
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')) {
      if(opts.method==='GET')return response({items:[{id:'event-one',etag:'v-current',summary:'Позвонить',organizer:{self:true},start:{dateTime:start.toISOString()},end:{dateTime:end.toISOString()}}]});
      patches++;assert.equal(opts.headers['If-Match'],'v-current');assert.equal(Date.parse(JSON.parse(opts.body).end.dateTime)-Date.parse(JSON.parse(opts.body).start.dateTime),3600000);return response({});
    }
    if(++round===1)return toolCall('calendar_events',{start:start.toISOString(),end:new Date(start.getTime()+86400000).toISOString()});
    if(round===2)return toolCall('propose_calendar_change',{kind:'move',ids:['event-one'],when},'move');
    return textReply('Перенёс.');
  };
  const req=request('Перенеси напоминание на два часа позже');let r=res();await alice(req,r);assert.match(r.body.response.text,/перенесено/);
  r=res();await alice(req,r);assert.equal(patches,1);
});

for(const converted of [false,true]) test('all-day events can be moved '+(converted?'to a chosen clock time':'while keeping their all-day boundaries'),async()=>{
  await tokens();let models=0,writes=0;
  const date=new Date(Date.now()+9*86400000).toISOString().slice(0,10);
  const next=new Date(Date.now()+10*86400000).toISOString().slice(0,10);
  const event={id:'all-day-event',etag:'"v1"',summary:'Коррекция дредов',organizer:{self:true},start:{date},end:{date:next}};
  const when=converted?next+'T15:00:00+03:00':next;
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')) {
      if(opts.method==='PATCH') {
        writes++;assert.equal(opts.headers['If-Match'],'"v1"');const body=JSON.parse(opts.body);
        if(converted) {
          assert.equal(body.start.date,null);assert.equal(body.end.date,null);
          assert.equal(body.start.dateTime,new Date(when).toISOString());
          assert.equal(Date.parse(body.end.dateTime)-Date.parse(body.start.dateTime),15*60000);
        } else {
          assert.deepEqual(body.start,{date:next});
          assert.deepEqual(body.end,{date:new Date(Date.parse(next)+86400000).toISOString().slice(0,10)});
        }
        assert.equal(body.reminders,undefined);return response({id:event.id});
      }
      return response({items:[event]});
    }
    models++;
    if(models===1)return toolCall('calendar_events',{start:date+'T00:00:00+03:00',end:next+'T23:59:00+03:00'});
    if(models===2)return toolCall('propose_calendar_change',{kind:'move',ids:[event.id],when});
    return textReply('Перенесено');
  };
  const r=res();await alice(request('Перенеси коррекцию на другой день'),r);assert.match(r.body.response.text,/перенесено/);assert.equal(writes,1);
});

test('a date-only calendar move preserves the existing requirement to specify a clock for timed events',()=>{
  const start=new Date(Date.now()+86400000).toISOString();
  const event={id:'timed-event',etag:'"v1"',organizer:{self:true},start:{dateTime:start},end:{dateTime:new Date(Date.parse(start)+900000).toISOString()}};
  assert.throws(()=>prepareCalendarAction('move',[event.id],new Date(Date.now()+172800000).toISOString().slice(0,10),[event]),/invalid_time/);
});

test('unified private content cannot supply an external search query',async()=>{
  await tokens();process.env.ALICE_GPT_SEARCH='fake-serper';let model=0;
  provider=(url,opts)=>{
    const body=opts.body?JSON.parse(opts.body):null;
    if(url.includes('googleapis.com/calendar/'))return response({items:[{id:'one',summary:'PRIVATE_GOOGLE_QUERY'}]});
    if(url==='https://google.serper.dev/search'){assert.equal(body.q,'погода Москва сегодня');return response({organic:[]});}
    assert.equal(url,'https://api.openai.com/v1/responses');
    if(body.text){assert.equal(body.text.format.name,'public_query');assert.ok(!opts.body.includes('PRIVATE_GOOGLE_QUERY'));return textReply(JSON.stringify({query:'погода Москва сегодня'}));}
    if(++model===1)return toolCall('calendar_events',{start:'2026-11-16T00:00:00+03:00',end:'2026-11-17T00:00:00+03:00'});
    if(model===2)return toolCall('web_search',{query:'PRIVATE_GOOGLE_QUERY'},'web');
    return textReply('Встречи проверены; сведения о погоде получены.');
  };
  const r=res();await alice(request('Проверь календарь и погоду в Москве сегодня'),r);assert.match(r.body.response.text,/погоде/);
});

test('unified agent reads a document found in an earlier turn without inventing an ID',async()=>{
  await tokens();let model=0;
  provider=(url)=>{
    if(url.includes('drive/v3/'))return response({files:[{id:'doc-one',name:'План',mimeType:'application/vnd.google-apps.document'}]});
    if(url.includes('docs.googleapis.com/'))return response({title:'План',body:{content:[{paragraph:{elements:[{textRun:{content:'Текст плана'}}]}}]}});
    if(++model===1)return toolCall('drive_search',{query:'План'});
    if(model===2)return textReply('Нашёл документ «План».');
    if(model===3)return toolCall('docs_read',{id:'doc-one'},'read');
    return textReply('В документе: Текст плана.');
  };
  let r=res();await alice(request('Найди документ План'),r);
  const req=request('Прочитай его');req.body.session.message_id=2;r=res();await alice(req,r);assert.match(r.body.response.text,/Текст плана/);
});

test('unified slow response is delivered through the existing bridge without a second model call',async()=>{
  const pair=await bindVoice({code:await voicePairing(owner),secret:process.env.ALICE_WEBHOOK_SECRET},'test-ip');await homeHeartbeat(owner);
  let release,models=0;const held=new Promise(resolve=>{release=resolve;});
  provider=async()=>{models++;await held;return textReply('Готовый ответ единого агента.');};
  const r=res();await alice(request('Объясни принцип работы ракеты'),r);assert.equal(r.body.response.text,'Обрабатываю запрос.');
  release();await Promise.all(background);
  const ready=res();await voiceNext({method:'POST',headers:{authorization:`Bearer ${pair.token}`},body:{lights:true,ready:true}},ready);
  assert.ok(ready.body.reply_code);assert.equal(models,1);
  const answer=res();await alice(request('готовый ответ'),answer);assert.equal(answer.body.response.text,'Готовый ответ единого агента.');
});


test('a verified reminder result survives a subsequent model failure',async()=>{
  await tokens();let model=0,writes=0;
  provider=(url,opts)=>{
    if(url.includes('googleapis.com/calendar/')){writes++;return response({id:JSON.parse(opts.body).id});}
    return ++model===1?toolCall('prepare_reminder',{title:'Позвонить',when:new Date(Date.now()+86400000).toISOString()}):response({error:'provider failed'},503);
  };
  const r=res();await alice(request('Напомни завтра позвонить'),r);assert.match(r.body.response.text,/Напоминание создано/);assert.equal(writes,1);
});
