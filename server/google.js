const { google } = require('googleapis');
const db = require('./database');
const { getSecret, setSecret } = require('./lib');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3001/api/google/callback';
const SCOPE_CALENDAR = 'https://www.googleapis.com/auth/calendar';
const SCOPE_DRIVE = 'https://www.googleapis.com/auth/drive.readonly';
const SCOPE_GMAIL = 'https://www.googleapis.com/auth/gmail.send';
const SCOPES = [SCOPE_CALENDAR, SCOPE_DRIVE, SCOPE_GMAIL];
let lastAuthError = null;
const CRM_CALENDAR_NAME = 'CRM ProtecToit';

function configured() {
  return !!(CLIENT_ID && CLIENT_SECRET);
}

function oauthClient() {
  return new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);
}

async function getStoredTokens() {
  const raw = await getSecret('google_tokens'); // chiffré au repos
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function saveTokens(tokens) {
  await setSecret('google_tokens', JSON.stringify(tokens));
}

async function getAuthedClient() {
  if (!configured()) return null;
  const tokens = await getStoredTokens();
  if (!tokens) return null;
  const client = oauthClient();
  client.setCredentials(tokens);
  client.on('tokens', async (newTokens) => {
    await saveTokens({ ...tokens, ...newTokens });
  });
  return client;
}

function getAuthUrl(state) {
  if (!configured()) throw new Error('Google Calendar non configuré (variables GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET manquantes)');
  const client = oauthClient();
  return client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES, include_granted_scopes: true, ...(state ? { state } : {}) });
}

async function handleCallback(code) {
  const client = oauthClient();
  const { tokens } = await client.getToken(code);
  const previous = await getStoredTokens();
  await saveTokens({ ...previous, ...tokens, refresh_token: tokens.refresh_token || previous?.refresh_token });
  lastAuthError = null;
}

async function disconnect() {
  await db.run('DELETE FROM settings WHERE key = ?', ['google_tokens']);
  await db.run('DELETE FROM settings WHERE key = ?', ['google_calendar_id']);
  await db.run('UPDATE evenements SET google_event_id = NULL');
}

async function status() {
  const tokens = await getStoredTokens();
  const calendarId = tokens ? await getActiveCalendarId() : null;
  const granted = (tokens?.scope || '').split(/\s+/);
  const has = scope => granted.includes(scope);
  return { configured: configured(), connected: !!tokens, calendarSelected: !!calendarId, calendar: has(SCOPE_CALENDAR), drive: has(SCOPE_DRIVE), gmail: has(SCOPE_GMAIL), authError: lastAuthError };
}

function calendarApi(client) {
  return google.calendar({ version: 'v3', auth: client });
}

async function getActiveCalendarId() {
  const row = await db.get('SELECT value FROM settings WHERE key = ?', ['google_calendar_id']);
  return row ? row.value : null;
}

async function setCalendarId(calendarId) {
  await db.run('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    ['google_calendar_id', calendarId]);
}

// Liste les calendriers Google de l'utilisateur pour qu'il choisisse lequel utiliser
// (au lieu d'imposer l'agenda principal, qui contiendrait des événements personnels).
async function listCalendars() {
  const client = await getAuthedClient();
  if (!client) return [];
  const cal = calendarApi(client);
  const { data } = await cal.calendarList.list({ minAccessRole: 'writer' });
  const activeId = await getActiveCalendarId();
  return (data.items || []).map(c => ({
    id: c.id, name: c.summary, primary: !!c.primary, selected: c.id === activeId
  }));
}

async function createDedicatedCalendar() {
  const client = await getAuthedClient();
  if (!client) throw new Error('Google Calendar non connecté');
  const cal = calendarApi(client);
  const created = await cal.calendars.insert({ requestBody: { summary: CRM_CALENDAR_NAME, timeZone: 'America/Toronto' } });
  await setCalendarId(created.data.id);
  return created.data.id;
}

function eventTitle(ev) {
  const who = ev.nom ? `${ev.prenom || ''} ${ev.nom}`.trim() : '';
  return who ? `${ev.titre} — ${who}` : ev.titre;
}

// CRM event date and time are wall-clock values in Québec, not server time.
const APPOINTMENT_ZONE = 'America/Toronto';
const appointmentClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: APPOINTMENT_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function appointmentLocalParts(instant) {
  const p = Object.fromEntries(appointmentClock.formatToParts(instant).map(({type, value}) => [type, value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, seconds: p.second };
}
function appointmentInstant(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    throw new Error('Date ou heure de rendez-vous invalide');
  }
  const wall = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(wall)) throw new Error('Date ou heure de rendez-vous invalide');
  // Use offsets observed before/after this date to handle transition days.
  const candidates = [wall - 86400000, wall + 86400000].map(ms => {
    const p = appointmentLocalParts(new Date(ms));
    const localAsUtc = Date.parse(`${p.date}T${p.time}:${p.seconds}Z`);
    return wall - (localAsUtc - ms);
  }).sort((a, b) => a - b);
  const ms = candidates.find(candidate => {
    const p = appointmentLocalParts(new Date(candidate));
    return p.date === date && p.time === time;
  });
  if (ms === undefined) throw new Error('Date ou heure de rendez-vous invalide à Montréal');
  return new Date(ms);
}

function toGoogleEvent(ev) {
  const date = ev.date_debut;
  const time = ev.heure || '09:00';
  const startDate = appointmentInstant(date, time);
  const end = new Date(startDate.getTime() + 60 * 60 * 1000);
  return {
    summary: eventTitle(ev),
    description: ev.ville ? `Secteur : ${ev.ville}` : undefined,
    start: { dateTime: startDate.toISOString(), timeZone: APPOINTMENT_ZONE },
    end: { dateTime: end.toISOString(), timeZone: APPOINTMENT_ZONE }
  };
}

async function syncEventOut(ev) {
  const client = await getAuthedClient();
  const calendarId = await getActiveCalendarId();
  if (!client || !calendarId) return;
  const cal = calendarApi(client);
  const body = toGoogleEvent(ev);
  if (ev.google_event_id) {
    await cal.events.update({ calendarId, eventId: ev.google_event_id, requestBody: body });
  } else {
    const { data } = await cal.events.insert({ calendarId, requestBody: body });
    await db.run('UPDATE evenements SET google_event_id=? WHERE id=?', [data.id, ev.id]);
  }
}

async function deleteEventOut(ev) {
  const client = await getAuthedClient();
  const calendarId = await getActiveCalendarId();
  if (!client || !calendarId || !ev.google_event_id) return;
  const cal = calendarApi(client);
  await cal.events.delete({ calendarId, eventId: ev.google_event_id }).catch(() => {});
}


const GOOGLE_AGENDA_CALENDARS = [
  { key: 'personnel', label: 'Personnel', name: 'ProtecToit Personnel' },
  { key: 'vente', label: 'Vente/Production', name: 'Calendrier ProtecToit Vente/Production' },
];

const calendarName = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
const DAYS_MS = 86_400_000;
function dateDayMs(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : NaN;
}
const keyFromDay = ms => new Date(ms).toISOString().slice(0, 10);
function agendaBounds(first, last) {
  const fromDay = dateDayMs(first);
  const toDay = dateDayMs(last);
  if (!Number.isFinite(fromDay) || !Number.isFinite(toDay) || toDay < fromDay || toDay - fromDay >= 42 * DAYS_MS) return null;
  return {
    fromDay, toDay,
    timeMin: appointmentInstant(first, '00:00').toISOString(),
    timeMax: appointmentInstant(keyFromDay(toDay + DAYS_MS), '00:00').toISOString(),
  };
}

function visibleAgendaRows(event, source, active, { fromDay, toDay }) {
  if (!event?.id || event.status === 'cancelled') return [];
  const allDay = Boolean(event.start?.date);
  const isPrivate = ['private', 'confidential'].includes(event.visibility);
  let first, last, time;
  if (allDay) {
    first = dateDayMs(event.start.date);
    last = Math.max(first, dateDayMs(event.end?.date) - DAYS_MS || first);
  } else {
    const start = Date.parse(event.start?.dateTime);
    if (!Number.isFinite(start)) return [];
    const parts = appointmentLocalParts(new Date(start));
    time = parts.time;
    first = dateDayMs(parts.date);
    const end = Date.parse(event.end?.dateTime);
    last = end > start
      ? dateDayMs(appointmentLocalParts(new Date(end - 1)).date)
      : first;
  }
  if (!Number.isFinite(first) || !Number.isFinite(last)) return [];
  const rows = [];
  for (let day = Math.max(first, fromDay); day <= Math.min(last, toDay); day += DAYS_MS) {
    const date_debut = keyFromDay(day);
    rows.push({
      id: 'google:' + source.key + ':' + event.id + ':' + date_debut,
      google_event_id: active ? event.id : null,
      titre: isPrivate ? 'Occupé (privé)' : String(event.summary || 'Événement Google').slice(0, 300),
      type: 'rdv', date_debut, heure: day === first ? time || null : null,
      google_source: source.key, google_label: source.label,
      google_private: isPrivate, google_read_only: true, all_day: allDay,
      google_first_day: day === first,
    });
  }
  return rows;
}

async function listAgendaCalendars(cal) {
  const out = [];
  let pageToken;
  for (let page = 0; page < 10; page++) {
    const { data } = await cal.calendarList.list({
      minAccessRole: 'reader', maxResults: 250, pageToken,
      fields: 'nextPageToken,items(id,summary,summaryOverride,primary)',
    }, { timeout: 6_000 });
    out.push(...(data.items || []));
    pageToken = data.nextPageToken;
    if (!pageToken) return out;
  }
  throw new Error('Liste Google Calendar trop longue');
}

async function readAgendaSource(cal, calendarId, source, activeId, bounds) {
  const rows = [];
  let pageToken;
  for (let page = 0; page < 6; page++) {
    const { data } = await cal.events.list({
      calendarId, timeMin: bounds.timeMin, timeMax: bounds.timeMax, timeZone: APPOINTMENT_ZONE,
      maxResults: 250, pageToken, singleEvents: true, orderBy: 'startTime', showDeleted: false,
      fields: 'nextPageToken,items(id,status,start,end,summary,visibility)',
    }, { timeout: 6_000 });
    for (const e of data.items || []) rows.push(...visibleAgendaRows(e, source, calendarId === activeId, bounds));
    pageToken = data.nextPageToken;
    if (!pageToken) return rows;
  }
  throw new Error('Période Google Calendar trop chargée');
}

async function agendaView(first, last) {
  const bounds = agendaBounds(first, last);
  if (!bounds) return null;
  const client = await getAuthedClient();
  if (!client) return { events: [], sources: [] };
  const activeId = await getActiveCalendarId();
  const cal = calendarApi(client);
  let available;
  try {
    available = await listAgendaCalendars(cal);
  } catch {
    return { events: [], sources: GOOGLE_AGENDA_CALENDARS.map(({ key, label }) => ({ key, label, status: 'unavailable' })) };
  }
  const results = await Promise.all(GOOGLE_AGENDA_CALENDARS.map(async source => {
    const { key, label } = source;
    const wanted = calendarName(source.name);
    const matching = available.filter(c => c.id && [c.summary, c.summaryOverride].some(n => calendarName(n) === wanted));
    const chosen = matching.length === 1 ? matching[0] :
      key === 'personnel' && matching.filter(c => c.primary).length === 1 ? matching.find(c => c.primary) : null;
    if (!chosen) return { key, label, status: matching.length ? 'ambiguous' : 'missing', events: [] };
    try {
      const events = await readAgendaSource(cal, chosen.id, source, activeId, bounds);
      return { key, label, status: 'ok', active: chosen.id === activeId, events };
    } catch {
      return { key, label, status: 'unavailable', events: [] };
    }
  }));
  return {
    events: results.flatMap(r => r.events),
    sources: results.map(({ events, ...source }) => source),
  };
}

async function syncAll() {
  const client = await getAuthedClient();
  if (!client) return { ok: false, message: 'Google Calendar non connecté' };
  const calendarId = await getActiveCalendarId();
  if (!calendarId) return { ok: false, message: 'Choisissez un calendrier Google avant de synchroniser' };
  const cal = calendarApi(client);

  // Ne pousser que les événements jamais encore envoyés à Google (évite de tout renvoyer à chaque sync)
  const aEnvoyer = await db.all('SELECT * FROM evenements WHERE google_event_id IS NULL');
  for (const ev of aEnvoyer) {
    await syncEventOut(ev).catch(() => {});
  }

  const timeMin = new Date();
  timeMin.setMonth(timeMin.getMonth() - 1);
  const { data } = await cal.events.list({
    calendarId,
    timeMin: timeMin.toISOString(),
    maxResults: 250,
    singleEvents: true,
    orderBy: 'startTime'
  });

  let imported = 0;
  for (const gEvent of data.items || []) {
    if (!gEvent.start?.dateTime) continue;
    const existing = await db.get('SELECT id FROM evenements WHERE google_event_id = ?', [gEvent.id]);
    if (existing) continue;
    const dt = new Date(gEvent.start.dateTime);
    if (Number.isNaN(dt.getTime())) continue;
    const { date: date_debut, time: heure } = appointmentLocalParts(dt);
    await db.run(
      'INSERT INTO evenements (titre,type,date_debut,heure,google_event_id) VALUES (?,?,?,?,?)',
      [gEvent.summary || 'Événement Google', 'rdv', date_debut, heure, gEvent.id]
    );
    imported++;
  }

  return { ok: true, imported };
}

function driveApi(client) { return google.drive({ version: 'v3', auth: client }); }
function hasScope(tokens, scope) { return String(tokens?.scope || '').split(/\s+/).includes(scope); }
function noteAuthError(error) { lastAuthError = String(error?.message || error).replace(/(access_token|refresh_token|client_secret)=[^&\s]+/gi,'$1=[masqué]').slice(0,180); }
function clearAuthError() { lastAuthError = null; }
async function sendMail({to,subject,text,html}) {
  const client = await getAuthedClient();
  if (!client) throw new Error('Google non connecté');
  const fromTokens = await getStoredTokens();
  if (!hasScope(fromTokens,SCOPE_GMAIL)) throw new Error('Autorisation Gmail à accorder');
  const safe = value => String(value || '').replace(/[\r\n]+/g,' ');
  const boundary = 'crm-protectoit-'+require('crypto').randomBytes(12).toString('hex');
  const payload = ['To: '+safe(to),'Subject: =?UTF-8?B?'+Buffer.from(safe(subject),'utf8').toString('base64')+'?=','MIME-Version: 1.0','Content-Type: multipart/alternative; boundary="'+boundary+'"','','--'+boundary,'Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64','',Buffer.from(String(text || ''),'utf8').toString('base64'),'--'+boundary,'Content-Type: text/html; charset=UTF-8','Content-Transfer-Encoding: base64','',Buffer.from(String(html || '<pre>'+String(text||'').replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</pre>'),'utf8').toString('base64'),'--'+boundary+'--'].join('\r\n');
  const raw=Buffer.from(payload).toString('base64url');
  return google.gmail({version:'v1',auth:client}).users.messages.send({userId:'me',requestBody:{raw}});
}
module.exports = {
  configured, getAuthUrl, handleCallback, disconnect, status, syncEventOut, deleteEventOut, syncAll, getAuthedClient, driveApi, hasScope, noteAuthError, clearAuthError, sendMail, SCOPE_CALENDAR, SCOPE_DRIVE, SCOPE_GMAIL,
  listCalendars, setCalendarId, getActiveCalendarId, createDedicatedCalendar, agendaView
};
