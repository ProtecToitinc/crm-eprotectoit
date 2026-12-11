'use strict';

const { createHash } = require('node:crypto');
const { fail } = require('./quote-stripe-rules');
const types = Object.freeze({
  toiture: { code:'txcd_20080007', label:'Protection, entretien ou réparation de toiture' },
  gouttieres: { code:'txcd_20010007', label:'Nettoyage de gouttières vendu seul' },
});

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const tidy = (value, size) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0,size) : '';
function jobAddress(raw) {
  const line1 = tidy(raw?.line1,135), city = tidy(raw?.city,80);
  const postal = tidy(raw?.postal_code,12).toUpperCase().replace(/\s/g,'');
  // Codes postaux québécois; aucune déduction depuis l'adresse de facturation.
  if (!line1 || !city || !/^[GHJ][0-9][A-Z][0-9][A-Z][0-9]$/.test(postal)) return null;
  return { line1, city, postal_code:postal.slice(0,3)+' '+postal.slice(3), state:'QC', country:'CA' };
}
function productPreview(id, number, rawAddress) {
  if (!/^[1-9]\d{0,12}$/.test(String(id))) throw fail('Soumission introuvable.',404);
  const n=String(number||'').trim();
  return { id:'pt_quote_'+id, name:/^\d{1,16}$/.test(n) ? 'Soumission ProtecToît '+n : null, address:jobAddress(rawAddress), types:Object.entries(types).map(([value,t])=>({value,label:t.label})) };
}
async function verifyTaxAccount(stripe, account, live) {
  if (live) {
    const acct=await stripe.accounts.retrieveCurrent();
    if (acct.id!==account || !acct.charges_enabled) throw fail('Le compte Stripe ProtecToît n’est pas prêt à accepter les paiements.');
  }
  const regs=await stripe.tax.registrations.list({status:'active',limit:100});
  const ca=(regs.data || []).filter(r=>r.status==='active' && r.livemode===live && r.country==='CA').map(r=>r.country_options?.ca);
  if (!ca.some(x=>x?.type==='standard') || !ca.some(x=>x?.type==='province_standard' && x.province_standard?.province==='QC')) {
    throw fail('Stripe doit confirmer la TPS et la TVQ actives avant de créer un lien.');
  }
}
async function getProduct(stripe, preview, body, live) {
  if (!preview?.name || !preview.address) throw fail('Numéro de soumission ou adresse du chantier au Québec manquant dans Drive.');
  const kind=Object.hasOwn(types,body.service) ? types[body.service] : null;
  if (!kind || body.verified !== true) throw fail('Confirme l’adresse du chantier et le type de travaux.');
  const fingerprint=hash([preview.address,kind.code]);
  const validate = obj => {
    if (!obj || obj.livemode!==live || !obj.active || obj.id!==preview.id || obj.name!==preview.name ||
      obj.metadata?.pt_chantier!==fingerprint || obj.metadata?.pt_source!=='crm-eprotectoit' ||
      (obj.tax_details?.tax_code ?? obj.tax_code)!==kind.code ||
      !/^taxloc_[a-zA-Z0-9_]+$/.test(obj.tax_details?.performance_location || '')) {
      throw fail('Une fiche Stripe existe, mais elle ne correspond plus à la soumission. Aucun doublon n’est créé.');
    }
    return { id:obj.id,name:obj.name };
  };
  try { return validate(await stripe.products.retrieve(preview.id)); }
  catch (e) { if (e.code!=='resource_missing') throw e; }
  const location=await stripe.rawRequest('POST','/v1/tax/locations',{type:'performance',address:preview.address},
    {idempotencyKey:'pt-taxloc-'+hash(preview.address)});
  if (!/^taxloc_[a-zA-Z0-9_]+$/.test(location?.id || '') || location.livemode!==live) throw fail('Stripe n’a pas confirmé l’adresse fiscale du chantier.');
  try {
    return validate(await stripe.products.create({id:preview.id,name:preview.name,
      tax_details:{tax_code:kind.code,performance_location:location.id},
      metadata:{pt_source:'crm-eprotectoit',pt_chantier:fingerprint}},
      {idempotencyKey:'pt-product-'+preview.id+'-'+fingerprint}));
  } catch (e) {
    if (e.code!=='resource_already_exists') throw e;
    return validate(await stripe.products.retrieve(preview.id));
  }
}
async function previewTax(stripe, p, product, amount, kind, live) {
  const address=p.product.address;
  const invoice=await stripe.invoices.createPreview({
    automatic_tax:{enabled:true}, currency:'cad', customer_details:{address},
    invoice_items:[{price_data:{product:product.id,currency:'cad',unit_amount:amount,tax_behavior:'inclusive'}}],
  });
  const taxes=invoice.total_taxes ?? [];
  if (invoice.livemode!==live || invoice.total!==amount || invoice.automatic_tax?.status!=='complete' ||
    taxes.length!==2 || taxes.some(x=>x.taxability_reason!=='standard_rated' || x.tax_behavior!=='inclusive' || x.amount<=0)) {
    throw fail('Stripe n’a pas confirmé la TPS et la TVQ pour ce chantier. Aucun lien créé.');
  }
  const tax=taxes.reduce((sum,x)=>sum+x.amount,0);
  if (kind==='complet' && Math.abs(tax-p.tps-p.tvq)>1) throw fail('Les taxes Stripe diffèrent de la soumission. Aucun lien créé.');
  return tax;
}
module.exports={productPreview,verifyTaxAccount,getProduct,previewTax};
