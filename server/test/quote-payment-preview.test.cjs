'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const ExcelJS=require('exceljs');
const express=require('express');
const {terms}=require('../quote-payment-terms');
const {previewPayment,register}=require('../quote-payment-preview');

function rig(overrides={}) {
  const q={id:1,reference:'SOU-DEMO',montant:1724.63,statut:'acceptee',client_id:1,...overrides};
  const doc={total:172463,subtotal:150000,tps:7500,tvq:14963,deposit:51739,fileName:'Soumission-fictive.xlsx'};
  return {
    doc, q,
    db:{get: async sql=>sql.includes('FROM quotes')?q:sql.includes('FROM invoices')?null:assert.fail(sql)},
    readQuote:async quote=>{assert.equal(quote.id,q.id);return doc}
  };
}
test('montant total, dépôt et solde reprennent les taxes une seule fois', async()=>{
  const r=await previewPayment(rig(),1);
  assert.equal(r.total,172463);assert.equal(r.deposit,51739);assert.equal(r.balanceAfterDeposit,120724);
  assert.equal(r.stripeReady,false);assert.equal(r.total,r.subtotal+r.tps+r.tvq);
});
test('l’écart du CRM bloque les trois montants',async()=>assert.rejects(previewPayment(rig({montant:1500}),1),/ne correspond pas/));
test('soumission non acceptée ou identifiant invalide jamais lus dans Drive',async()=>{
  const x=rig({statut:'envoyee'});x.readQuote=()=>assert.fail();
  await assert.rejects(previewPayment(x,1),/doit être acceptée/);
  await assert.rejects(previewPayment(x,'undefined'),/introuvable/);
});
test('ne fabrique pas un dépôt ou un solde et signale une facture déjà payée',async()=>{
  const x=rig();x.doc.deposit=null;
  const old=x.db.get;x.db.get=async s=>s.includes('FROM invoices')?{found:1}:old(s);
  const r=await previewPayment(x,1);assert.equal(r.deposit,null);assert.equal(r.balanceAfterDeposit,null);assert.equal(r.checkPaidInvoice,true);
});
test('classeur avec cellules du gabarit: total TTC exact, sans ajout implicite',async()=>{
  const wb=new ExcelJS.Workbook(),w=wb.addWorksheet('Soumission');
  const cells={F67:'Montant',G67:1500,F69:'TPS',G69:75,F71:'TVQ',G71:149.63,F73:'TOTAL',G73:1724.63,F75:'Nouv. Total',J75:{formula:'G73+I73',result:1724.63},D63:'Montant du dépôt',F63:517.39,D65:'Montant final',F65:1207.24};
  for(const [a,v] of Object.entries(cells))w.getCell(a).value=v;
  const copy=new ExcelJS.Workbook();await copy.xlsx.load(await wb.xlsx.writeBuffer());const sheet=copy.getWorksheet('Soumission');
  const val=c=>c.value?.result??c.value;
  assert.equal(terms(sheet,val).total,172463);
  sheet.getCell('J75').value=null;
  assert.throws(()=>terms(sheet,val),/total final/);
});
test('route de production GET authentifiée sans appel Stripe ni écriture',async t=>{
  const app=express();const x=rig();register(app,{...x,auth:(req,res,next)=>req.get('Authorization')==='Bearer fixture'?next():res.sendStatus(401)});
  const server=app.listen(0,'127.0.0.1');await new Promise((resolve,reject)=>server.once('listening',resolve).once('error',reject));
  t.after(()=>{server.closeAllConnections();server.close()});
  const url='http://127.0.0.1:'+server.address().port+'/api/quotes/1/prepared-payment';
  assert.equal((await fetch(url)).status,401);
  const headers={Authorization:'Bearer fixture'};
  const r=await fetch(url,{headers});assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');
  const body=await r.json();assert.equal(body.total,172463);assert.equal(body.stripeReady,false);
  assert.equal((await fetch(url,{headers,method:'POST'})).status,404);
});
