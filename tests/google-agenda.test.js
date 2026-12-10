const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const base = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(base, 'server/google.js'), 'utf8');
const clientSource = fs.readFileSync(path.join(base, 'client/src/pages/Calendrier.jsx'), 'utf8');
const endpointSource = fs.readFileSync(path.join(base, 'server/server.js'), 'utf8');
const event = (id, summary, dateTime, extra = {}) => ({ id, summary, start: { dateTime }, ...extra });
const normalize = JSON.parse.bind(JSON);
const plain = x => normalize(JSON.stringify(x));
const start = '2027-07-11', end = '2027-08-15';
function harness({ noToken = false, fail = false, calendars, pages, second = [] } = {}) {
  const reads = [], writes = [];
  class OAuth2 { setCredentials() {} on() {} }
  const defaultCalendars = [
    { id: 'private-other', summary: 'All unrelated calendar' },
    { id: 'main', summary: 'ProtecToit Personnel', primary: true },
    { id: 'prod', summary: 'Calendrier ProtecToit Vente/Production' },
  ];
  const db = {
    get: async (sql, p) => {
      reads.push([sql, p]);
      if (sql.includes('google_calendar_id') || p?.[0] === 'google_calendar_id') return { value: 'main' };
    },
    run: async (...x) => { writes.push(x); },
  };
  const cal = {
    calendarList: { list: async (params, opts) => {
      reads.push(['calendarList', params, opts]);
      if (calendars === 'error') throw new Error('private diagnostic');
      return { data: { items: calendars || defaultCalendars } };
    } },
    events: { list: async (params, opts) => {
      reads.push(['events', params, opts]);
      if (params.calendarId === 'prod') {
        if (fail) throw new Error('never expose secret or payload');
        return { data: { items: second } };
      }
      const list = pages || [
        { items: [
          event('timed', 'Rendez-vous', '2027-07-13T01:30:00Z', { description: 'DO NOT EXPOSE', attendees: ['DO NOT EXPOSE'] }),
          event('private', 'DO NOT EXPOSE', '2027-07-12T15:00:00Z', { visibility: 'private' }),
          event('confidential', 'DO NOT EXPOSE', '2027-07-12T16:00:00Z', { visibility: 'confidential' }),
          event('cancelled', 'DO NOT EXPOSE', '2027-07-12T16:00:00Z', { status: 'cancelled' }),
        ], nextPageToken: 'next' },
        { items: [{ id: 'allday', summary: 'Deux jours', start: { date: '2027-07-15' }, end: { date: '2027-07-17' } }] }
      ];
      return { data: list[params.pageToken ? 1 : 0] || { items: [] } };
    } },
  };
  const context = vm.createContext({
    require: name => name === 'googleapis' ? { google: { auth: { OAuth2 }, calendar: () => cal } }
      : name === './database' ? db : { getSecret: async () => noToken ? null : '{"access_token":"synthetic-only"}', setSecret: async (...x) => writes.push(x) },
    process: { env: { GOOGLE_CLIENT_ID: 'mock', GOOGLE_CLIENT_SECRET: 'mock' } },
    console, module: { exports: {} },
  });
  vm.runInContext(source, context);
  return { google: context.module.exports, context, reads, writes };
}
test('only two allowlisted calendars, date window and paging, no writes', async () => {
  const h = harness({ second: [event('private', 'Same ID, other calendar', '2027-07-14T13:00:00Z')] });
  const r = await h.google.agendaView(start, end);
  assert.deepEqual(plain(r.sources.map(s => [s.key, s.status, s.active])), [['personnel','ok',true],['vente','ok',false]]);
  const requests = h.reads.filter(x => x[0] === 'events').map(x => x[1]);
  assert.deepEqual(requests.map(x => x.calendarId).sort(), ['main','main','prod']);
  assert.equal(requests[0].timeMin, '2027-07-11T04:00:00.000Z');
  assert.equal(requests[0].timeMax, '2027-08-16T04:00:00.000Z');
  assert.equal(requests[0].singleEvents, true);
  assert.match(requests[0].fields, /visibility/);
  assert.doesNotMatch(requests[0].fields, /attendees|description/);
  assert.equal(h.writes.length, 0);
  assert.equal(r.events.find(e=>e.google_source==='vente').google_event_id, null);
});
test('timezone, privacy and all-day coverage are preserved', async () => {
  const { events } = await harness().google.agendaView(start, end);
  assert.doesNotMatch(JSON.stringify(events), /DO NOT EXPOSE/);
  const timed = events.find(e => e.google_event_id === 'timed');
  assert.equal(timed.date_debut, '2027-07-12');
  assert.equal(timed.heure, '21:30');
  assert.equal(events.filter(e=>e.titre==='Occupé (privé)').length, 2);
  assert.deepEqual(plain(events.filter(e=>e.all_day).map(e=>e.date_debut)), ['2027-07-15','2027-07-16']);
});
test('invalid and overlong windows make zero calls', async () => {
  const h = harness();
  for (const dates of [[[],end],[start,'2027-07-00'],['2027-02-31',end],['2027-07-01','2027-08-12'],[start,'2027-07-02']]) {
    assert.equal(await h.google.agendaView(...dates), null);
  }
  assert.equal(h.reads.length, 0);
});
test('missing scope, ambiguous calendars and partial failures do not use another calendar', async () => {
  const disconnected = await harness({ noToken: true }).google.agendaView(start,end);
  assert.deepEqual(plain(disconnected), {events:[], sources:[]});
  const filtered = await harness({ calendars: [{id:'unrelated',summary:'Different'},{id:'a',summary:'Calendrier ProtecToit Vente/Production'},{id:'b',summary:'Calendrier ProtecToit Vente/Production'}] }).google.agendaView(start,end);
  assert.deepEqual(plain(filtered.sources.map(s=>s.status)), ['missing','ambiguous']);
  const partial = await harness({ fail:true }).google.agendaView(start,end);
  assert.ok(partial.events.length > 0);
  assert.deepEqual(plain(partial.sources.map(s=>s.status)), ['ok','unavailable']);
  assert.doesNotMatch(JSON.stringify(partial), /secret|payload/);
});
test('authenticated route disables caching and rejects invalid input', async () => {
  let registration;
  const ctx = vm.createContext({ app: { get: (...args) => { registration = args; } }, auth: Symbol('auth'),
    google: harness().google, bad: (r, msg) => r.bad = msg });
  const startAt = endpointSource.indexOf("app.get('/api/google/agenda'");
  vm.runInContext(endpointSource.slice(startAt, endpointSource.indexOf('\n});',startAt)+4), ctx);
  assert.equal(registration[1], ctx.auth);
  const headers = {};
  const res = { set: (k,v) => headers[k]=v, json: v => res.value=v };
  await registration[2]({ query: { debut: start, fin: end } }, res);
  assert.equal(headers['Cache-Control'], 'private, no-store');
  assert.equal(res.value.sources.length, 2);
  await registration[2]({ query: { debut: undefined, fin: end } }, res);
  assert.equal(res.bad, 'Période de calendrier invalide');
});
test('client joins matching CRM entries, preserves CRM editing data and leaves other sources distinct', () => {
  const ctx = vm.createContext({});
  vm.runInContext(clientSource.slice(clientSource.indexOf('function mergeAgenda('), clientSource.indexOf('\nconst chipStyle')), ctx);
  const native = [
    { id:1, google_event_id:'linked', titre:'CRM original', date_debut:'2027-07-11', client_id:10 },
    { id:2, google_event_id:'private', titre:'old copied private', date_debut:'2027-07-11' },
    { id:3, date_debut:'2027-07-12' },
  ];
  const remote = [
    { id:'live', google_event_id:'linked', titre:'Google edit', date_debut:'2027-07-13', heure:'09:30', google_first_day:true, google_source:'personnel' },
    { id:'busy', google_event_id:'private', titre:'Occupé (privé)', google_first_day:true, google_private:true },
    { id:'vente', google_event_id:null, titre:'Autre agenda', google_read_only:true },
  ];
  const out = ctx.mergeAgenda(native, remote);
  assert.deepEqual(plain(out.map(e=>e.id)), [3,1,'busy','vente']);
  assert.equal(out[1].titre, 'Google edit');
  assert.equal(out[1].crm_title, 'CRM original');
  assert.equal(out[1].client_id, 10);
  assert.equal(out[1].date_debut, '2027-07-13');
  assert.doesNotMatch(JSON.stringify(out), /old copied private/);
});
