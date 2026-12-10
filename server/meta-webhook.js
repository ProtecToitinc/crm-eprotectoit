'use strict';
// File durable pour les notifications officielles leadgen. Aucun renseignement client dans la file.
const db = require('./database');
const { getSetting, getSecret } = require('./lib');
const leads = require('./leads');

const active = () => process.env.META_LEADS_MODE === 'webhook';
const metaId = value => {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) return '';
  const s = String(value);
  return /^[1-9][0-9]{0,24}$/.test(s) ? s : '';
};
function parseEvents(body, pageId) {
  if (!pageId || body?.object !== 'page' || !Array.isArray(body.entry)) return [];
  const found = new Map();
  for (const entry of body.entry) {
    if (metaId(entry?.id) !== pageId || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (change?.field !== 'leadgen') continue;
      const v = change.value, id = metaId(v?.leadgen_id), form = metaId(v?.form_id);
      if (!id || !form || metaId(v.page_id) !== pageId || found.has(id)) continue;
      found.set(id, { id, pageId, form, ad: metaId(v.ad_id) });
    }
  }
  return [...found.values()];
}

// L’appelant a déjà authentifié le corps brut. Si SQLite échoue, Meta reçoit 503 et peut réessayer.
async function enqueue(body) {
  if (!active() || body?.object !== 'page' || !Array.isArray(body.entry) ||
      !body.entry.some(e => Array.isArray(e?.changes) && e.changes.some(c => c?.field === 'leadgen'))) return;
  const events = parseEvents(body, metaId(await getSetting('meta_page_id')));
  for (let i = 0; i < events.length; i += 100) {
    const batch = events.slice(i, i + 100);
    await db.run(`INSERT INTO meta_lead_events (lead_id, page_id, form_id, ad_id) VALUES ${batch.map(() => '(?,?,?,?)').join(',')}
      ON CONFLICT(lead_id) DO NOTHING`, batch.flatMap(e => [e.id, e.pageId, e.form, e.ad]));
  }
}

function failure(e) {
  if (+e?.code === 190) return 'Jeton formulaires expiré ou révoqué.';
  if ([10, 200, 294].includes(+e?.code)) return 'Meta refuse l’accès aux réponses du formulaire. Vérifier les permissions.';
  if (+e?.code === 100) return 'Meta ne donne pas accès à cette demande ou elle est indisponible.';
  return 'Impossible de lire la demande Meta; un nouvel essai est prévu.';
}

let running = false;
async function processQueue() {
  if (!active() || running) return;
  running = true;
  try {
    const pageId = metaId(await getSetting('meta_page_id'));
    const token = await getSecret('meta_leads_token'); // Ne jamais réutiliser le jeton Messenger dans ce mode.
    if (!pageId || !token) return;
    const due = await db.all(`SELECT * FROM meta_lead_events
      WHERE page_id=? AND done_at IS NULL AND retry_at <= datetime('now') ORDER BY retry_at, received_at LIMIT 10`, [pageId]);
    for (const event of due) {
      try {
        const data = await leads.graphGet(event.lead_id, token, { fields: 'id,created_time,field_data' });
        if (metaId(data.id) !== event.lead_id || !Array.isArray(data.field_data) || !data.field_data.length ||
            !data.field_data.every(f => typeof f?.name === 'string' && Array.isArray(f.values))) throw new Error('Réponses Meta manquantes');
        const lead = leads.normalize({
          id: event.lead_id, created_time: data.created_time || event.received_at.replace(' ', 'T') + 'Z',
          field_data: data.field_data, form_id: event.form_id, ad_id: event.ad_id
        }, 'meta');
        // Pas de message automatique ni de courriel pendant la mise en service; le prospect reste nouveau.
        await leads.ingestLead(lead, { quiet: true });
        await db.run("UPDATE meta_lead_events SET done_at=datetime('now'), last_error=NULL WHERE lead_id=?", [event.lead_id]);
      } catch (e) {
        const wait = Math.min(1440, 2 ** Math.min(11, event.attempts));
        await db.run("UPDATE meta_lead_events SET attempts=attempts+1, retry_at=datetime('now', ?), last_error=? WHERE lead_id=?",
          [`+${wait} minutes`, failure(e), event.lead_id]);
      }
    }
  } finally {
    running = false;
  }
}

async function status() {
  if (!active()) return { mode: 'poll' };
  const pageId = metaId(await getSetting('meta_page_id'));
  const [result, problem] = await Promise.all([
    db.get(`SELECT COUNT(CASE WHEN done_at IS NULL THEN 1 END) AS pending,
      MAX(received_at) AS last_received, MAX(done_at) AS last_ok FROM meta_lead_events WHERE page_id=?`, [pageId]),
    db.get(`SELECT last_error FROM meta_lead_events WHERE page_id=? AND done_at IS NULL AND last_error IS NOT NULL
      ORDER BY received_at DESC LIMIT 1`, [pageId])
  ]);
  const iso = s => s ? s.replace(' ', 'T') + 'Z' : null;
  return { mode: 'webhook', pending: result.pending, lastReceived: iso(result.last_received), lastOk: iso(result.last_ok), lastError: problem?.last_error || null };
}
module.exports = { active, parseEvents, enqueue, processQueue, status };
