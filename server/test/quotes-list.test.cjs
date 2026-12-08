'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

const source = fs.readFileSync(process.env.CRM_QUOTES_SERVER || path.join(__dirname, '../server.js'), 'utf8');
const route = source.match(/^app\.get\('\/api\/quotes', auth, async \(req, res\) => \{[\s\S]*?^\}\);/m)?.[0];
assert.ok(route, 'Route GET /api/quotes introuvable');

async function response(quotes, docs) {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE clients (id INTEGER PRIMARY KEY, nom TEXT, prenom TEXT);
      CREATE TABLE quotes (id INTEGER PRIMARY KEY, client_id INTEGER, opportunite_id INTEGER, created_at TEXT, statut TEXT);
      CREATE TABLE drive_items (drive_id TEXT PRIMARY KEY NOT NULL, client_id INTEGER, quote_id INTEGER, opportunite_id INTEGER,
        kind TEXT, status TEXT, synced_at TEXT, web_link TEXT);
      INSERT INTO clients VALUES (1, 'Test', 'Client'), (2, 'Autre', 'Client');
    `);
    const quote = sqlite.prepare('INSERT INTO quotes VALUES (?, ?, ?, ?, ?)');
    for (const [id, opp, date, status] of quotes) quote.run(id, 1, opp, date ?? '2026-12-01', status ?? 'envoyee');
    const doc = sqlite.prepare('INSERT INTO drive_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [id, cfg] of docs) {
      const { client = 1, q = null, opp = null, kind = 'file', status = 'ok', date = '2026-12-02', link = '' } = cfg;
      doc.run(id, client, q, opp, kind, status, date, link);
    }
    sqlite.exec('PRAGMA query_only = ON');
    let body;
    let handler;
    const auth = Symbol('auth middleware');
    vm.runInNewContext(route, {
      auth,
      app: { get(routePath, middleware, callback) {
        assert.equal(routePath, '/api/quotes');
        assert.equal(middleware, auth);
        handler = callback;
      } },
      db: { all: sql => sqlite.prepare(sql).all() },
    });
    await handler({}, { json: x => { body = x; } });
    return body.map(x => ({ ...x }));
  } finally {
    sqlite.close();
  }
}
test('registre vide : renvoie un tableau vide', async () => {
  assert.deepEqual(await response([], []), []);
});
test('le lien direct prime sur un document de dossier plus récent', async () => {
  const [r] = await response([[1, 10]], [
    ['direct', { q: 1, link: 'https://drive.example/direct', date: '2026-12-01' }],
    ['dossier', { opp: 10, link: 'https://drive.example/dossier', date: '2026-12-04' }],
  ]);
  assert.equal(r.drive_url, 'https://drive.example/direct');
});
test('lien direct : dernier document valide, et URL Drive si le lien est vide', async () => {
  const [r] = await response([[1, 10]], [
    ['vieux', { q: 1, date: '2026-12-01', link: 'https://drive.example/vieux' }],
    ['recent', { q: 1 }],
    ['erreur', { q: 1, status: 'error', date: '2026-12-04' }],
    ['repertoire', { q: 1, kind: 'folder', date: '2026-12-04' }],
  ]);
  assert.equal(r.drive_url, 'https://drive.google.com/file/d/recent/view');
});
test('repli au dossier : seulement un document du même client sans autre devis', async () => {
  const [r] = await response([[1, 10]], [
    ['mauvais-client', { client: 2, q: 1, opp: 10 }],
    ['autre-devis', { q: 91, opp: 10 }],
    ['autre-dossier', { opp: 11 }],
    ['repli', { opp: 10, link: 'https://drive.example/repli' }],
  ]);
  assert.equal(r.drive_url, 'https://drive.example/repli');
});
test('devis sans dossier lié : un document générique ne devient pas son lien', async () => {
  const [r] = await response([[1, null]], [['generique', {}]]);
  assert.equal(r.drive_url, null);
});
test('l’ordre de la liste et les statuts existants restent inchangés', async () => {
  const rows = await response([
    [1, 10, '2026-12-01', 'envoyee'], [2, 20, '2026-12-03', 'acceptee'], [3, 30, '2026-12-03', 'brouillon'],
  ], []);
  assert.deepEqual(rows.map(x => [x.id, x.statut]), [[3, 'brouillon'], [2, 'acceptee'], [1, 'envoyee']]);
});
