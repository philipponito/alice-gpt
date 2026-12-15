import { randomUUID } from 'node:crypto';
import { redis, seal, unseal } from './store.mjs';
import { accessToken, SCOPES } from './google-oauth.mjs';

const pendingKey = owner => `alice:reminder:pending:${owner}`;
// The agent selects title/time; this guard checks only the user's current write
// request. Calendar phrasing is just as explicit as "добавь событие".
export function reminderRequested(question) {
  const text=String(question).trim();
  if (/(?<![а-яё])не\s+(?:напом|созда|добав|запланир|постав|устан|запис|внес)/i.test(text)) return false;
  const command=/^(?:алиса[, ]+)?(?:пожалуйста[, ]+)?(?:(напомни|создай|добавь|запланируй|поставь|установи|запиши|внеси)|(?:прошу|можешь)\s+(?:мне\s+)?(напомнить|создать|добавить|запланировать|поставить|установить|записать|внести))(?=\s|[,.!?]|$)(.*)$/i.exec(text);
  if (!command) return false;
  if (/^напомн/i.test(command[1]||command[2])) return true;
  return /^\s+(?:мне\s+)?(?:напоминание|встречу|событие|запись|в\s+(?:(?:мой|гугл|google)\s+){0,2}календарь)(?=\s|[,.!?]|$)/i.test(command[3]);
}
export function reminderTimeAnswer(question) {
  const partOfDay='(?:с утра|утром|дн[её]м|в обед|вечером|ночью)';
  const advance='(?:за сутки|за день|накануне)';
  if(new RegExp('^(?:'+advance+'\\s+)?'+partOfDay+'(?:\\s+'+advance+')?[.!]?$','i').test(String(question).trim()))return true;
  const hour='(?:[01]?\\d|2[0-3]|ноль|час|один|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать|тринадцать|четырнадцать|пятнадцать|шестнадцать|семнадцать|восемнадцать|девятнадцать|двадцать(?:\\s+(?:один|два|три))?)';
  return new RegExp('^(?:давай\\s+)?(?:в\\s+|на\\s+)?'+hour+'(?::[0-5]\\d)?(?:\\s+час(?:а|ов)?)?(?:\\s+(?:утра|дня|вечера|ночи))?(?:[, ]+пожалуйста)?[.!]?$','i').test(String(question).trim());
}
export function validateReminder(args, minimumLead = 60000) {
  if (!args || Object.keys(args).sort().join(',') !== 'title,when' || typeof args.title !== 'string' ||
      !args.title.trim() || args.title.length > 160 || /[\r\n\x00-\x1f]/.test(args.title) ||
      typeof args.when !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(args.when)) throw new Error('invalid_reminder');
  const timestamp = Date.parse(args.when);
  if (!Number.isFinite(timestamp) || timestamp < Date.now() + minimumLead || timestamp > Date.now() + 366 * 86400000) throw new Error('invalid_reminder');
  return { title: args.title.trim(), when: args.when, id: randomUUID().replaceAll('-', '') };
}
export function validateCalendarEvent(args) {
  if(!args || Object.keys(args).sort().join(',')!=='all_day,event_start,notify_at,title' ||
      typeof args.all_day!=='boolean' || !Array.isArray(args.notify_at) || args.notify_at.length>3) {
    throw new Error('invalid_reminder');
  }
  let start=args.event_start;
  if(args.all_day) {
    if(typeof start!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
        !Number.isFinite(Date.parse(start)) || new Date(start).toISOString().slice(0,10)!==start) throw new Error('invalid_reminder');
    start+='T00:00:00+03:00';
  }
  const item=validateReminder({title:args.title,when:start},args.all_day?-86400000:60000);
  const notifications=args.notify_at.map(when=>{
    if(typeof when!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(when)) throw new Error('invalid_reminder');
    const time=Date.parse(when),minutes=Math.round((Date.parse(item.when)-time)/60000);
    if(!Number.isFinite(time) || time<Date.now()+5000 || minutes<0 || minutes>40320) throw new Error('invalid_reminder');
    return {when,minutes};
  });
  const minutes=[...new Set([...(args.all_day?[]:[30,0]),...notifications.map(value=>value.minutes)])].sort((a,b)=>b-a);
  return {...item,allDay:args.all_day,eventDate:args.all_day?args.event_start:undefined,notificationMinutes:minutes,
    notificationTimes:notifications.map(value=>value.when)};
}
// Only a complete, explicit relative-time reminder is eligible for the fast path.
// Other phrasing stays with the conversational agent; quoted/negative requests do not write.
export function relativeReminder(question, receivedAt = Date.now()) {
  const text=String(question).trim().replace(/[.!?]+$/, '');
  const match=/^(?:пожалуйста,?\s+)?напомни(?:\s+мне)?\s+(.+)$/i.exec(text);
  if(!match || /[«»"\n]/.test(text))return null;
  const number='(?:[1-9]\\d{0,2}|одну|один|две|два|три|четыре|пять|десять|пятнадцать|двадцать|тридцать|сорок|шестьдесят)';
  const tail=new RegExp(`^(.+?)\\s+через\\s+(${number})\\s+(минут(?:у|ы)?|час(?:а|ов)?)$`,'i').exec(match[1]);
  const head=new RegExp(`^через\\s+(${number})\\s+(минут(?:у|ы)?|час(?:а|ов)?)\\s+(.+)$`,'i').exec(match[1]);
  if(!tail&&!head)return null;
  const title=(tail?tail[1]:head[3]).trim();
  if(/(?<![а-яё])(?:через|завтра|сегодня|послезавтра|ежедневно|кажды[йе]|каждую)(?![а-яё])/i.test(title))return null;
  const value=(tail?tail[2]:head[1]).toLowerCase(), unit=(tail?tail[3]:head[2]).toLowerCase();
  const words={одну:1,один:1,две:2,два:2,три:3,четыре:4,пять:5,десять:10,пятнадцать:15,двадцать:20,тридцать:30,сорок:40,шестьдесят:60};
  const amount=Number(value)||words[value];
  const timestamp=receivedAt+amount*(unit.startsWith('час')?3600000:60000);
  if(timestamp < Date.now()+5000)throw new Error('relative_reminder_expired');
  return validateReminder({title,when:new Date(timestamp).toISOString()},5000);
}
export async function presentReminder(owner, session, reminder) {
  if (!session) throw new Error('invalid_session');
  const k = pendingKey(owner);
  // Replaying the same response never re-arms a consumed confirmation.
  const [ok] = await redis([['SET', `${k}:shown:${reminder.id}`, '1', 'NX', 'EX', 600]]);
  if (ok) await redis([['SET', k, seal({ ...reminder, session }, k), 'EX', 300]]);
  const time = new Intl.DateTimeFormat('ru-RU', { timeZone:'Europe/Moscow', dateStyle:'full', timeStyle:'short' }).format(new Date(reminder.when));
  return `Создать напоминание «${reminder.title}» на ${time} по московскому времени? Уведомления за 30 минут и в указанное время. Скажите «подтверждаю» или «отмена».`;
}
export async function claimReminder(owner, session) {
  const k = pendingKey(owner);
  // Atomically consume once. A confirmation in a different Alice session cannot create it.
  const [raw] = await redis([['GETDEL', k]]);
  if (!raw) return null;
  const item = unseal(raw, k);
  if (!session || item.session !== session) return null;
  return item;
}
export async function cancelReminder(owner) { await redis([['DEL', pendingKey(owner)]]); }
export async function createReminder(owner, item) {
  const token = await accessToken(owner, SCOPES.reminders);
  const start = new Date(item.when), end = new Date(start.getTime() + 15 * 60000);
  const boundary=item.allDay
    ? {start:{date:item.eventDate},end:{date:new Date(Date.parse(item.eventDate+'T00:00:00Z')+86400000).toISOString().slice(0,10)}}
    : {start:{dateTime:start.toISOString()},end:{dateTime:end.toISOString()}};
  const description=item.notificationTimes
    ? 'Вы просили напомнить о событии «'+item.title+'», запланированном на '+new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'long'}).format(start)+'. Не забудьте.'
    : undefined;
  const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none', {
    method:'POST', redirect:'error', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' },
    body:JSON.stringify({ id:item.id, summary:item.title, description, ...boundary,
      reminders:{useDefault:false, overrides:(item.notificationMinutes || [30,0]).map(minutes=>({method:'popup',minutes}))} }),
    signal:AbortSignal.timeout(6500)
  });
  if (!r.ok) {
    const data=await r.json().catch(()=>({}));
    const reason=data.error?.errors?.[0]?.reason;
    const knownReasons=['badRequest','invalid','forbidden','insufficientPermissions','quotaExceeded','rateLimitExceeded','userRateLimitExceeded','dailyLimitExceeded','notFound','authError'];
    console.warn('calendar_create_failed',JSON.stringify({status:r.status,reason:knownReasons.includes(reason)?reason:'unknown'}));
    throw new Error(r.status===400?'calendar_invalid_request':r.status===401?'reauthorize':r.status===403?'google_permission':'reminder_unknown');
  }
  const data = await r.json();
  if (data.id !== item.id) throw new Error('reminder_unknown');
  if(item.notificationTimes) {
    const format=value=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'}).format(new Date(value));
    const date=item.allDay?new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'long'}).format(start)+' — весь день':format(item.when);
    const notices=item.notificationTimes.length?' Уведомление '+item.notificationTimes.map(format).join(', ')+'.':'';
    return `Напоминание создано. «${item.title}» — ${date}.${notices}`;
  }
  return 'Напоминание создано. Уведомления установлены за 30 минут и в назначенное время.';
}
