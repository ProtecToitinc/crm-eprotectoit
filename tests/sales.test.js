'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./helpers');

let srv, token;
before(async () => { srv = await startServer(); token = await srv.login(); });
after(async () => { await srv.stop(); });
const api = (m, u, body) => srv.call(m, u, { token, body });

test('nouveau lead : tâche de rappel automatique, fermée dès que le lead est contacté', async () => {
  const { key } = (await api('GET', '/api/integrations/webhook')).data;
  const lead = await srv.call('POST', '/api/webhooks/leads', { body: { id: 'L1', full_name: 'Sophie Nouveau', phone_number: '5145550001' }, headers: { 'x-webhook-key': key } });
  assert.equal((await api('POST', '/api/relances/run')).status, 200);
  let a = (await api('GET', '/api/attention')).data;
  assert.equal(a.leads_nouveaux.length, 1);
  assert.ok(a.taches.some(t => /Sophie/.test(t.titre) && t.priorite === 'haute'));
  await api('POST', `/api/relances/run`); // idempotent
  const tasks = (await api('GET', '/api/taches')).data.filter(t => /Sophie/.test(t.titre));
  assert.equal(tasks.length, 1, 'pas de tâche en double');
  await api('POST', `/api/leads/${lead.data.id}/contact`, { resultat: 'joint' });
  await api('POST', '/api/relances/run');
  a = (await api('GET', '/api/attention')).data;
  assert.equal(a.leads_nouveaux.length, 0);
  assert.ok(!a.taches.some(t => /Sophie/.test(t.titre)), 'tâche fermée automatiquement');
});

test('soumission envoyée : relances à 2 et 6 jours, fermées quand la soumission est acceptée', async () => {
  const c = await api('POST', '/api/clients', { nom: 'Relance', prenom: 'Marc' });
  const o = await api('POST', '/api/opportunites', { client_id: c.data.id, titre: 'Nano', etape: 'soumission', valeur: 2000 });
  const q = await api('POST', '/api/quotes', { client_id: c.data.id, opportunite_id: o.data.id, montant: 2300, statut: 'envoyee', service: 'Nano' });
  await api('POST', '/api/relances/run');
  assert.ok(!(await api('GET', '/api/taches')).data.some(t => t.quote_id === q.data.id), 'rien le jour même');
  // Simule 7 jours écoulés
  const sqlite3 = require('../server/node_modules/sqlite3');
  await new Promise((res, rej) => { const d = new sqlite3.Database(srv.dbFile, e => e ? rej(e) : d.exec("UPDATE settings SET value=datetime('now','-30 days') WHERE key='relances_depuis'", () => d.run("UPDATE quotes SET created_at=datetime('now','-7 days') WHERE id=?", [q.data.id], err => { d.close(); err ? rej(err) : res(); }))); });
  await api('POST', '/api/relances/run');
  const keys = (await api('GET', '/api/taches')).data.filter(t => t.quote_id === q.data.id);
  assert.equal(keys.length, 2, 'relance 1 (2 j) + relance 2 (6 j)');
  const suivi = (await api('GET', '/api/suivi-soumissions')).data;
  const row = suivi.en_attente.find(x => x.id === q.data.id);
  assert.equal(row.jours, 7); assert.equal(row.relances, 2);
  const attention = (await api('GET', '/api/attention')).data;
  assert.equal(attention.soumissions_a_relancer.filter(x => x.id === q.data.id).length, 1);
  assert.ok(!attention.taches.some(t => keys.some(k => k.id === t.id)));
  assert.equal(attention.soumissions_a_relancer.find(x => x.id === q.data.id).echeance_suivi, row.echeance_suivi);
  const planned = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  assert.equal((await api('POST', `/api/quotes/${q.data.id}/suivi`, { prochain_suivi: planned })).status, 200);
  assert.ok(!(await api('GET', '/api/attention')).data.soumissions_a_relancer.some(x => x.id === q.data.id));
  assert.equal((await api('GET', '/api/attention?avenir=1')).data.soumissions_a_relancer.find(x => x.id === q.data.id).echeance_suivi, planned);
  assert.equal((await api('GET', `/api/clients/${c.data.id}`)).data.quotes.find(x => x.id === q.data.id).echeance_suivi, planned);
  assert.equal((await api('POST', `/api/quotes/${q.data.id}/suivi`, { cloturer: true })).status, 200);
  assert.ok(!(await api('GET', '/api/attention?avenir=1')).data.soumissions_a_relancer.some(x => x.id === q.data.id));
  assert.equal((await api('GET', '/api/suivi-soumissions')).data.en_attente.find(x => x.id === q.data.id).suivi_ferme, true);
  assert.equal((await api('POST', `/api/quotes/${q.data.id}/suivi`, { prochain_suivi: planned })).status, 200);
  await api('PUT', `/api/quotes/${q.data.id}`, { statut: 'acceptee' });
  await api('POST', '/api/relances/run');
  assert.equal((await api('GET', '/api/taches')).data.filter(t => t.quote_id === q.data.id && !t.completed).length, 0);
  assert.ok((await api('GET', '/api/suivi-soumissions')).data.taux_conversion > 0);
});

test('soumission perdue : raison enregistrée et comptée', async () => {
  const c = await api('POST', '/api/clients', { nom: 'Perdu', prenom: 'Luc' });
  const q = await api('POST', '/api/quotes', { client_id: c.data.id, montant: 1500, statut: 'envoyee' });
  assert.equal((await api('POST', `/api/quotes/${q.data.id}/perdue`, { raison: 'Trop cher' })).status, 200);
  const s = (await api('GET', '/api/suivi-soumissions')).data;
  assert.ok(s.raisons.some(r => r.raison === 'Trop cher' && r.n === 1));
  assert.ok(s.valeur_perdue >= 1500);
});

test('contrat signé : chantier créé, étapes, photo avant/après, passage à terminé', async () => {
  const c = await api('POST', '/api/clients', { nom: 'Chantier', prenom: 'Anne' });
  const o = await api('POST', '/api/opportunites', { client_id: c.data.id, titre: 'Protection', etape: 'contrat', valeur: 3000 });
  await api('POST', '/api/relances/run');
  const list = (await api('GET', '/api/chantiers')).data;
  const ch = list.find(x => x.opportunite_id === o.data.id);
  assert.ok(ch); assert.equal(ch.statut, 'contrat_signe');
  assert.ok((await api('GET', '/api/taches')).data.some(t => /Planifier les travaux/.test(t.titre)));
  await api('POST', '/api/relances/run');
  assert.equal((await api('GET', '/api/chantiers')).data.filter(x => x.opportunite_id === o.data.id).length, 1, 'un seul chantier par opportunité');
  assert.equal((await api('PUT', `/api/chantiers/${ch.id}`, { statut: 'invalide' })).status, 400);
  await api('PUT', `/api/chantiers/${ch.id}`, { statut: 'planifie', date_debut: '2026-11-02', notes_inspection: 'Toit en bardeau, 2 versants', materiaux: 'Noxnano 20 L' });
  const form = new FormData();
  form.append('type', 'avant'); form.append('legende', 'Façade');
  form.append('file', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'avant.png');
  const up = await fetch(`${srv.base}/api/chantiers/${ch.id}/photos`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  assert.equal(up.status, 201);
  const bad = new FormData(); bad.append('file', new Blob(['texte'], { type: 'text/plain' }), 'x.txt');
  assert.equal((await fetch(`${srv.base}/api/chantiers/${ch.id}/photos`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: bad })).status, 400);
  const detail = (await api('GET', `/api/chantiers/${ch.id}`)).data;
  assert.equal(detail.photos.length, 1); assert.equal(detail.photos[0].type, 'avant');
  assert.equal((await fetch(`${srv.base}/uploads/${detail.photos[0].chemin}`)).status, 401);
  const img = await fetch(`${srv.base}/api/uploads/${detail.photos[0].chemin}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(img.status, 200);
  await api('PUT', `/api/chantiers/${ch.id}`, { statut: 'termine' });
  const opps = (await api('GET', '/api/opportunites')).data;
  assert.equal(opps.find(x => x.id === o.data.id).etape, 'complete');
  await api('POST', '/api/relances/run');
  assert.equal((await api('GET', '/api/taches')).data.filter(t => /Planifier les travaux/.test(t.titre) && t.client_id === c.data.id && !t.completed).length, 0);
});

test('rentabilité : coût total, profit brut et marge calculés', async () => {
  const c = await api('POST', '/api/clients', { nom: 'Rentable', prenom: 'Jean' });
  const o = await api('POST', '/api/opportunites', { client_id: c.data.id, titre: 'Nano', etape: 'contrat', valeur: 0 });
  const put = await api('PUT', `/api/rentabilite/${o.data.id}`, { superficie_pi2: 2000, prix_pi2: 1.5, cout_produits: 900, main_oeuvre: 600, deplacement: 100, autres: 50 });
  assert.equal(put.data.revenu, 3000); assert.equal(put.data.cout_total, 1650); assert.equal(put.data.profit_brut, 1350); assert.equal(put.data.marge_pct, 45);
  assert.equal((await api('PUT', `/api/rentabilite/${o.data.id}`, { cout_produits: -5 })).status, 400);
  const all = (await api('GET', '/api/rentabilite')).data;
  assert.equal(all.totaux.nb, 1); assert.equal(all.totaux.marge_pct, 45);
});

test('Meta Ads : leads par campagne reliés aux clients, soumissions et contrats', async () => {
  const { key } = (await api('GET', '/api/integrations/webhook')).data;
  const hook = body => srv.call('POST', '/api/webhooks/leads', { body, headers: { 'x-webhook-key': key } });
  const l = await hook({ id: 'AD1', full_name: 'Client Publicité', phone_number: '4505550100', campaign_name: 'Automne 2026', campaign_id: 'C100' });
  await hook({ id: 'AD2', full_name: 'Autre Personne', phone_number: '4505550200', campaign_name: 'Automne 2026', campaign_id: 'C100' });
  const conv = (await api('POST', `/api/leads/${l.data.id}/convertir`)).data;
  const o = await api('POST', '/api/opportunites', { client_id: conv.client_id, titre: 'Vente', etape: 'contrat', valeur: 3000 });
  await api('POST', '/api/quotes', { client_id: conv.client_id, opportunite_id: o.data.id, montant: 3449, statut: 'acceptee' });
  const d = (await api('GET', '/api/ads/dashboard')).data;
  const camp = d.campagnes.find(x => x.campaign_id === 'C100');
  assert.equal(camp.leads, 2); assert.equal(camp.clients, 1); assert.equal(camp.soumissions, 1); assert.equal(camp.contrats, 1); assert.equal(camp.ca, 3000);
  assert.equal(camp.depense, null, 'pas de coût inventé sans données publicitaires');
  assert.equal(d.donnees_publicitaires, false);
  assert.equal((await api('POST', '/api/ads/sync')).data.ok, false);
});

test('chantiers : ajout manuel, suppression définitive qui ne se recrée pas, « tout effacer » protégé', async () => {
  const c = await api('POST', '/api/clients', { nom: 'Manuel', prenom: 'Chantier' });
  const o = await api('POST', '/api/opportunites', { client_id: c.data.id, titre: 'Projet X', etape: 'contrat', valeur: 2000 });
  assert.equal((await api('POST', '/api/chantiers', { titre: 'Sans client' })).status, 400);
  const made = await api('POST', '/api/chantiers', { client_id: c.data.id, titre: 'Mon chantier', statut: 'planifie', date_debut: '2026-11-05', notes_inspection: 'Toit plat', materiaux: 'Noxnano', opportunite_id: o.data.id });
  assert.equal(made.status, 201);
  const detail = (await api('GET', `/api/chantiers/${made.data.id}`)).data;
  assert.equal(detail.statut, 'planifie'); assert.equal(detail.date_debut, '2026-11-05'); assert.equal(detail.notes_inspection, 'Toit plat');
  assert.equal((await api('POST', '/api/chantiers', { client_id: c.data.id, opportunite_id: o.data.id })).status, 409, 'un seul chantier par projet');
  await api('DELETE', `/api/chantiers/${made.data.id}`);
  await api('POST', '/api/relances/run');
  assert.equal((await api('GET', '/api/chantiers')).data.filter(x => x.opportunite_id === o.data.id).length, 0, 'un chantier supprimé ne revient pas');
  assert.equal((await api('DELETE', '/api/chantiers', { confirm: 'EFFACER' })).status === 200, false, 'plus de suppression en bloc');
  assert.equal((await api('GET', `/api/clients/${c.data.id}`)).status, 200, 'le client est intact');
});

test('inventaire : seuils, utilisation, réception, refus si stock insuffisant, historique', async () => {
  const c = await api('POST', '/api/inventaire', { nom: 'Noxnano', unite: 'seaux', quantite: 10, seuil_critique: 2, seuil_min: 4, seuil_max: 20 });
  assert.equal(c.status, 201);
  assert.equal(c.data.statut, 'ok');
  assert.equal((await api('POST', '/api/inventaire', { nom: '' })).status, 400);
  assert.equal((await api('POST', `/api/inventaire/${c.data.id}/mouvement`, { type: 'utilise', quantite: 7 })).data.statut, 'bas');
  const crit = await api('POST', `/api/inventaire/${c.data.id}/mouvement`, { type: 'utilise', quantite: 1.5 });
  assert.equal(crit.data.quantite, 1.5);
  assert.equal(crit.data.statut, 'critique');
  assert.equal(crit.data.utilise_total, 8.5);
  assert.equal((await api('POST', `/api/inventaire/${c.data.id}/mouvement`, { type: 'utilise', quantite: 5 })).status, 409, 'pas plus que le stock');
  assert.equal((await api('POST', `/api/inventaire/${c.data.id}/mouvement`, { type: 'utilise', quantite: 0 })).status, 400);
  assert.equal((await api('POST', `/api/inventaire/${c.data.id}/mouvement`, { type: 'recu', quantite: 30 })).data.statut, 'surplus');
  assert.equal((await api('GET', `/api/inventaire/${c.data.id}/mouvements`)).data.length, 4);
  assert.equal((await api('GET', '/api/inventaire')).data.length, 1);
  assert.equal((await api('DELETE', `/api/inventaire/${c.data.id}`)).status, 200);
  assert.equal((await api('GET', '/api/inventaire')).data.length, 0);
});

test('prospect : suppression si non converti, ne revient pas de Facebook, refusée si converti', async () => {
  const { key } = (await api('GET', '/api/integrations/webhook')).data;
  const post = id => srv.call('POST', '/api/webhooks/leads', { body: { id, full_name: 'Paul Supprime', phone_number: '5145550777' }, headers: { 'x-webhook-key': key } });
  const a = await post('DEL1');
  assert.equal((await api('DELETE', `/api/leads/${a.data.id}`)).status, 200);
  assert.equal((await api('GET', '/api/leads')).data.filter(l => l.id === a.data.id).length, 0);
  const again = await post('DEL1');
  assert.equal(again.data.duplicate, true, 'le même prospect Facebook ne revient pas');
  assert.equal((await api('GET', '/api/leads')).data.filter(l => /Supprime/.test(l.nom || '')).length, 0);
  const b = await post('DEL2');
  await api('POST', `/api/leads/${b.data.id}/convertir`);
  const refused = await api('DELETE', `/api/leads/${b.data.id}`);
  assert.equal(refused.status, 409, 'un prospect converti ne se supprime pas ici');
});

test('À faire aujourd’hui : « Fait » retire un élément de la liste sans toucher aux données', async () => {
  const { key } = (await api('GET', '/api/integrations/webhook')).data;
  const l = await srv.call('POST', '/api/webhooks/leads', { body: { id: 'ATF1', full_name: 'Luc Masque', phone_number: '5145550888' }, headers: { 'x-webhook-key': key } });
  let a = (await api('GET', '/api/attention')).data;
  assert.ok(a.leads_nouveaux.some(x => x.id === l.data.id));
  assert.equal((await api('POST', '/api/attention/masquer', { kind: 'bidon', id: 1 })).status, 400);
  assert.equal((await api('POST', '/api/attention/masquer', { kind: 'lead', id: l.data.id })).status, 200);
  a = (await api('GET', '/api/attention')).data;
  assert.ok(!a.leads_nouveaux.some(x => x.id === l.data.id), 'retiré de la liste');
  assert.equal((await api('GET', '/api/leads')).data.some(x => x.id === l.data.id), true, 'le prospect existe toujours');
  const t = await api('POST', '/api/taches', { titre: 'Tâche à supprimer', due_date: '2020-01-01' });
  assert.ok((await api('GET', '/api/attention')).data.taches.some(x => x.id === t.data.id));
  await api('DELETE', `/api/taches/${t.data.id}`);
  assert.ok(!(await api('GET', '/api/attention')).data.taches.some(x => x.id === t.data.id));
});

test('signature en ligne : lien privé, signature par le client, soumission acceptée, refus des doublons', async () => {
  const c = await api('POST', '/api/clients', { nom: 'Signe', prenom: 'Anne' });
  const q = await api('POST', '/api/quotes', { client_id: c.data.id, montant: 4200, statut: 'envoyee', service: 'Nano Protection' });
  assert.equal((await srv.call('POST', `/api/quotes/${q.data.id}/signature`, { body: {} })).status, 401, 'création du lien réservée au CRM');
  const link = await api('POST', `/api/quotes/${q.data.id}/signature`, {});
  assert.equal(link.status, 201);
  const token = link.data.url.split('/signer/')[1];
  assert.equal((await srv.call('GET', '/api/signature/' + 'x'.repeat(43))).status, 404, 'mauvais jeton');
  const pub = await srv.call('GET', `/api/signature/${token}`);
  assert.equal(pub.data.montant, 4200);
  assert.equal(pub.data.signe, false);
  assert.equal(pub.data.email, undefined, 'aucune coordonnée exposée');
  const png = 'data:image/png;base64,' + 'A'.repeat(1200);
  assert.equal((await srv.call('POST', `/api/signature/${token}`, { body: { nom: 'Anne Signe', accepte: false, signature: png } })).status, 400);
  assert.equal((await srv.call('POST', `/api/signature/${token}`, { body: { nom: 'Anne Signe', accepte: true, signature: 'x' } })).status, 400);
  assert.equal((await srv.call('POST', `/api/signature/${token}`, { body: { nom: 'Anne Signe', accepte: true, signature: png } })).status, 200);
  assert.equal((await srv.call('POST', `/api/signature/${token}`, { body: { nom: 'Autre', accepte: true, signature: png } })).status, 409, 'une seule signature');
  assert.equal((await api('GET', '/api/quotes')).data.find(x => x.id === q.data.id).statut, 'acceptee');
  const proof = (await api('GET', `/api/quotes/${q.data.id}/signature`)).data;
  assert.equal(proof.signer_name, 'Anne Signe');
  assert.equal((await api('POST', `/api/quotes/${q.data.id}/signature`, {})).status, 409, 'déjà signée');
});

test('rapport mensuel : chiffres du mois et protection', async () => {
  assert.equal((await srv.call('GET', '/api/rapport')).status, 401);
  const r = await api('GET', '/api/rapport');
  assert.equal(r.status, 200);
  assert.ok(r.data.courant.ventes >= 1);
  assert.ok(r.data.courant.vendu >= 4200);
  assert.equal((await api('GET', '/api/rapport?mois=2020-01')).data.courant.ventes, 0);
});

test('rappel par texto : refusé proprement si Twilio n’est pas configuré', async () => {
  const c = await api('POST', '/api/clients', { nom: 'Texto', prenom: 'Luc', telephone: '5145550123' });
  const ch = await api('POST', '/api/chantiers', { client_id: c.data.id, titre: 'Toit', date_debut: '2030-01-02' });
  const r = await api('GET', `/api/chantiers/${ch.data.id}/rappel`);
  assert.equal(r.data.texto_actif, false);
  assert.match(r.data.texto, /dégager l’entrée/);
  assert.equal((await api('POST', `/api/chantiers/${ch.data.id}/rappel/texto`)).status, 400);
});

test('photos : réduites et converties en WebP ; limite de requêtes sur les routes publiques', async () => {
  const sharp = require('../server/node_modules/sharp');
  const big = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#7a6a55' } }).jpeg({ quality: 95 }).toBuffer();
  const c = await api('POST', '/api/clients', { nom: 'Photo', prenom: 'Lourde' });
  const ch = await api('POST', '/api/chantiers', { client_id: c.data.id, titre: 'Toit' });
  const form = new FormData(); form.append('type', 'avant'); form.append('file', new Blob([big], { type: 'image/jpeg' }), 'IMG_0001.JPG');
  const up = await fetch(`${srv.base}/api/chantiers/${ch.data.id}/photos`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  assert.equal(up.status, 201);
  const { chemin } = await up.json();
  assert.match(chemin, /\.webp$/);
  const img = await fetch(`${srv.base}/api/uploads/${chemin}`, { headers: { authorization: `Bearer ${token}` } });
  const meta = await sharp(Buffer.from(await img.arrayBuffer())).metadata();
  assert.ok(meta.width <= 2400 && meta.format === 'webp', 'photo réduite');
  let last = 0;
  for (let i = 0; i < 125; i++) last = (await srv.call('POST', '/api/auth/verify', { body: {}, ip: '10.77.7.7' })).status;
  assert.equal(last, 429, 'trop de requêtes bloquées');
});
