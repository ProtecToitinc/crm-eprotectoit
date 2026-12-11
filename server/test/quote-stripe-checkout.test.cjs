'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const Stripe = require('stripe');
const { terms } = require('../quote-payment-terms');
const { cfg, init, createHandlers, register } = require('../quote-stripe-checkout');

const secret = 'whsec_fixture_only';
const stripeSignature = new Stripe('sk_test_fixture_only').webhooks;
const origin = 'http://localhost:3100';

async function xlsx(overrides = {}) {
  const wb = new ExcelJS.Workbook(), tab = wb.addWorksheet('Soumission');
  const values = {
    F67: 'Montant', G67: 1500, F69: 'TPS :', G69: 75, F71: 'TVQ :', G71: 149.63,
    F73: 'TOTAL :', G73: 1724.63, F75: 'Nouv. Total',
    J75: { formula: 'G73+I73', result: 1724.63 },
    D63: 'Montant du dépôt (30%)', F63: 517.39,
    D65: 'Montant final (fin des travaux)', F65: 1207.24
  };
  for (const [name, value] of Object.entries({ ...values, ...overrides })) tab.getCell(name).value = value;
  const read = new ExcelJS.Workbook();
  await read.xlsx.load(await wb.xlsx.writeBuffer());
  return read.getWorksheet('Soumission');
}
const readCell = c => typeof c.value === 'object' && c.value !== null ? c.value.result : c.value;
test('vrai format XLSX, total et dépôt lus sans estimation', async () => {
  assert.deepEqual(terms(await xlsx(), readCell), { total: 172463, subtotal: 150000, tps: 7500, tvq: 14963, deposit: 51739 });
});
test('ajouts vérifiés et dépôt neutralisé si les montants ne concordent pas', async () => {
  const result = terms(await xlsx({ I67: 100, I69: 5, I71: 9.98, I73: 114.98, J75: 1839.61 }), readCell);
  assert.equal(result.total, 183961); assert.equal(result.deposit, null);
});
test('refuse total absent ou incohérent, et modèle non reconnu', async () => {
  for (const overrides of [{ J75: null }, { G71: 10 }, { F73: 'Montant avant taxes' }]) {
    const sheet = await xlsx(overrides);
    assert.throws(() => terms(sheet, readCell), /format|correspondent|incohérents/i);
  }
});
test('bloqué en production, sur Railway, ou avec une clé réelle', () => {
  const env = { STRIPE_QUOTE_CHECKOUT:'1', DB_PATH:'/tmp/crm-stripe-test.db', STRIPE_QUOTE_KEY:'sk_test_fixture', STRIPE_QUOTE_WEBHOOK_SECRET:secret };
  assert.equal(cfg(env).live, false);
  assert.equal(cfg({ ...env, STRIPE_QUOTE_KEY:'sk_live_bad' }), null);
  assert.equal(cfg({ ...env, NODE_ENV:'production' }), null);
  assert.equal(cfg({ ...env, RAILWAY_ENVIRONMENT_ID:'any' }), null);
  assert.equal(cfg({ ...env, DB_PATH:'/tmp/crm.db' }), null);
});

async function rig() {
  const conn = new DatabaseSync(':memory:');
  conn.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE quotes(id INTEGER PRIMARY KEY, reference TEXT, montant REAL, statut TEXT, client_id INTEGER);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY, quote_id INTEGER, statut TEXT);
    INSERT INTO quotes VALUES(1,'SOU-TEST',1724.63,'acceptee',1)`);
  const db = {
    get: async (q, a = []) => conn.prepare(q).get(...a),
    run: async (q, a = []) => conn.prepare(q).run(...a),
  };
  await init(db);
  const doc = { ...terms(await xlsx(), readCell), driveId:'xlsx-fixture', version:'1', fileName:'Soumission de test.xlsx' };
  const sessions = new Map(), keys = new Map();
  const stripe = {
    webhooks: stripeSignature,
    checkout: { sessions: {
      create: async (p, opts) => {
        const key = opts.idempotencyKey;
        if (keys.has(key)) return sessions.get(keys.get(key));
        const id = 'cs_test_fixture' + (sessions.size + 1);
        const obj = { id, object:'checkout.session', status:'open', payment_status:'unpaid',
          livemode:false, mode:p.mode, currency:'cad', amount_total:p.line_items[0].price_data.unit_amount,
          amount_subtotal:p.line_items[0].price_data.unit_amount, automatic_tax:p.automatic_tax, payment_intent:'pi_fixture'+(sessions.size+1),
          client_reference_id:p.client_reference_id, metadata:p.metadata, url:'https://checkout.stripe.com/c/pay/' + id };
        assert.equal(p.locale, 'fr-CA');
        assert.equal(p.payment_method_types, undefined);
        assert.equal(p.customer_email, undefined);
        keys.set(key,id); sessions.set(id,obj); return obj;
      },
      retrieve: async id => sessions.get(id),
      expire: async id => {const s=sessions.get(id);s.status='expired';return s;},
    }},
  };
  const h = createHandlers({ db, readQuote: async () => doc, stripe, secret });
  function send(type, obj, live = false) {
    const payload = JSON.stringify({ type, livemode: live, data: { object: obj } });
    return h.confirmWebhook(Buffer.from(payload), stripeSignature.generateTestHeaderString({ payload, secret }));
  }
  const req = async kind => {
    let p = await h.read(1);
    return { kind, verified: true, amount: p[kind], revision: p.revision };
  };
  return { h, db, conn, doc, sessions, send, req, stripe };
}
test('dépôt → retour non payé → paiement confirmé → solde → payé, sans doublons', async () => {
  const { h, sessions, send, req } = await rig();
  const body = await req('depot');
  const created = await h.make(1, body, origin);
  assert.equal(created.test,true); assert.equal(created.amount,51739);
  assert.equal((await h.make(1, body, origin)).url,created.url);
  assert.equal(sessions.size,1); assert.equal((await h.read(1)).paid,0);
  await assert.rejects(h.make(1, await req('complet'), origin), /autre lien/);
  let sess = [...sessions.values()][0];
  await send('checkout.session.completed',sess);
  assert.equal((await h.read(1)).paid,0);
  sess.payment_status='paid'; sess.status='complete';
  await send('checkout.session.async_payment_succeeded',sess);
  await send('checkout.session.completed',sess);
  const p = await h.read(1); assert.equal(p.paid,51739); assert.equal(p.solde,120724); assert.equal(p.complet,null);
  const balance = await h.make(1,await req('solde'),origin);
  assert.equal(balance.amount,120724);
  sess = [...sessions.values()][1]; sess.payment_status='paid'; sess.status='complete';
  await send('checkout.session.completed',sess);
  assert.equal((await h.read(1)).paid,172463); assert.equal((await h.read(1)).remainder,0);
});
test('signature, environnement, objet et montant du paiement sont vérifiés', async () => {
  const { h, sessions, send, req } = await rig();
  await h.make(1,await req('complet'),origin);
  const s=[...sessions.values()][0];
  await assert.rejects(h.confirmWebhook(Buffer.from('{}'),'invalid'), /Signature/);
  s.status='complete'; s.payment_status='paid';
  await send('checkout.session.completed',s,true);
  assert.equal((await h.read(1)).paid,0);
  s.amount_total=1;
  await assert.rejects(send('checkout.session.completed',s),/correspond/);
  assert.equal((await h.read(1)).paid,0);
});
test('bloque soumission non acceptée, écart CRM, facture déjà payée et aperçu périmé', async () => {
  const { h, conn, doc, req } = await rig();
  const old=await req('complet');
  doc.version='2';
  await assert.rejects(h.make(1,old,origin), /changé/);
  conn.exec("UPDATE quotes SET statut='envoyee'");
  await assert.rejects(h.read(1),/acceptée/);
  conn.exec("UPDATE quotes SET statut='acceptee',montant=1500");
  await assert.rejects(h.read(1),/diffère/);
  conn.exec("UPDATE quotes SET montant=1724.63; INSERT INTO invoices VALUES(1,1,'payee')");
  await assert.rejects(h.read(1),/déjà marquée payée/);
});
test('un lien expiré ne compte pas comme un paiement et peut être remplacé', async () => {
  const { h, sessions, send, req } = await rig();
  const one = await h.make(1,await req('complet'),origin);
  const s = [...sessions.values()][0]; s.status='expired';
  await send('checkout.session.expired',s);
  assert.equal((await h.read(1)).paid,0);
  const two = await h.make(1,await req('complet'),origin);
  assert.notEqual(one.url,two.url);
});
test('deux créations en parallèle ne laissent qu’une seule réservation et une seule session', async () => {
  const { h, sessions, req }=await rig();
  const body=await req('complet');
  const [x,y]=await Promise.all([h.make(1,body,origin),h.make(1,body,origin)]);
  assert.equal(x.url,y.url); assert.equal(sessions.size,1);
});
test('parcours HTTP du CRM : auth, aperçu et création seulement après confirmation', async t => {
  const { db, doc, stripe, sessions } = await rig();
  const express = require('express');
  const app = express();
  app.use(express.json({ verify: (req, res, buf) => { if (req.path === '/api/webhooks/stripe-checkout') req.rawBody = buf; } }));
  const auth = (req,res,next) => req.get('Authorization') === 'Bearer fixture' ? next() : res.sendStatus(401);
  register(app,{ auth,db,readQuote: async () => doc,stripeClient:stripe,env:{
    STRIPE_QUOTE_CHECKOUT:'1',DB_PATH:'/tmp/crm-stripe-test.db',STRIPE_QUOTE_KEY:'sk_test_fixture',STRIPE_QUOTE_WEBHOOK_SECRET:secret
  }});
  const srv = app.listen(0,'127.0.0.1');
  await new Promise((resolve,reject) => srv.once('listening',resolve).once('error',reject));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const base='http://127.0.0.1:'+srv.address().port;
  const headers={ Authorization:'Bearer fixture','Content-Type':'application/json' };
  const url=base+'/api/quotes/1/stripe-checkout';
  assert.equal((await fetch(url)).status,401);
  const stat=await (await fetch(base+'/api/quote-stripe/status',{headers})).json();
  assert.equal(stat.enabled,true);
  const p=await (await fetch(url,{headers})).json();
  assert.equal(p.complet,172463);
  let ret=await fetch(url,{method:'POST',headers,body:JSON.stringify({kind:'complet',amount:p.complet,revision:p.revision})});
  assert.equal(ret.status,409); assert.equal(sessions.size,0);
  ret=await fetch(url,{method:'POST',headers,body:JSON.stringify({kind:'complet',amount:p.complet,revision:p.revision,verified:true})});
  assert.equal(ret.status,200); assert.equal((await ret.json()).test,true);
  const sess=[...sessions.values()][0];
  sess.payment_status='paid'; sess.status='complete';
  const payload=JSON.stringify({type:'checkout.session.completed',livemode:false,data:{object:sess}});
  ret=await fetch(base+'/api/webhooks/stripe-checkout',{method:'POST',headers:{'Content-Type':'application/json','Stripe-Signature':stripeSignature.generateTestHeaderString({payload,secret})},body:payload});
  assert.equal(ret.status,200);
  assert.equal((await (await fetch(url,{headers})).json()).paid,172463);
});
test('mode réel : verrou de production, compte ProtecToît seulement et clé limitée',()=>{
  const env={NODE_ENV:'production',RAILWAY_ENVIRONMENT_ID:'fixture',STRIPE_QUOTE_CHECKOUT:'1',STRIPE_QUOTE_KEY:'rk_live_fixture_not_a_secret',STRIPE_QUOTE_WEBHOOK_SECRET:secret,STRIPE_QUOTE_ACCOUNT:'acct_1Ul6zWQn2YCPmLWV'};
  assert.equal(cfg(env).live,true);
  assert.equal(cfg({...env,STRIPE_QUOTE_ACCOUNT:'acct_wrong'}),null);
  assert.equal(cfg({...env,STRIPE_QUOTE_KEY:'sk_live_fixture_not_a_secret'}),null);
  assert.equal(cfg({...env,STRIPE_QUOTE_CHECKOUT:'0'}),null);
});
test('un remboursement Stripe bloque les nouveaux liens jusqu’au rapprochement',async()=>{
  const {h,sessions,send,req}=await rig();
  await h.make(1,await req('depot'),origin);
  const s=[...sessions.values()][0];s.status='complete';s.payment_status='paid';
  await send('checkout.session.completed',s);
  await send('charge.refunded',{payment_intent:s.payment_intent});
  await assert.rejects(h.read(1),/doit être vérifié/);
});
test('un lien déjà ouvert peut être désactivé sans lancer de paiement',async()=>{
 const {h,sessions,req}=await rig();
 await h.make(1,await req('complet'),origin);
 assert.equal((await h.expire(1)).cancelled,true);
 assert.equal((await h.read(1)).paid,0);
 assert.equal([...sessions.values()][0].status,'expired');
});
test('une clé qui pointe vers un autre compte ne crée aucune session',async()=>{
 const {db,doc,stripe,sessions}=await rig();
 stripe.accounts={retrieveCurrent:async()=>({id:'acct_other',charges_enabled:true})};
 const h=createHandlers({ db, readQuote:async()=>doc, stripe, secret,live:true,account:'acct_1Ul6zWQn2YCPmLWV' });
 const p=await h.read(1);
 await assert.rejects(h.make(1,{kind:'complet',amount:p.complet,revision:p.revision,verified:true},'https://crm.example.invalid'),/compte Stripe ProtecToît/);
 assert.equal(sessions.size,0);
});
