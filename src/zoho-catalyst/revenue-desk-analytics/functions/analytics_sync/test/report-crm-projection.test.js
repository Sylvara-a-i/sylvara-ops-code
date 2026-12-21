'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createReportCrmProjectionWriter,FIELDS,projection}=require('../lib/report-crm-projection');
const hash=x=>crypto.createHash('sha256').update(x).digest('hex'),clone=x=>structuredClone(x);
function fixture(){
 const at=1800000000000,rows=new Map();let puts=0;const calls=[];
 const binding={clientId:'client',deploymentId:'test',dealId:'19000001',accountId:'19000002',contactId:'19000003',
  configurationVersion:'config',periodStart:'2026-09-01',periodEnd:'2026-09-08'};
 const snapshot={binding,nativeRelationshipEvidenceSha256:hash('native'),
  report:{completed:true,fresh:true,validated:true,generationKey:hash('bundle'),manifestSha256:hash('manifest'),
   sourceRevisionDigest:hash('source'),summary:{role:'summary',generationKey:hash('summary'),documentSha256:hash('pdf'),privateReceiptKey:hash('receipt')}},
  recipient:{contactId:binding.contactId,address:'synthetic@example.com',explicitlySelected:true,verified:true,eligible:true,suppressed:null,suppressionStatus:'provider_enforcement_pending',consentEvidenceDigest:'a'.repeat(64),preflightEvidenceDigest:'b'.repeat(64),
   verifiedAt:at-1000,expiresAt:at+60000,verificationDigest:hash('recipient')}};
 const link={url:'https://workdrive.zoho.com/file/synthetic?version=1',access:'authenticated_private',qualificationDigest:hash('link'),
  expiresAt:at+60000,manifestSha256:snapshot.report.manifestSha256,documentSha256:snapshot.report.summary.documentSha256};
 const records={deal:{id:binding.dealId,Modified_Time:'2026-09-08T00:00:00+00:00',Deployment_Record_ID:'test',
  Configuration_Version:'config',Test_Status:'Completed',Account_Name:{id:binding.accountId},Contact_Name:{id:binding.contactId}},
  contact:{id:binding.contactId,Account_Name:{id:binding.accountId},Email:snapshot.recipient.address}};
 const store={get:async key=>clone(rows.get(key)||null),insert:async(key,state)=>{
  if(!rows.has(key)){projection(state);rows.set(key,{key,version:1,state:clone(state)});}return clone(rows.get(key));},
  compareAndSwap:async(row,state)=>{if(rows.get(row.key)?.version!==row.version)return null;
   projection(state);const fresh={key:row.key,version:row.version+1,state:clone(state)};rows.set(row.key,fresh);return clone(fresh);}};
 const options={store,readRecords:async()=>clone(records),readProjection:async()=>clone({snapshot,link}),
  authorize:async()=>true,authorizationProvider:async()=>`Zoho-oauthtoken ${'x'.repeat(30)}`,now:()=>at,
  binding:{apiOrigin:'https://sandbox.zohoapis.com',crmOrganizationSha256:hash('606'),environment:'development',principalQualificationDigest:hash('principal'),
   schemaDigest:hash('schema'),verifiedAt:at-1000,expiresAt:at+60000,timeoutMs:1000},
  fetchImpl:async(url,request)=>{puts++;calls.push({url,request});const body=JSON.parse(request.body);
   Object.assign(records.deal,Object.fromEntries(FIELDS.map(k=>[k,body.data[0][k]])));
   return new Response(JSON.stringify({data:[{status:'success',code:'SUCCESS',details:{id:binding.dealId}}]}),
    {status:200,headers:{'content-type':'application/json'}});}};
 return {options,records,snapshot,link,rows,calls,get puts(){return puts;},write:()=>createReportCrmProjectionWriter(options)({dealId:binding.dealId})};
}
test('a production CRM origin or missing sandbox qualification cannot start a projection',()=>{
 for(const change of [{apiOrigin:'https://www.zohoapis.com'},{crmOrganizationSha256:undefined}]){
  const f=fixture();Object.assign(f.options.binding,change);
  assert.throws(()=>createReportCrmProjectionWriter(f.options),{code:'REPORT_CRM_PROJECTION_HELD'});
  assert.equal(f.puts,0);assert.equal(f.rows.size,0);
 }
});
test('five-field conditional PUT suppresses workflows/cadences, verifies and never repeats',async()=>{
 const f=fixture();assert.deepEqual(await f.write(),{status:'verified'});assert.deepEqual(await f.write(),{status:'verified'});
 assert.equal(f.puts,1);const {url,request}=f.calls[0];assert.equal(url,'https://sandbox.zohoapis.com/crm/v8/Deals/19000001');
 assert.equal(request.method,'PUT');assert.equal(request.redirect,'error');assert.equal(request.headers['If-Unmodified-Since'],'2026-09-08T00:00:00+00:00');
 const body=JSON.parse(request.body);assert.deepEqual(body.trigger,[]);assert.deepEqual(body.data[0].skip_feature_execution,[{name:'cadences'}]);
 assert.deepEqual(Object.keys(body.data[0]).filter(k=>k!=='skip_feature_execution').sort(),[...FIELDS].sort());
 assert.equal(body.data[0].Test_Report_Delivery_Status,'Held');
});
test('concurrent repeats own one claim and PUT',async()=>{const f=fixture();const results=await Promise.allSettled([f.write(),f.write()]);
 assert.equal(f.puts,1);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);});
test('a competing unresolved claim between lookup and insert or correction stays ambiguous',async()=>{
 for(const conflict of ['winner returned','lost insert','lost correction','unreadable insert','unreadable correction']){
  const f=fixture(),store=f.options.store,send=f.options.fetchImpl;
  const uncertain={code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true};
  const correction=conflict.endsWith('correction');
  if(correction){
   await f.write();
   f.snapshot.report.manifestSha256=f.link.manifestSha256=hash('corrected');
  }
  const before=f.puts,method=correction?'compareAndSwap':'insert',save=store[method];
  f.options.fetchImpl=async(...args)=>{await send(...args);throw Error('lost response');};
  // Let another writer take the same slot after this writer saw the old head.
  store[method]=async(...args)=>{
   store[method]=save;
   await assert.rejects(f.write(),uncertain);
   if(conflict.startsWith('unreadable'))throw Error('winner lookup unavailable');
   const result=await save(...args);
   return conflict==='lost insert'?null:result;
  };
  await assert.rejects(f.write(),uncertain);
  assert.equal([...f.rows.values()][0].state.phase,'dispatch_claimed');
  assert.deepEqual(await f.write(),{status:'verified'});
  assert.equal(f.puts,before+1);
 }
});
test('a null claim response and unavailable winner read keep the competing CRM effect unresolved',async()=>{
 for(const failure of ['empty','unavailable']){
  const f=fixture(),store=f.options.store,save=store.insert,read=store.get,send=f.options.fetchImpl;
  const uncertain={code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true};
  let lookups=0;
  f.options.fetchImpl=async(...args)=>{await send(...args);throw Error('lost response');};
  store.insert=async()=>{
   store.insert=save;
   await assert.rejects(f.write(),uncertain);
   store.get=async()=>{lookups++;if(failure==='empty')return null;throw Error('unavailable');};
   return null;
  };
  await assert.rejects(f.write(),uncertain);
  assert.equal(lookups,1);
  assert.equal(f.puts,1);
  store.get=read;
  assert.deepEqual(await f.write(),{status:'verified'});
  assert.equal(f.puts,1);
 }
});
test('reading our own claim after a null insert cannot authorize a PUT or make this attempt ambiguous',async()=>{
 const f=fixture(),save=f.options.store.insert;
 f.options.store.insert=async(...args)=>{await save(...args);return null;};
 await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:false});
 const consumed=clone(f.rows);
 assert.equal([...consumed.values()][0].state.phase,'dispatch_claimed');
 await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true});
 assert.deepEqual(f.rows,consumed);assert.equal(f.puts,0);
});
test('ambiguous response with exact independent readback settles without another PUT',async()=>{
 const f=fixture(),send=f.options.fetchImpl;f.options.fetchImpl=async(...args)=>{await send(...args);throw Error('lost response');};
 await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true});
 assert.deepEqual(await f.write(),{status:'verified'});assert.equal(f.puts,1);
});
test('unknown outcome without matching readback remains held without replay',async()=>{
 const f=fixture();let requests=0;f.options.fetchImpl=async()=>{requests++;throw Error('unknown');};
 const uncertain={code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true};
 await assert.rejects(f.write(),uncertain);
 await assert.rejects(f.write(),uncertain);
 f.options.readRecords=async()=>{throw Error('independent read unavailable');};
 await assert.rejects(f.write(),uncertain);
 assert.equal(requests,1);
});
test('an expired link or unavailable delivery cannot clear uncertainty about a previous PUT',async()=>{
 for(const fault of ['link','delivery']){
  const f=fixture(),send=f.options.fetchImpl,get=f.options.store.get,expiry=f.link.expiresAt;
  const uncertain={code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true};
  f.options.fetchImpl=async(...args)=>{await send(...args);throw Error('lost response');};
  await assert.rejects(f.write(),uncertain);
  const consumed=clone(f.rows),[key]=f.rows.keys();
  if(fault==='link')f.link.expiresAt=f.options.now();
  else f.options.store.get=async id=>{if(id!==key)throw Error('delivery unavailable');return get(id);};
  await assert.rejects(f.write(),uncertain);
  assert.deepEqual(f.rows,consumed);
  f.link.expiresAt=expiry;f.options.store.get=get;
  assert.deepEqual(await f.write(),{status:'verified'});
  assert.equal(f.puts,1);
 }
});
test('a different Deal cannot read the projection claim',async()=>{
 const f=fixture();let reads=0;
 f.options.store.get=async()=>{reads++;return null;};
 await assert.rejects(createReportCrmProjectionWriter(f.options)({dealId:'19000004'}),
  {code:'REPORT_CRM_PROJECTION_HELD',ambiguous:false});
 assert.equal(reads,0);assert.equal(f.puts,0);
});
test('foreign relationship, stale source, recipient mismatch or public link cannot PUT',async()=>{
 for(const change of [f=>f.records.deal.Deployment_Record_ID='foreign',f=>f.snapshot.report.fresh=false,
  f=>f.records.contact.Email='other@example.com',f=>f.link.access='public']){
  const f=fixture();change(f);await assert.rejects(f.write());assert.equal(f.puts,0);
 }
});
test('cohort drift after durable claim cannot PUT',async()=>{
 const f=fixture(),read=f.options.readRecords;let reads=0;f.options.readRecords=async()=>{if(++reads===2)f.records.deal.Modified_Time='2026-09-08T00:00:01+00:00';return read();};
 await assert.rejects(f.write());assert.equal(f.puts,0);
});
test('deadline before CRM dispatch has a definite outcome and performs no PUT',async t=>{
 const f=fixture();let elapsed=0;
 t.mock.method(performance,'now',()=>elapsed);
 f.options.authorize=async()=>{elapsed=f.options.binding.timeoutMs;return true;};
 await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:false});
 assert.equal(f.puts,0);
});
test('timeout cancels native request and a late result cannot verify or dispatch another PUT',async t=>{
 // Expire only after the transport has started. Wall-clock time under
 // load could otherwise cancel a preparatory read and never test a PUT.
 const f=fixture(),started=Promise.withResolvers(),late=Promise.withResolvers();
 let requests=0,elapsed=0;
 t.mock.timers.enable({apis:['setTimeout']});
 t.mock.method(performance,'now',()=>elapsed);
 f.options.fetchImpl=async(url,request)=>{requests++;started.resolve(request.signal);return late.promise;};
 const pending=f.write();
 const signal=await Promise.race([started.promise,pending]);
 assert.equal(signal.aborted,false);
 elapsed=f.options.binding.timeoutMs;
 t.mock.timers.tick(elapsed);
 await assert.rejects(pending,{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true});
 assert.equal(signal.aborted,true);
 late.resolve(new Response(JSON.stringify({data:[{status:'success',code:'SUCCESS',details:{id:f.records.deal.id}}]}),
  {status:200,headers:{'content-type':'application/json'}}));
 await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:true});
 assert.equal(requests,1);
 assert.equal([...f.rows.values()][0].state.phase,'dispatch_claimed');
});
test('already cancelled operation performs no store or network operation',async()=>{
 const f=fixture(),c=new AbortController();c.abort();let reads=0;f.options.readProjection=async()=>{reads++;throw Error('unexpected');};
 await assert.rejects(createReportCrmProjectionWriter(f.options)({dealId:'19000001',signal:c.signal}));assert.equal(reads,0);assert.equal(f.puts,0);
});

test('revoked actor immediately before dispatch prevents PUT despite unchanged PDF and recipient',async()=>{
 const f=fixture();let authorized=0;f.options.authorize=async request=>{authorized++;assert.equal(request.action,'project');return false;};
 await assert.rejects(f.write());assert.equal(authorized,1);assert.equal(f.puts,0);
});
test('corrected revision advances one verified per-test claim and preserves unknown-write barrier',async()=>{
 const f=fixture();await f.write();const old=[...f.rows.values()][0];
 f.snapshot.report.manifestSha256=hash('corrected manifest');f.link.manifestSha256=f.snapshot.report.manifestSha256;
 await f.write();assert.equal(f.puts,2);assert.equal(f.rows.size,1);assert.equal([...f.rows.values()][0].version,old.version+2);
 const g=fixture();g.options.fetchImpl=async()=>{throw Error('unknown');};await assert.rejects(g.write());
 g.snapshot.report.manifestSha256=hash('corrected');g.link.manifestSha256=g.snapshot.report.manifestSha256;
 await assert.rejects(g.write());assert.equal(g.rows.size,1);
});

test('link or recipient expiring during final actor authorization cannot dispatch PUT',async()=>{
 for(const type of ['link','recipient']){
  const f=fixture();const at=f.options.now();f.options.now=()=>at;
  if(type==='link')f.link.expiresAt=at+10;else f.snapshot.recipient.expiresAt=at+10;
  f.options.authorize=async()=>{f.options.now=()=>at+11;return true;};
  // The writer captures now; advance its shared closure rather than replacing it.
  let clock=at;f.options.now=()=>clock;f.options.authorize=async()=>{clock=at+11;return true;};
  await assert.rejects(f.write());assert.equal(f.puts,0);
 }
});


test('the queued CRM write checks the link and recipient at the actual dispatch boundary',async()=>{
 for(const deadline of ['link','recipient'])for(const elapsed of [9,10]){
  const f=fixture();
  let at=f.options.now(),authorized=false;
  const expiresAt=at+10;
  if(deadline==='link')f.link.expiresAt=expiresAt;
  else f.snapshot.recipient.expiresAt=expiresAt;
  f.options.authorize=async()=>{authorized=true;return true;};
  f.options.now=()=>{
   // Advance after the actor check but before the queued transport runs.
   if(authorized){authorized=false;queueMicrotask(()=>{at+=elapsed;});}
   return at;
  };
  if(elapsed===10){
   await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:false});
   assert.equal(f.puts,0);
   assert.equal([...f.rows.values()][0].state.phase,'dispatch_claimed');
   const consumed=clone(f.rows);
   // A renewed link cannot release a consumed claim, even when this process
   // observed zero PUTs. The next invocation can only verify exact readback.
   if(deadline==='link')f.link.expiresAt=at+30000;
   await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD'});
   assert.equal(f.puts,0);
   assert.deepEqual(f.rows,consumed);
  }else{
   assert.deepEqual(await f.write(),{status:'verified'});
   assert.equal(f.puts,1);
  }
  assert.equal(at,expiresAt-10+elapsed);
 }
});

test('exact terminal rejection projects Failed once and malformed failure cannot project',async()=>{
 for(const corrupt of [false,true]){
  const f=fixture(),at=f.options.now(),key=hash('report-initial-delivery-v1\0'+f.snapshot.binding.deploymentId);
  const snapshot=require('../lib/report-delivery-control').validateSnapshot(f.snapshot,at);
  const state={kind:'report_delivery_v1',mode:'initial',phase:'provider_rejected',claimToken:hash('owner'),createdAt:at,confirmBy:at,
   snapshot,inboxReceipt:'unknown',readReceipt:'unknown',followUp:'unknown',provider:{accepted:false,rejectionCode:corrupt?'CUSTOM_ERROR':'NOT_ALLOWED',rejectedAt:at}};
  f.rows.set(key,{key,version:2,state});
  if(corrupt){await assert.rejects(f.write());assert.equal(f.puts,0);}
  else{assert.equal((await f.write()).status,'verified');assert.equal(f.records.deal.Test_Report_Delivery_Status,'Failed');await f.write();assert.equal(f.puts,1);}
 }
});

test('a settled resend retains its status across automatic replay and stale resend confirmation',async()=>{
 for(const corrected of [false,true]){
  const f=fixture(),at=f.options.now(),initial=hash('report-initial-delivery-v1\0'+f.snapshot.binding.deploymentId);
  const snapshot=require('../lib/report-delivery-control').validateSnapshot(f.snapshot,at);
  function save(key,createdAt,accepted,source=snapshot){
   const provider=accepted?{accepted:true,messageReferenceDigest:hash('sent'),acceptedAt:at}
    :{accepted:false,rejectionCode:'NOT_ALLOWED',rejectedAt:at};
   f.rows.set(key,{key,version:2,state:{kind:'report_delivery_v1',mode:key===initial?'initial':'resend',
    phase:accepted?'provider_accepted':'provider_rejected',claimToken:hash('owner'),createdAt,confirmBy:at,
    snapshot:source,inboxReceipt:'unknown',readReceipt:'unknown',followUp:'unknown',provider}});
  }
  const original=clone(snapshot);
  if(corrected)original.report.summary.documentSha256=hash('previous PDF');
  save(initial,at-100,true,original);
  await f.write();
  const project=deliveryOperationKey=>createReportCrmProjectionWriter(f.options)({dealId:snapshot.binding.dealId,deliveryOperationKey});
  const latest=hash('current resend'),stale=hash('previous resend');
  save(stale,at-90,!corrected);
  save(latest,at-50,corrected);
  assert.equal((await project(latest)).status,'verified');
  const status=corrected?'Provider Accepted':'Failed';
  assert.equal(f.records.deal.Test_Report_Delivery_Status,status);
  const before=f.puts;
  const same=hash('same outcome'),tie=hash('tied confirmation');
  save(same,at-10,corrected);
  save(tie,at-10,!corrected);
  assert.equal((await project(same)).status,'verified');
  await assert.rejects(project(tie),{code:'REPORT_CRM_PROJECTION_HELD'});
  await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD'});
  await assert.rejects(project(stale),{code:'REPORT_CRM_PROJECTION_HELD'});
  assert.equal((await project(same)).status,'verified');
  assert.equal(f.puts,before);assert.equal(f.records.deal.Test_Report_Delivery_Status,status);
  // A subsequent distinct confirmation can supersede the settled status.
  const next=hash('next resend');
  save(next,at,!corrected);
  assert.equal((await project(next)).status,'verified');
  await assert.rejects(project(latest),{code:'REPORT_CRM_PROJECTION_HELD'});
  assert.equal(f.records.deal.Test_Report_Delivery_Status,corrected?'Failed':'Provider Accepted');
  assert.equal(f.puts,before+1);
 }
});

test('CRM recipient limits apply before a projection claim and never truncate an address',async()=>{
 for(const length of [100,101]){
  const f=fixture(),suffix='@'+'b'.repeat(40)+'.invalid';
  const address='a'.repeat(length-suffix.length)+suffix;
  f.snapshot.recipient.address=f.records.contact.Email=address;
  if(length===100){
   assert.equal((await f.write()).status,'verified');
   assert.equal(f.records.deal.Test_Report_Recipient_Email,address);
   assert.equal(f.puts,1);
  }else{
   await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:false});
   assert.equal(f.puts,0);assert.equal(f.rows.size,0);
  }
 }
});

test('unbound or conflicting delivery operations cannot acquire an Unknown CRM write',async()=>{
 for(const fault of ['absent','wrong key','wrong mode','confirmation','different document','different recipient','contradictory proof']){
  const f=fixture(),at=f.options.now(),key=hash('report-initial-delivery-v1\0'+f.snapshot.binding.deploymentId);
  const snapshot=require('../lib/report-delivery-control').validateSnapshot(f.snapshot,at);
  const state={kind:'report_delivery_v1',mode:'initial',phase:'dispatch_started',claimToken:hash('owner'),createdAt:at,
   confirmBy:at,snapshot,inboxReceipt:'unknown',readReceipt:'unknown',followUp:'unknown'};
  if(fault==='wrong mode')state.mode='resend';
  if(fault==='confirmation')state.phase='confirmation';
  if(fault==='different document')snapshot.report.summary.documentSha256=hash('changed');
  if(fault==='different recipient')snapshot.recipient.verificationDigest=hash('changed');
  if(fault==='contradictory proof')state.provider={accepted:true};
  if(fault!=='absent')f.rows.set(key,{key:fault==='wrong key'?hash('foreign'):key,version:1,state});
  const before=clone(f.rows);
  await assert.rejects(createReportCrmProjectionWriter(f.options)({dealId:f.snapshot.binding.dealId,
   deliveryOperationKey:key}),{code:'REPORT_CRM_PROJECTION_HELD'});
  assert.deepEqual(f.rows,before);assert.equal(f.puts,0);
 }
});

test('an Unknown CRM field without its encrypted owner cannot be overwritten by the initial projection',async()=>{
 const f=fixture();
 f.records.deal.Test_Report_Delivery_Status='Unknown';
 await assert.rejects(f.write(),{code:'REPORT_CRM_PROJECTION_HELD',ambiguous:false});
 assert.equal(f.puts,0);assert.equal(f.rows.size,0);
});
