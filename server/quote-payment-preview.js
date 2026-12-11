'use strict';

const { cents, fail } = require('./quote-payment-terms');

async function previewPayment({ db, readQuote }, id) {
  if (!/^[1-9]\d{0,12}$/.test(String(id))) throw fail('Soumission introuvable.', 404);
  const quote = await db.get('SELECT id, reference, montant, statut, client_id FROM quotes WHERE id=?', [id]);
  if (!quote) throw fail('Soumission introuvable.', 404);
  if (quote.statut !== 'acceptee') throw fail('La soumission doit être acceptée pour préparer un paiement.');
  const document = await readQuote(quote);
  if (cents(Number(quote.montant)) !== document.total) {
    throw fail('Le montant du CRM ne correspond pas au total taxes incluses dans le document Drive. Vérifie les deux montants.');
  }
  if (!Number.isSafeInteger(document.total) || document.total <= 0 ||
      document.total !== document.subtotal + document.tps + document.tvq) {
    throw fail('Le total de la soumission n’est pas vérifiable.');
  }
  const deposit = Number.isSafeInteger(document.deposit) && document.deposit > 0 && document.deposit < document.total ? document.deposit : null;
  const invoice = await db.get("SELECT 1 AS found FROM invoices WHERE quote_id=? AND statut='payee' LIMIT 1", [quote.id]);
  return {
    total: document.total, subtotal: document.subtotal, tps: document.tps, tvq: document.tvq,
    deposit, balanceAfterDeposit: deposit == null ? null : document.total - deposit,
    fileName: document.fileName, productName: /^\d{1,16}$/.test(document.referenceNumber || '') ? 'Soumission ProtecToît ' + document.referenceNumber : null, checkPaidInvoice: Boolean(invoice), stripeReady: false,
  };
}

function register(app, { auth, db, readQuote }) {
  app.get('/api/quotes/:id/prepared-payment', auth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await previewPayment({ db, readQuote }, req.params.id)); }
    catch (err) { res.status(err.publicMessage ? err.status : 503).json({
      message: err.publicMessage ? err.message : 'Impossible de lire le document Drive. Aucun montant n’a été préparé.'
    }); }
  });
}

module.exports = { previewPayment, register };
