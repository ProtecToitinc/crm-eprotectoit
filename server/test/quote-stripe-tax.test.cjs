const test=require('node:test');
const assert=require('node:assert/strict');
const { productPreview,verifyTaxAccount,getProduct,previewTax }=require('../quote-stripe-product');
const { matchesSession }=require('../quote-stripe-rules');
const addr={line1:'123 rue Fictive',city:'Laval',postal_code:'h7n1a2'};
const valid=()=>productPreview(42,'123',addr);
const body={service:'toiture',verified:true};
const missing=()=>Object.assign(new Error('missing'),{code:'resource_missing'});
test('fiche nommée avec le numéro Drive et adresse normalisée; aucune adresse hors Québec',()=>{
 const p=valid();assert.equal(p.name,'Soumission ProtecToît 123');assert.equal(p.id,'pt_quote_42');
 assert.equal(p.address.postal_code,'H7N 1A2');
 assert.equal(productPreview(42,'123',{...addr,postal_code:'K1A0A9'}).address,null);
 assert.equal(productPreview(42,'essai',addr).name,null);
});
test('crée et réutilise une fiche Stripe, sans doublon ni changement silencieux',async()=>{
 let product;let n=0; const s={rawRequest:async(method,path,b)=> {
   assert.equal(path,'/v1/tax/locations');assert.equal(b.type,'performance');assert.equal(b.address.state,'QC');
   return {id:'taxloc_fixture',livemode:false};
 },products:{retrieve:async()=>{if(!product)throw missing();return product;},create:async b=>{
   n++;return product={...b,active:true,livemode:false};
 }}};
 assert.deepEqual(await getProduct(s,valid(),body,false),{id:'pt_quote_42',name:'Soumission ProtecToît 123'});
 await getProduct(s,valid(),body,false);assert.equal(n,1);
 await assert.rejects(getProduct(s,valid(),{...body,service:'gouttieres'},false), /ne correspond plus/);
 await assert.rejects(getProduct(s,valid(),{...body,verified:false},false), /Confirme/);
 await assert.rejects(getProduct(s,valid(),body,true), /ne correspond plus/);
});
test('exige les inscriptions fédérale et provinciale actives',async()=>{
 const federal={status:'active',livemode:true,country:'CA',country_options:{ca:{type:'standard'}}};
 const qc={...federal,country_options:{ca:{type:'province_standard',province_standard:{province:'QC'}}}};
 let regs=[federal];
 const s={accounts:{retrieveCurrent:async()=>({id:'acct_owner',charges_enabled:true})},tax:{registrations:{list:async()=>({data:regs})}}};
 await assert.rejects(verifyTaxAccount(s,'acct_owner',true),/TPS et la TVQ/);regs=[federal,qc];
 await verifyTaxAccount(s,'acct_owner',true);
 await assert.rejects(verifyTaxAccount(s,'acct_wrong',true),/n’est pas prêt/);
});
test('aperçu Stripe Tax au même total et refus si taxes absentes ou écarts',async()=>{
 let taxes=[{amount:500,taxability_reason:'standard_rated',tax_behavior:'inclusive'},{amount:998,taxability_reason:'standard_rated',tax_behavior:'inclusive'}];
 const s={invoices:{createPreview:async req=>{
   assert.equal(req.invoice_items[0].price_data.tax_behavior,'inclusive');
   assert.equal(req.customer_details.address.state,'QC');
   return {livemode:true,automatic_tax:{status:'complete'},total:11498,total_taxes:taxes};
 }}};
 const p={product:valid(),tps:500,tvq:998};
 assert.equal(await previewTax(s,p,p.product,11498,'complet',true),1498);
 await assert.rejects(previewTax(s,{...p,tvq:800},p.product,11498,'complet',true),/diffèrent/);
 taxes=[taxes[0]];await assert.rejects(previewTax(s,p,p.product,11498,'complet',true),/n’a pas confirmé/);
});
test('une session ne correspond pas si les taxes automatiques sont désactivées',()=>{
 const r={amount:51739,id:'x',quote_id:42,kind:'depot'};
 const s={livemode:true,mode:'payment',currency:'cad',amount_total:51739,amount_subtotal:51739,client_reference_id:'pt-quote-x',metadata:{pt_quote:'42',pt_kind:'depot'},automatic_tax:{enabled:false}};
 assert.equal(matchesSession(s,r,true,true),false);s.automatic_tax.enabled=true;
 assert.equal(matchesSession(s,r,true,true),true);
});
