'use strict';

const { randomUUID } = require('node:crypto');
const { basename } = require('node:path');
const { fail, preview, verifyConfirmation, matchesSession } = require('./quote-stripe-rules');

const { productPreview, verifyTaxAccount, getProduct, previewTax } = require('./quote-stripe-product');

const webhookPath = '/api/webhooks/stripe-checkout';
function cfg(env) {
  if (env.STRIPE_QUOTE_CHECKOUT !== '1' || !/^whsec_[A-Za-z0-9_]+$/.test(env.STRIPE_QUOTE_WEBHOOK_SECRET || '')) return null;
  const key = env.STRIPE_QUOTE_KEY || '';
  if (env.NODE_ENV === 'production' && env.RAILWAY_ENVIRONMENT_ID &&
      env.STRIPE_QUOTE_ACCOUNT === 'acct_1Ul6zWQn2YCPmLWV' && /^rk_live_[A-Za-z0-9_]+$/.test(key)) return { live:true, key, account:env.STRIPE_QUOTE_ACCOUNT, origin:'https://crm-eprotectoit-production.up.railway.app', tax:true };
  if (env.NODE_ENV !== 'production' && !env.RAILWAY_ENVIRONMENT_ID &&
      basename(env.DB_PATH || '') === 'crm-stripe-test.db' && /^(sk|rk)_test_[A-Za-z0-9_]+$/.test(key)) return { live:false, key, account:env.STRIPE_QUOTE_ACCOUNT || null, origin:'http://localhost:3100', tax:env.STRIPE_QUOTE_AUTOTAX_TEST === '1' };
  return null;
}
const events = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired']);

async function init(db) {
  await db.run(`CREATE TABLE IF NOT EXISTS quote_stripe_checkout (
    id TEXT PRIMARY KEY,
    quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK(kind IN ('depot','solde','complet')),
    amount INTEGER NOT NULL CHECK(amount > 0),
    revision TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','paid','closed','review')),
    session_id TEXT UNIQUE,
    payment_intent TEXT UNIQUE,
    created_ms INTEGER NOT NULL,
    paid_at TEXT,
    tax_total INTEGER
  )`);
  try { await db.run("ALTER TABLE quote_stripe_checkout ADD COLUMN tax_total INTEGER"); }
  catch (e) { if (!/duplicate column name: tax_total/i.test(e.message || "")) throw e; }
  await db.run("CREATE UNIQUE INDEX IF NOT EXISTS quote_stripe_one_open ON quote_stripe_checkout(quote_id) WHERE status='pending'");
}

function createHandlers({ db, readQuote, stripe, secret, now = Date.now, live = false, account = null, tax = false }) {
  const row = id => db.get('SELECT * FROM quote_stripe_checkout WHERE id=?', [id]);
  const active = id => db.get("SELECT * FROM quote_stripe_checkout WHERE quote_id=? AND status='pending'", [id]);
  async function read(id) {
    if (!/^[1-9]\d{0,12}$/.test(String(id))) throw fail('Soumission introuvable.',404);
    const quote = await db.get('SELECT id, reference, montant, statut, client_id FROM quotes WHERE id=?', [id]);
    if (!quote) throw fail('Soumission introuvable.', 404);
    if (quote.statut !== 'acceptee') throw fail('La soumission doit être acceptée.');
    const problem = await db.get("SELECT id FROM quote_stripe_checkout WHERE quote_id=? AND status='review' LIMIT 1",[id]);
    if (problem) throw fail('Un paiement lié à cette soumission doit être vérifié dans Stripe.');
    const document = await readQuote(quote);
    const tally = await db.get("SELECT COALESCE(SUM(amount),0) AS paid FROM quote_stripe_checkout WHERE quote_id=? AND status='paid'", [id]);
    const external = await db.get("SELECT id FROM invoices WHERE quote_id=? AND statut='payee' LIMIT 1", [id]);
    const pending = await active(id);
    const p=preview(quote, document, { paid: tally.paid, externalPaid: !!external, pending: pending ? { kind: pending.kind, amount: pending.amount } : null });
    if (tax) p.product=productPreview(quote.id,document.referenceNumber,document.jobAddress);
    return p;
  }
  async function apply(record, session) {
    if (!matchesSession(session, record, live, tax)) throw fail('La notification Stripe ne correspond pas au dossier de test.');
    if (session.payment_status === 'paid' && session.status === 'complete') {
      const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
      if (!/^pi_/.test(pi || '')) throw fail('Identifiant du paiement confirmé introuvable.');
      const next=tax && (session.automatic_tax?.status!=='complete' || !Number.isSafeInteger(record.tax_total) ||
        session.total_details?.amount_tax!==record.tax_total) ? 'review' : 'paid';
      await db.run("UPDATE quote_stripe_checkout SET session_id=?,payment_intent=?,status=?,paid_at=datetime('now') WHERE id=? AND status='pending'", [session.id,pi,next,record.id]);
    } else if (session.status === 'expired') {
      await db.run("UPDATE quote_stripe_checkout SET status='closed', session_id=? WHERE id=? AND status='pending'", [session.id, record.id]);
    }
  }
  async function prepareProduct(id,body) {
    if (!tax) throw fail('La fiche produit est indisponible dans cette configuration.');
    const p=await read(id);
    if (p.revision!==body.revision) throw fail('La soumission a changé. Recharge le dossier.');
    await verifyTaxAccount(stripe,account,live);
    return getProduct(stripe,p.product,body,live);
  }
  async function make(id, body, origin) {
    const p = await read(id);
    verifyConfirmation(p, body);
    if (tax && body.kind==='depot' && body.acompte!==true) throw fail('Confirme qu’il s’agit d’un acompte appliqué au contrat, pas d’un dépôt de garantie.');
    if (tax) await verifyTaxAccount(stripe,account,live);
    if (live && !tax) {
      const acct = await stripe.accounts.retrieveCurrent();
      if (acct.id !== account || !acct.charges_enabled) throw fail('Le compte Stripe ProtecToît n’est pas prêt à accepter les paiements.');
    }
    const fixed = { kind: body.kind, amount: body.amount, revision: p.revision };
    let record = await active(id);
    let product=null, taxTotal=null;
    if (tax && !record?.session_id) {
      product=await getProduct(stripe,p.product,body,live);
      taxTotal=await previewTax(stripe,p,product,fixed.amount,fixed.kind,live);
    }
    if (!record) {
      const fresh = randomUUID();
      // Condition atomique : aucun rapprochement ni changement de montant depuis l’aperçu.
      const inserted = await db.run(`INSERT OR IGNORE INTO quote_stripe_checkout
        (id,quote_id,kind,amount,revision,status,created_ms,tax_total)
        SELECT ?,q.id,?,?,?,'pending',?,? FROM quotes q
        WHERE q.id=? AND q.statut='acceptee' AND ROUND(q.montant*100)=?
        AND NOT EXISTS(SELECT 1 FROM invoices WHERE quote_id=q.id AND statut='payee')
        AND NOT EXISTS(SELECT 1 FROM quote_stripe_checkout WHERE quote_id=q.id AND status='review')
        AND ?=(SELECT COALESCE(SUM(amount),0) FROM quote_stripe_checkout WHERE quote_id=q.id AND status='paid')`,
        [fresh, fixed.kind, fixed.amount, fixed.revision, now(), taxTotal, id, p.total, p.paid]);
      record = inserted.changes ? await row(fresh) : await active(id);
    }
    if (!record || record.kind !== fixed.kind || record.revision !== fixed.revision || record.amount !== fixed.amount) {
      throw fail('Un autre lien ou paiement est déjà en cours pour cette soumission.');
    }
    let session;
    if (record.session_id) {
      session = await stripe.checkout.sessions.retrieve(record.session_id);
    } else {
      // Si la réponse réseau s’est perdue, réutiliser la même clé, sans dépasser sa durée de vie.
      if (now() - record.created_ms > 50 * 60 * 1000) throw fail('Création Stripe non confirmée. Vérifie la session avant de réessayer.');
      session = await stripe.checkout.sessions.create({
        mode: 'payment', locale: 'fr-CA', automatic_tax: { enabled: tax },
        ...(tax ? {billing_address_collection:'required',adaptive_pricing:{enabled:false}} : {}), integration_identifier: 'pt-crm-' + record.id.slice(0, 8),
        expires_at: Math.floor(record.created_ms / 1000) + 90 * 60,
        client_reference_id: 'pt-quote-' + record.id,
        metadata: { pt_quote: String(id), pt_kind: record.kind, ...(tax ? {pt_tax:'inclusive'} : {}) },
        line_items: [{ quantity: 1, price_data: { currency: 'cad', unit_amount: record.amount,
          ...(tax ? {product:product.id,tax_behavior:'inclusive'} : {product_data:{ name: 'TEST ProtecToît : ' + ({ depot: 'Dépôt', solde: 'Solde', complet: 'Paiement complet' })[record.kind] }}) } }],
        success_url: origin + '/soumissions?stripe=retour',
        cancel_url: origin + '/soumissions?stripe=annule',
      }, { idempotencyKey: 'pt-quote-test-' + record.id });
      if (!matchesSession(session, record, live, tax) || !String(session.id).startsWith(live?'cs_live_':'cs_test_')) throw fail('Session Stripe invalide.');
      await db.run('UPDATE quote_stripe_checkout SET session_id=? WHERE id=? AND session_id IS NULL', [session.id, record.id]);
    }
    await apply(record, session);
    if (session.status !== 'open' || session.payment_status === 'paid' || !session.url?.startsWith('https://checkout.stripe.com/')) {
      throw fail('Ce lien est déjà payé, expiré ou en traitement. Recharge l’aperçu.');
    }
    return { url: session.url, amount: record.amount, test: !live, product: p.product?.name || null };
  }
  async function expire(id) {
    const r = await active(id);
    if (!r || !r.session_id) throw fail('Aucun lien ouvert vérifiable. Vérifie Stripe si la connexion a été interrompue.');
    const cur = await stripe.checkout.sessions.retrieve(r.session_id);
    if (!matchesSession(cur,r,live,tax)) throw fail('Ce lien ne correspond pas à la soumission.');
    const next = cur.status === 'open' ? await stripe.checkout.sessions.expire(cur.id) : cur;
    await apply(r,next);
    if (next.status !== 'expired') throw fail('Le lien est déjà utilisé ou le règlement est en traitement.');
    return { cancelled:true };
  }
  async function confirmWebhook(raw, sig) {
    let event;
    try { event = stripe.webhooks.constructEvent(raw, sig || '', secret); }
    catch { throw fail('Signature Stripe invalide.', 400); }
    if (event.livemode !== live) return;
    if (event.type === 'charge.refunded') {
      const pi = event.data?.object?.payment_intent;
      if (typeof pi === 'string' && /^pi_/.test(pi)) await db.run("UPDATE quote_stripe_checkout SET status='review' WHERE payment_intent=? AND status='paid'",[pi]);
      return;
    }
    if (!events.has(event.type)) return;
    const incoming = event.data?.object;
    if (incoming?.object !== 'checkout.session' || !String(incoming.id).startsWith(live?'cs_live_':'cs_test_')) return;
    const id = /^pt-quote-([a-f0-9-]{36})$/.exec(incoming.client_reference_id || '')?.[1];
    if (!id) return;
    const record = await row(id);
    if (!record || record.status !== 'pending') return;
    // État courant Stripe plutôt qu’un ancien événement reçu dans le désordre.
    const session = await stripe.checkout.sessions.retrieve(incoming.id);
    await apply(record, session);
  }
  return { read, make, expire, confirmWebhook, prepareProduct };
}

function register(app, { auth, db, readQuote, env = process.env, stripeClient }) {
  const config = cfg(env);
  const enabled = Boolean(config);
  app.get('/api/quote-stripe/status', auth, (req, res) => res.json({ enabled, live:config?.live === true }));
  if (!enabled) return;
  const Stripe = require('stripe');
  const stripe = stripeClient || new Stripe(config.key, { apiVersion: '2026-11-18.endive', maxNetworkRetries: 2 });
  const handlers = createHandlers({ db, readQuote, stripe, secret:env.STRIPE_QUOTE_WEBHOOK_SECRET, live:config.live, account:config.account, tax:config.tax });
  const origin = config.origin;
  const route = handler => async (req, res) => {
    try { res.set('Cache-Control', 'no-store').json(await handler(req)); }
    catch (e) {
      const error = e.publicMessage ? e.message : 'Lecture Drive ou Stripe impossible. Aucun nouveau lien ne sera affiché.';
      res.status(e.publicMessage ? e.status : 503).json({ message: error });
    }
  };
  app.get('/api/quotes/:id/stripe-checkout', auth, route(req => handlers.read(req.params.id)));
  app.post('/api/quotes/:id/stripe-product', auth, route(req => handlers.prepareProduct(req.params.id,req.body || {})));
  app.post('/api/quotes/:id/stripe-checkout', auth, route(req => handlers.make(req.params.id, req.body || {}, origin)));
  app.post('/api/quotes/:id/stripe-checkout/expire', auth, route(req => handlers.expire(req.params.id)));
  app.post(webhookPath, route(async req => {
    await handlers.confirmWebhook(req.rawBody, req.get('stripe-signature'));
    return { received: true };
  }));
}

module.exports = { cfg, webhookPath, init, createHandlers, register };
