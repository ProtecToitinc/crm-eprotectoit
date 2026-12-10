'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer } = require('./helpers');

const PAGE = '1234512345123456', FORM = '654321', SECRET = 'secret-meta-test-local';
const leadA = '1001234567890000001', leadB = '1001234567890000002';
const change = (id, page = PAGE) => ({ field: 'leadgen', value: { leadgen_id: id, page_id: page, form_id: FORM, ad_id: '445566' } });
const payload = (...changes) => ({ object: 'page', entry: [{ id: PAGE, changes }] });

test('notification directe : webhook CRM, file persistante, reprise, aucune notification sortante', async () => {
  const srv = await startServer({ META_LEADS_MODE: 'webhook', META_APP_SECRET: SECRET, ANTHROPIC_API_KEY: '' });
  const old = Object.fromEntries(['DB_PATH', 'META_LEADS_MODE'].map(k => [k, process.env[k]]));
  const originalFetch = global.fetch;
  let db;
  try {
    process.env.DB_PATH = srv.dbFile;
    process.env.META_LEADS_MODE = 'webhook';
    db = require('../server/database');
    const queue = require('../server/meta-webhook');
    const token = await srv.login();
    assert.ok(token);
    const cfg = { token, body: { metaPageId: PAGE, metaPageToken: 'messenger-local' } };
    assert.equal((await srv.call('PUT', '/api/integrations', cfg)).status, 200);
    const send = (data, signed = true) => {
      const body = JSON.stringify(data);
      const digest = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
      return originalFetch(srv.base + '/api/webhooks/messenger', { method: 'POST', body,
        headers: { 'content-type': 'application/json', ...(signed ? { 'x-hub-signature-256': 'sha256=' + digest } : {}) } });
    };
    assert.equal((await send(payload(change(leadA)), false)).status, 403);
    assert.equal((await send({ object: 'page', entry: [{ id: '42', changes: [change(leadA)] }] })).status, 200);
    assert.equal((await send(payload(change(leadA, '42'), change(Number(leadA)), { field: 'foo', value: {} }))).status, 200);
    assert.equal((await queue.status()).pending, 0);
    assert.equal((await send(payload(change(leadA), change(leadA), change(leadB)))).status, 200);
    assert.equal((await send(payload(change(leadA)))).status, 200);
    const wait = (await srv.call('GET', '/api/integrations', { token })).data.meta;
    assert.equal(wait.mode, 'webhook');
    assert.equal(wait.pending, 2, 'inscrit avant le 200, doublons omis');
    assert.equal(wait.lastOk, null);
    assert.ok(wait.lastReceived);
    assert.equal(wait.hasPageToken, true);
    let reads = [];
    let failed = false;
    global.fetch = async (url, options) => {
      if (new URL(url).hostname !== 'graph.facebook.com') return originalFetch(url, options);
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('fields'), 'id,created_time,field_data');
      assert.equal(options.headers.Authorization, 'Bearer formulaires-local');
      assert.ok(!parsed.search.includes('formulaires-local'));
      const id = parsed.pathname.split('/').at(-1);
      reads.push(id);
      if (id === leadB && !failed) {
        failed = true;
        return new Response(JSON.stringify({ error: { code: 200, message: 'PII not published in CRM health' } }), { status: 403 });
      }
      return Response.json({ id, field_data: [{ name: 'full_name', values: ['Prospect Test'] },
        { name: 'email', values: [id + '@example.invalid'] }, { name: 'ville', values: ['Laval'] }] });
    };
    await queue.processQueue();
    assert.deepEqual(reads, [], 'ne réutilise jamais le jeton Messenger');
    assert.equal((await srv.call('PUT', '/api/integrations', { token, body: { metaLeadsToken: 'formulaires-local' } })).status, 200);
    const poll = await srv.call('POST', '/api/meta/poll', { token, body: {} });
    assert.equal(poll.data.ok, false);
    await queue.processQueue();
    assert.equal(reads.length, 2);
    const delayed = await queue.status();
    assert.equal(delayed.pending, 1);
    assert.match(delayed.lastError, /permissions/);
    assert.doesNotMatch(delayed.lastError, /PII|example.invalid/);
    await queue.processQueue();
    assert.equal(reads.length, 2, 'délai de réessai respecté');
    await db.run("UPDATE meta_lead_events SET retry_at=datetime('now','-1 minute') WHERE lead_id=?", [leadB]);
    await queue.processQueue();
    await send(payload(change(leadA)));
    await queue.processQueue();
    assert.equal(reads.length, 3, 'la répétition du webhook ne relance pas une demande traitée');
    const result = (await srv.call('GET', '/api/leads', { token })).data;
    assert.equal(result.length, 2);
    for (const l of result) {
      assert.equal(l.source, 'meta');
      assert.equal(l.statut, 'nouveau');
      assert.equal(l.vu, 0);
      assert.equal(l.notifie, 2);
      assert.equal(l.reponse_statut, null);
      assert.equal(l.formulaire, FORM);
      assert.equal(l.ad_id, '445566');
      assert.equal(l.ville, 'Laval');
    }
    assert.equal((await queue.status()).lastError, null);
    assert.equal((await queue.status()).pending, 0);
    assert.ok((await queue.status()).lastOk);
    assert.equal((await srv.call('GET', '/api/integrations', { token })).data.meta.hasPageToken, true);
  } finally {
    global.fetch = originalFetch;
    if (db) await db.close();
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await srv.stop();
  }
});
