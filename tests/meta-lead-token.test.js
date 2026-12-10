const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const source=fs.readFileSync(__dirname+'/../server/leads.js','utf8');
function setup(initial={}) {
  const secrets = new Map(Object.entries(initial));
  const settings = new Map([['meta_page_id','123456789']]);
  const fetched=[];
  const route=new Map();
  const externals = { './database': {}, './google': {}, './lib': {
    getSecret: async name=>secrets.get(name),
    setSecret: async (name,value)=>secrets.set(name,value),
    getSetting: async name=>settings.get(name),
    setSetting: async (name,value)=>settings.set(name,value),
  }};
  const ctx={require:n=>n==='crypto'?require(n):externals[n],module:{exports:{}},process:{env:{}}, URL, console, AbortSignal,
    fetch: async (uri,options)=>{fetched.push({uri:String(uri),auth:options.headers.Authorization});return {ok:true,json:async()=>({data:[]})};}};
  vm.createContext(ctx); vm.runInContext(source,ctx);
  const app = Object.fromEntries(['get','post','put','delete'].map(method=>[method,(path,...fns)=>route.set(method+':'+path,fns.at(-1))]));
  const lib=ctx.module.exports;
  lib.register(app,{auth(){}});
  async function call(method,path,req={}){
    let value; const res={json(v){value=v;return res;},status(){return res;}};
    await route.get(method+':'+path)(req,res);return value;
  }
  return {lib,secrets,settings,fetched,call};
}
test('existing Page credential still works',async()=>{const h=setup({meta_page_token:'fake-old'});assert.equal(await h.lib.getMetaLeadToken(),'fake-old');assert.equal((await h.lib.pollMeta()).ok,true);assert.equal(h.fetched[0].auth,'Bearer fake-old');});
test('lead credential is stored separately and used only in server Authorization header',async()=>{const h=setup({meta_page_token:'fake-old'});await h.call('put','/api/integrations',{body:{metaLeadsToken:'fake-new'}});assert.equal(h.secrets.get('meta_page_token'),'fake-old');assert.equal(h.secrets.get('meta_leads_token'),'fake-new');const r=await h.lib.pollMeta();assert.equal(r.ok,true);assert.equal(h.fetched[0].auth,'Bearer fake-new');assert.ok(!h.fetched[0].uri.includes('fake-new'));});
test('configuration exposes flags only and blank edits preserve both tokens',async()=>{const h=setup({meta_page_token:'fake-old',meta_leads_token:'fake-new'});await h.call('put','/api/integrations',{body:{metaLeadsToken:'',metaPageToken:''}});const r=await h.call('get','/api/integrations');assert.equal(r.meta.hasLeadToken,true);assert.equal(r.meta.hasPageToken,true);assert.ok(!JSON.stringify(r).includes('fake-'));assert.equal(await h.lib.getMetaLeadToken(),'fake-new');});
test('disconnect no longer leaves the dedicated lead token behind',async()=>{const h=setup({meta_page_token:'fake-old',meta_leads_token:'fake-new'});await h.call('post','/api/meta/disconnect');assert.equal(await h.lib.getMetaLeadToken(),'');assert.equal((await h.lib.pollMeta()).ok,false);assert.equal(h.fetched.length,0);});
