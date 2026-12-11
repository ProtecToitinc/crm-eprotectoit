import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';

const kinds = { depot:'Dépôt', solde:'Total moins le dépôt confirmé', complet:'Montant total' };
const fmt = value => new Intl.NumberFormat('fr-CA', { currency:'CAD', style:'currency' }).format(value / 100);

export default function QuotePaymentModal({ quote, onClose }) {
  const dialog = useRef(null);
  const [data, setData] = useState(null);
  const [choice, setChoice] = useState('total');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [stripe, setStripe] = useState(null);
  const [selected, setSelected] = useState('');
  const [verified, setVerified] = useState(false);
  const [service, setService] = useState('');
  const [acompte, setAcompte] = useState(false);
  const [productName, setProductName] = useState('');
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [stripeError, setStripeError] = useState('');
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let current = true;
    api.quotePayment.preview(quote.id).then(v => { if (current) setData(v); }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [quote.id]);
  useEffect(() => {
    let on = true;
    api.quoteStripe.status().then(async status => {
      if (!status?.enabled || !on) return;
      const p = await api.quoteStripe.preview(quote.id);
      if (on) { setStripe({ ...p, live:status.live }); setSelected(p.pending?.kind || (p.solde ? 'solde' : p.complet ? 'complet' : '')); }
    }).catch(e => { if (on) setStripeError(e.message); });
    return () => { on=false; };
  }, [quote.id, reload]);
  async function createLink() {
    if (busy || !stripe?.[selected] || !verified) return;
    setBusy(true); setStripeError('');
    try { const r=await api.quoteStripe.create(quote.id,{ kind:selected, amount:stripe[selected], revision:stripe.revision, verified, service, acompte }); setLink(r.url); }
    catch (e) { setStripeError(e.message); }
    finally { setBusy(false); }
  }
  async function createProduct() {
    if (busy || !stripe?.product?.name || !service || !verified) return;
    setBusy(true);setStripeError('');
    try {
      const product=await api.quoteStripe.product(quote.id,{ revision:stripe.revision, service, verified });
      setProductName(product.name);
    } catch(e) { setStripeError(e.message); }
    finally { setBusy(false); }
  }
  async function expireLink() {
    if (busy || !window.confirm('Désactiver le lien de paiement ouvert? Aucun paiement n’est annulé.')) return;
    setBusy(true); setStripeError('');
    try { await api.quoteStripe.expire(quote.id); setLink(''); setStripe(null); setReload(n=>n+1); }
    catch(e) { setStripeError(e.message); }
    finally { setBusy(false); }
  }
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
      {data.productName && <p>Fiche Stripe : <strong>{data.productName}</strong></p>}
      <p style={{ color:'var(--fg-muted)' }}>Sous-total : {fmt(data.subtotal)} · TPS : {fmt(data.tps)} · TVQ : {fmt(data.tvq)}</p>
      <label>Montant à préparer<br/><select value={choice} onChange={e => { setChoice(e.target.value); setCopied(false); }}>
        <option value="total">Montant total : {fmt(data.total)}</option>
        <option value="deposit" disabled={data.deposit == null}>Dépôt : {data.deposit == null ? 'non confirmé dans le contrat' : fmt(data.deposit)}</option>
        <option value="balanceAfterDeposit" disabled={data.balanceAfterDeposit == null}>Total moins le dépôt : {data.balanceAfterDeposit == null ? 'non disponible' : fmt(data.balanceAfterDeposit)}</option>
      </select></label>
      {choice === 'balanceAfterDeposit' && <p role="note">Vérifie que le dépôt a été reçu avant de demander ce solde.</p>}
      {data.checkPaidInvoice && <p role="note">Une facture liée est déjà marquée payée. Vérifie les paiements reçus pour éviter un doublon.</p>}
      <p style={{ fontSize:20, fontWeight:800 }}>{fmt(data[choice])}</p>
      <p style={{ color:'var(--fg-muted)' }}>{stripe ? 'Aucun lien n’est envoyé automatiquement.' : 'Création du lien Stripe pas encore disponible. Aucun paiement n’est lancé ici.'}</p>
      <button type="button" className="btn-accent" onClick={copyAmount} style={{ width:'fit-content', borderRadius:8, padding:'7px 12px' }}>{copied ? 'Montant copié' : 'Copier le montant'}</button>
    </div>}
    {stripeError && <p role="alert">{stripeError}</p>}
    {stripe && <section style={{ marginTop:18, borderTop:'1px solid var(--border)', paddingTop:12 }}>
      <h3>{stripe.live ? 'Paiement Stripe' : 'Paiement Stripe de test'}</h3>
      {stripe.product && <div style={{ display:'grid', gap:8 }}>
        {stripe.product.address ? <p>Adresse du chantier : {stripe.product.address.line1}, {stripe.product.address.city} ({stripe.product.address.postal_code})</p>
          : <p role="note">Il manque l’adresse du chantier au Québec dans la soumission Drive.</p>}
        <label>Type de travaux <select value={service} onChange={e=>{setService(e.target.value);setVerified(false);}} disabled={busy || !!link}>
          <option value="">Choisir…</option>
          {stripe.product.types.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}
        </select></label>
        <label><input type="checkbox" checked={verified} onChange={e=>setVerified(e.target.checked)}/> J’ai vérifié le chantier, le service et les paiements déjà reçus.</label>
        {productName ? <p role="status">Fiche Stripe : {productName}</p> :
          <button type="button" disabled={busy || !verified || !service || !stripe.product.address || !stripe.product.name} onClick={createProduct}>Créer la fiche Stripe</button>}
        <p>Stripe calcule la TPS et la TVQ à l’intérieur du montant signé. Aucun courriel n’est envoyé.</p>
      </div>}
      <p>Réglé par Stripe : {fmt(stripe.paid)} · Reste : {fmt(stripe.remainder)} (taxes incluses).</p>
      {stripe.remainder > 0 && !link && <>
        <label>Montant du lien <select value={selected} onChange={e => { setSelected(e.target.value); setAcompte(false); if (!stripe.product) setVerified(false); }} disabled={busy || !!stripe.pending}>
          <option value="">Choisir…</option>
          {Object.entries(kinds).map(([k,l]) => <option key={k} value={k} disabled={!stripe[k]}>{l}{stripe[k] ? ' : '+fmt(stripe[k]) : ' (non disponible)'}</option>)}
        </select></label>
        {!stripe.product && <p><label><input type="checkbox" checked={verified} onChange={e=>setVerified(e.target.checked)}/> J’ai confirmé le montant et les paiements déjà reçus.</label></p>}
        {stripe.product && selected==='depot' && <p><label><input type="checkbox" checked={acompte} onChange={e=>setAcompte(e.target.checked)}/> C’est un acompte appliqué au contrat, pas un dépôt de garantie.</label></p>}
        <button type="button" onClick={createLink} disabled={busy || !verified || !stripe[selected] || (!!stripe.product && (!service || !stripe.product.address || !stripe.product.name || (selected==='depot' && !acompte)))}>{busy ? 'Vérification…' : stripe.pending ? 'Récupérer le lien' : 'Créer le lien'}</button>
      </>}
      {link && <p><a href={link} target="_blank" rel="noreferrer">Ouvrir le lien Stripe</a>{' '}<button type="button" onClick={() => navigator.clipboard.writeText(link).catch(()=>setStripeError('La copie du lien est indisponible.'))}>Copier le lien</button></p>}
      {(link || stripe.pending) && <button type="button" onClick={expireLink} disabled={busy}>Désactiver le lien ouvert</button>}{' '}
      <button type="button" onClick={()=>{setLink('');setStripe(null);setVerified(false);setStripeError('');setReload(n=>n+1)}} disabled={busy}>Actualiser les paiements</button>
    </section>}
    <button type="button" className="seg" onClick={onClose} style={{ marginTop:16, borderRadius:8, padding:'7px 12px' }}>Fermer</button>
  </dialog>;
}
