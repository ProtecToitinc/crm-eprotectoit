'use strict';

const { createHash } = require('node:crypto');
const kinds = ['depot', 'solde', 'complet'];
const fail = (message, status = 409) => Object.assign(new Error(message), { status, publicMessage: true });
function cents(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 600000) return null;
  const n = Math.round(value * 100);
  return Math.abs(value * 100 - n) < 0.0001 ? n : null;
}

function preview(quote, document, ledger) {
  if (quote.statut !== 'acceptee') throw fail('La soumission doit être acceptée.');
  if (cents(Number(quote.montant)) !== document.total) throw fail('Le montant CRM diffère du total taxes incluses dans Drive. Corrige l’écart avant de continuer.');
  if (ledger.externalPaid) throw fail('Une facture CRM est déjà marquée payée. Rapproche les paiements avant de demander un nouveau lien.');
  const paid = ledger.paid || 0;
  if (!Number.isSafeInteger(paid) || paid < 0 || paid > document.total) throw fail('Les paiements existants doivent être vérifiés.');
  const remainder = document.total - paid;
  const options = {
    depot: !paid && document.deposit && remainder > document.deposit ? document.deposit : null,
    solde: paid > 0 && paid === document.deposit && remainder ? remainder : null,
    complet: !paid && remainder ? remainder : null,
  };
  const revision = createHash('sha256').update(JSON.stringify([quote.id, quote.reference, document.driveId, document.version, document.total, document.subtotal, document.tps, document.tvq, document.deposit, document.referenceNumber, document.jobAddress, paid])).digest('hex');
  return { ...options, revision, total: document.total, subtotal: document.subtotal, tps: document.tps, tvq: document.tvq, paid, remainder, pending: ledger.pending ?? null, fileName: document.fileName };
}

function verifyConfirmation(p, body) {
  if (!kinds.includes(body.kind) || p.revision !== body.revision || !Number.isSafeInteger(body.amount) || !p[body.kind] || body.amount !== p[body.kind] || body.verified !== true) {
    throw fail('La soumission ou le solde a changé, ou la vérification manque. Recharge l’aperçu.');
  }
}

function matchesSession(session, record, live = false, tax = false) {
  return session?.livemode === live && session.mode === 'payment' &&
    session.currency === 'cad' && session.amount_total === record.amount &&
    (tax || session.amount_subtotal === record.amount) && session.automatic_tax?.enabled === tax &&
    session.client_reference_id === 'pt-quote-' + record.id &&
    session.metadata?.pt_quote === String(record.quote_id) &&
    session.metadata?.pt_kind === record.kind &&
    (!record.session_id || record.session_id === session.id);
}

module.exports = { cents, fail, preview, verifyConfirmation, matchesSession };
