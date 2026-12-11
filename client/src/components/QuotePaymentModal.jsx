import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';

const fmt = value => new Intl.NumberFormat('fr-CA', { currency:'CAD', style:'currency' }).format(value / 100);

export default function QuotePaymentModal({ quote, onClose }) {
  const dialog = useRef(null);
  const [data, setData] = useState(null);
  const [choice, setChoice] = useState('total');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let current = true;
    api.quotePayment.preview(quote.id).then(v => { if (current) setData(v); }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [quote.id]);
  async function copyAmount() {
    try {
      await navigator.clipboard.writeText((data[choice] / 100).toFixed(2));
      setCopied(true);
    } catch {
      setError('La copie est indisponible. Le montant reste affiché à l’écran.');
    }
  }
  return <dialog ref={dialog} aria-labelledby="quote-payment-title" onCancel={e => { e.preventDefault(); onClose(); }}
    style={{ width:'min(94vw, 520px)', padding:22, border:'1px solid var(--border)', borderRadius:14, color:'var(--fg)', background:'var(--surface)', boxShadow:'var(--shadow)' }}>
    <h2 id="quote-payment-title" style={{ fontSize:20, fontWeight:800, marginBottom:10 }}>Préparer un paiement</h2>
    <p>{quote.reference} · Montants taxes incluses</p>
    {!data && !error && <p role="status" style={{ marginTop:10 }}>Lecture de la soumission Drive…</p>}
    {error && <p role="alert" style={{ color:'#b54e43', marginTop:10 }}>{error}</p>}
    {data && <div style={{ display:'grid', gap:12, marginTop:12 }}>
      <p>Soumission : {data.fileName}</p>
      <p style={{ color:'var(--fg-muted)' }}>Sous-total : {fmt(data.subtotal)} · TPS : {fmt(data.tps)} · TVQ : {fmt(data.tvq)}</p>
      <label>Montant à préparer<br/><select value={choice} onChange={e => { setChoice(e.target.value); setCopied(false); }}>
        <option value="total">Montant total : {fmt(data.total)}</option>
        <option value="deposit" disabled={data.deposit == null}>Dépôt : {data.deposit == null ? 'non confirmé dans le contrat' : fmt(data.deposit)}</option>
        <option value="balanceAfterDeposit" disabled={data.balanceAfterDeposit == null}>Total moins le dépôt : {data.balanceAfterDeposit == null ? 'non disponible' : fmt(data.balanceAfterDeposit)}</option>
      </select></label>
      {choice === 'balanceAfterDeposit' && <p role="note">Vérifie que le dépôt a été reçu avant de demander ce solde.</p>}
      {data.checkPaidInvoice && <p role="note">Une facture liée est déjà marquée payée. Vérifie les paiements reçus pour éviter un doublon.</p>}
      <p style={{ fontSize:20, fontWeight:800 }}>{fmt(data[choice])}</p>
      <p style={{ color:'var(--fg-muted)' }}>Création du lien Stripe pas encore connectée. Aucun paiement n’est lancé ici.</p>
      <button type="button" className="btn-accent" onClick={copyAmount} style={{ width:'fit-content', borderRadius:8, padding:'7px 12px' }}>{copied ? 'Montant copié' : 'Copier le montant'}</button>
    </div>}
    <button type="button" className="seg" onClick={onClose} style={{ marginTop:16, borderRadius:8, padding:'7px 12px' }}>Fermer</button>
  </dialog>;
}
