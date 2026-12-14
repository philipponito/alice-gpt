import { randomUUID } from 'node:crypto';
import { redis, seal, unseal } from './store.mjs';
import { accessToken, SCOPES } from './google-oauth.mjs';

const pendingKey = owner => `alice:reminder:pending:${owner}`;
// The agent selects title/time; this guard checks only the user's current write
// request. Calendar phrasing is just as explicit as "добавь событие".
export function reminderRequested(question) {
  const text=String(question).trim();
  if (/(?<![а-яё])не\s+(?:напом|созда|добав|запланир|постав|запис|внес)/i.test(text)) return false;
  const command=/^(?:алиса[, ]+)?(?:пожалуйста[, ]+)?(?:(напомни|создай|добавь|запланируй|поставь|запиши|внеси)|(?:прошу|можешь)\s+(?:мне\s+)?(напомнить|создать|добавить|запланировать|поставить|записать|внести))(?=\s|[,.!?]|$)(.*)$/i.exec(text);
  if (!command) return false;
  if (/^напомн/i.test(command[1]||command[2])) return true;
  return /^\s+(?:мне\s+)?(?:напоминание|встречу|событие|запись|в\s+(?:(?:мой|гугл|google)\s+){0,2}календарь)(?=\s|[,.!?]|$)/i.test(command[3]);
}
export function reminderTimeAnswer(question) {
  const hour='(?:[01]?\\d|2[0-3]|ноль|час|один|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать|тринадцать|четырнадцать|пятнадцать|шестнадцать|семнадцать|восемнадцать|девятнадцать|двадцать(?:\\s+(?:один|два|три))?)';
  return new RegExp('^(?:давай\\s+)?(?:в\\s+|на\\s+)?'+hour+'(?::[0-5]\\d)?(?:\\s+час(?:а|ов)?)?(?:\\s+(?:утра|дня|вечера|ночи))?(?:[, ]+пожалуйста)?[.!]?$','i').test(String(question).trim());
}
export function reminderTimeQuestion(question) {
  if(!reminderRequested(question))return null;
  const parts=String(question).split(/\s+(?:о\s+том[, ]*\s*что|что|про)\s+/i);
  if(parts.length<2)return null;
  const head=parts[0],event=parts.slice(1).join(' ');
  const ordinals=['первого','второго','третьего','четвёртого','пятого','шестого','седьмого','восьмого','девятого','десятого','одиннадцатого','двенадцатого','тринадцатого','четырнадцатого','пятнадцатого','шестнадцатого','семнадцатого','восемнадцатого','девятнадцатого','двадцатого'];
  const spoken='(?:(?:двадцать|тридцать)\\s+)?(?:'+ordinals.map(word=>word.replaceAll('ё','[её]')).join('|')+'|тридцатого)';
  const date=new RegExp('(?<![а-яё\\d])((?:[12]?\\d|3[01])(?:-?(?:го|е))?|'+spoken+')\\s+(числа|январ[ья]|феврал[ья]|марта?|апрел[ья]|ма[йя]|июн[ья]|июл[ья]|августа?|сентябр[ья]|октябр[ья]|ноябр[ья]|декабр[ья])','i');
  const reminderDate=date.exec(head),eventDate=date.exec(event);
  if(!reminderDate || !eventDate)return null;
  const dayNumber=value=>{
    if(/^\d/.test(value))return parseInt(value,10);
    const words=value.toLowerCase().split(/\s+/),last=words.at(-1);
    return (words.length>1?(words[0]==='двадцать'?20:30):0)+(last==='тридцатого'?30:ordinals.findIndex(word=>word.replaceAll('ё','е')===last.replaceAll('ё','е'))+1);
  };
  const sameDay=dayNumber(reminderDate[1])===dayNumber(eventDate[1]);
  const sameMonth=reminderDate[2].toLowerCase()===eventDate[2].toLowerCase() || /числа/i.test(reminderDate[2]+eventDate[2]);
  if(sameDay&&sameMonth)return null;
  const clock=/(?:\d{1,2}:\d{2}|(?:в|на)\s+\d{1,2}(?:\s|$)|(?:в|на)\s+(?:один|час|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать|двадцать)|через\s+.+(?:минут|час))/i;
  return clock.test(head)?null:`Во сколько ${reminderDate[0]} напомнить?`;
}
export function validateReminder(args, minimumLead = 60000) {
  if (!args || Object.keys(args).sort().join(',') !== 'title,when' || typeof args.title !== 'string' ||
      !args.title.trim() || args.title.length > 160 || /[\r\n\x00-\x1f]/.test(args.title) ||
      typeof args.when !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(args.when)) throw new Error('invalid_reminder');
  const timestamp = Date.parse(args.when);
  if (!Number.isFinite(timestamp) || timestamp < Date.now() + minimumLead || timestamp > Date.now() + 366 * 86400000) throw new Error('invalid_reminder');
  return { title: args.title.trim(), when: args.when, id: randomUUID().replaceAll('-', '') };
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
  const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none', {
    method:'POST', redirect:'error', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' },
    body:JSON.stringify({ id:item.id, summary:item.title, start:{dateTime:start.toISOString()}, end:{dateTime:end.toISOString()},
      reminders:{useDefault:false, overrides:[{method:'popup',minutes:30},{method:'popup',minutes:0}]} }),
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
  return 'Напоминание создано. Уведомления установлены за 30 минут и в назначенное время.';
}
