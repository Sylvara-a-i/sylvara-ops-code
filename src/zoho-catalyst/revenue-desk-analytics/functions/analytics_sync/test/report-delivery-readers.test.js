'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {installOfflineGuard}=require('../../../../revenue-desk-release/test/helpers/offline-guard');
const guard=installOfflineGuard();test.after(()=>{guard.restore();assert.deepEqual(guard.blocked,[]);});
const {createReconciledReportFixture}=require('./helpers/reconciled-report-fixture');
const {createWorkDriveDraftFixture}=require('./helpers/workdrive-draft-fixture');
const {prepareFreeTestDocument}=require('../../../tools/prepare-free-test-draft');
const {createDurableReportComposition}=require('../../../tools/create-durable-report-composition');
const {createReportDeliveryReaders,createManagedReportDeliveryReaders}=require('../../../tools/create-report-delivery-readers');
const {createReportDeliveryFactory}=require('../../../tools/create-report-delivery-factory');
const {createReportRunStore}=require('../lib/report-run-store');
const {canonicalJson}=require('../lib/facts');
const {loadDeployment}=require('../../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/runtime-service');
const sha=x=>crypto.createHash('sha256').update(typeof x==='string'?x:canonicalJson(x)).digest('hex');
async function fixture(){
 const f=await createReconciledReportFixture(),prepared=await f.readInput(f.identity);
 const source=prepareFreeTestDocument(prepared.input,{now:f.now(),synthetic:true,callDetails:prepared.callDetails});
 const d=createWorkDriveDraftFixture(source,{now:f.now()});
 const pair=await createDurableReportComposition({...f.readerOptions,reportRunStore:d.runs,workdrive:d.workdrive,
  readDestinationBinding:d.readDestinationBinding,now:f.now,synthetic:true,reportBundle:true,
  pdfRenderer:{version:'synthetic-pair-v1',qualificationDigest:'d'.repeat(64),async render(){return Buffer.from('%PDF-1.7\n synthetic source proof\n%%EOF\n');}}})(f.identity);
 const row=await f.runtime.store.unique(f.runtime.config.tables.DEPLOYMENT_TABLE,'DEPLOYMENT_ID',f.identity.deploymentId);
 const deployment=await loadDeployment(f.runtime.store,row,f.runtime.config);
 const config=await f.runtime.store.unique(f.runtime.config.tables.CONFIGURATION_VERSION_TABLE,'CONFIGURATION_VERSION_ID',deployment.configurationVersionId);
 const b={...f.identity,dealId:deployment.crmDealId,accountId:'190000002',contactId:'190000003',configurationVersion:deployment.configurationVersion,
  configurationVersionId:deployment.configurationVersionId,originalLeadId:'19000000004',intakeSubmissionId:'intake:test'};
 const native={originalLeadId:b.originalLeadId,journeyId:b.intakeSubmissionId,accountId:b.accountId,contactId:b.contactId,dealId:b.dealId,convertedAt:'2026-08-20T12:00:00.000Z'};
 const actor={kind:'internal_controller',identity:'operator_'+sha('actor')},worker={kind:'terminal_worker',identity:'operator_'+sha('worker')};
 const authorityDigest=sha('authority'),proof={kind:'report_delivery_attestation_v1',phase:'approved',identity:b,authorityDigest,
  nativeRelationshipEvidenceSha256:sha(native),configurationSourceDigest:sha(config.CONFIGURATION_JSON),verifiedAt:f.now(),expiresAt:f.now()+3600000,
  recipient:{contactId:b.contactId,address:'owner@example.invalid',explicitlySelected:true,verified:true,eligible:true,suppressed:null,suppressionStatus:'provider_enforcement_pending',consentEvidenceDigest:'a'.repeat(64),preflightEvidenceDigest:'b'.repeat(64),
   verificationDigest:sha('verified recipient'),nativeRelationshipEvidenceSha256:sha(native),verifiedAt:f.now(),expiresAt:f.now()+3600000},actors:[actor,worker]};
 const request=require('./helpers/report-recipient-fixture').requestEvidence(native,proof.recipient.address);
 const preflight=require('../lib/report-recipient-preflight').qualifyReportRecipient({request,contact:{id:b.contactId,Account_Name:{id:b.accountId},Email:proof.recipient.address,Email_Opt_Out:false},native,now:f.now()});
 proof.recipient.consentEvidenceDigest=preflight.consentEvidenceDigest;proof.recipient.preflightEvidenceDigest=preflight.evidenceDigest;
 await d.runs.insert(sha(`report-delivery-attestation-v1\0${b.dealId}\0${b.deploymentId}`),proof);
 const records={deal:{id:b.dealId,Deployment_Record_ID:b.deploymentId,Configuration_Version:b.configurationVersion,Test_Status:'Completed',
  Account_Name:{id:b.accountId},Contact_Name:{id:b.contactId},Intake_Submission_ID:b.intakeSubmissionId,Test_Report_Revision:pair.manifestSha256,
  Test_Report_Recipient_Email:proof.recipient.address,Email_Opt_Out:false,Test_Report_Recipient_Verified_At:new Date(f.now()).toISOString()},
  contact:{id:b.contactId,Account_Name:{id:b.accountId},Email:proof.recipient.address,Email_Opt_Out:false}};
 const options={...f.readerOptions,reportRunStore:d.runs,crm:{getReportRecords:async()=>structuredClone(records),getReportRequestEvidence:async()=>structuredClone(request)},
  readNativeConversion:async()=>structuredClone(native),readIntakeLineage:async()=>({originalLeadId:b.originalLeadId,journeyId:b.intakeSubmissionId}),
  authorityDigest,privateView:{template:'https://workdrive.zoho.com/file/{resourceId}?version={versionNumber}',qualificationDigest:sha('version URL'),expiresAt:f.now()+3600000},synthetic:true};
 return {f,d,b,pair,proof,records,options,actor,worker};
}
test('actual canonical gate joins immutable pair, native lineage and per-test recipient without render/upload/import effects',async()=>{
 const x=await fixture(),readers=createReportDeliveryReaders(x.options),before=x.d.uploads.length;
 const snapshot=await readers.readSnapshot({dealId:x.b.dealId});
 assert.equal(snapshot.report.manifestSha256,x.pair.manifestSha256);assert.equal(snapshot.recipient.address,'owner@example.invalid');
 assert.equal(snapshot.binding.periodEnd,'2026-08-27');assert.equal(await readers.authorize({dealId:x.b.dealId,actor:x.actor,action:'view'}),true);
 const link=await readers.readPrivateView({dealId:x.b.dealId,summary:snapshot.report.summary,manifestSha256:snapshot.report.manifestSha256});
 assert.equal(link.access,'authenticated_private');assert.match(link.url,/\?version=1$/);assert.equal(x.d.uploads.length,before);
});
test('scheduled delivery requires an independent matching origin at every handoff and a valid activation window',async()=>{
 const x=await fixture();
 const proof=[...x.d.rows.values()].find(r=>r.state.kind==='report_delivery_attestation_v1').state;
 const row=await x.f.runtime.store.unique(x.f.runtime.config.tables.DEPLOYMENT_TABLE,'DEPLOYMENT_ID',x.b.deploymentId);
 const started=Date.parse(row.ACTUAL_START_AT);
 assert.ok(Number.isSafeInteger(started));
 proof.selectedAt=started-1;
 proof.verifiedAt=proof.recipient.verifiedAt=Math.floor(proof.selectedAt/1000)*1000;
 x.records.deal.Test_Report_Recipient_Verified_At=new Date(proof.verifiedAt).toISOString();
 proof.expiresAt=proof.recipient.expiresAt=Math.max(started+8*86400000,x.f.now()+3600000);
 Object.assign(proof.identity,{latestStartAt:started,reportWindowMs:3600000,recipientExpiresAt:proof.expiresAt,
  originalConsentDigest:proof.recipient.consentEvidenceDigest,approvalReceiptRef:sha('approval'),claimRef:sha('claim')});
 function signSelection(){
  proof.recipient.verificationDigest=sha({identity:proof.identity,address:proof.recipient.address,
   native:proof.nativeRelationshipEvidenceSha256,configuration:proof.configurationSourceDigest,
   suppression:proof.recipient.preflightEvidenceDigest,actor:x.actor,systemActor:x.worker,
   selectedAt:proof.selectedAt,authorityDigest:proof.authorityDigest});
 }
 signSelection();
 const {dealId,deploymentId}=x.b,access={dealId,actor:x.actor,action:'view'};
 const unbound=createReportDeliveryReaders(x.options);
 await assert.rejects(unbound.readSnapshot({dealId}));
 assert.equal(await unbound.authorize(access),false);
 const origin={dealId,deploymentId,clientId:x.b.clientId,intakeSubmissionId:x.b.intakeSubmissionId,
  configurationVersionId:x.b.configurationVersionId,configurationVersion:x.b.configurationVersion,
  operatorIdHash:x.actor.identity,configurationSourceDigest:proof.configurationSourceDigest,
  deploymentRowId:row.ROWID,approvalEventKey:row.APPROVAL_EVENT_KEY,activationEventKey:row.ACTIVATION_EVENT_KEY,
  approvedAt:Date.parse(row.GO_LIVE_APPROVED_AT),actualStartAt:started,approvalReceiptRef:sha('approval'),claimRef:sha('claim')};
 let current=origin;
 const readers=createReportDeliveryReaders({...x.options,async readScheduledOrigin(target){
  assert.deepEqual(target,{dealId,deploymentId});
  return structuredClone(current);
 }});
 const read=()=>readers.readSnapshot({dealId});
 const snapshot=await read(),view={dealId,summary:snapshot.report.summary,manifestSha256:snapshot.report.manifestSha256};
 assert.equal(snapshot.recipient.address,proof.recipient.address);
 assert.equal(await readers.authorize(access),true);
 assert.equal((await readers.readPrivateView(view)).access,'authenticated_private');
 await assert.rejects(unbound.readPrivateView(view));
 await assert.rejects(unbound.readProjection({dealId}));
 for(const key of ['approvalReceiptRef','claimRef']){
  const original=proof.identity[key];
  proof.identity[key]=sha('earlier '+key);
  signSelection();
  assert.equal(await readers.authorize(access),false);
  await assert.rejects(read());
  await assert.rejects(readers.readProjection({dealId}));
  await assert.rejects(readers.readPrivateView(view));
  proof.identity[key]=original;
  signSelection();
 }
 for(const key of Object.keys(origin)){
  current={...origin,[key]:typeof origin[key]==='number'?origin[key]+1:sha('foreign '+key)};
  assert.equal(await readers.authorize(access),false,key);
 }
 current=null;
 await assert.rejects(read());
 current=origin;
 const late=createReportDeliveryReaders({...x.options,async readScheduledOrigin(){return current;},
  crm:{...x.options.crm,async getReportRequestEvidence(...args){
   current={...origin,claimRef:sha('late drift')};
   return x.options.crm.getReportRequestEvidence(...args);
  }}});
 await assert.rejects(late.readSnapshot({dealId}));
 assert.notEqual(current,origin);
 const changedDuringOrigin=createReportDeliveryReaders({...x.options,async readScheduledOrigin(){
  proof.identity.claimRef=sha('superseded during lookup');
  signSelection();
  return origin;
 }});
 assert.equal(await changedDuringOrigin.authorize(access),false);
 assert.notEqual(proof.identity.claimRef,origin.claimRef);
 proof.identity.claimRef=origin.claimRef;
 signSelection();
 current=origin;
 assert.equal((await read()).recipient.address,proof.recipient.address);
 for(const key of ['claimRef','approvalReceiptRef','latestStartAt']){
  const saved=proof.identity[key];
  proof.identity[key]=key==='latestStartAt'?started+1000:sha('different');
  await assert.rejects(read());
  proof.identity[key]=saved;
 }
 proof.identity.latestStartAt--;
 signSelection();
 await assert.rejects(read());
 proof.identity.latestStartAt=started+1000;
 proof.selectedAt=started+1;
 proof.verifiedAt=proof.recipient.verifiedAt=Math.floor(proof.selectedAt/1000)*1000;
 x.records.deal.Test_Report_Recipient_Verified_At=new Date(proof.verifiedAt).toISOString();
 signSelection();
 await assert.rejects(read());
});
test('stale complete-partition proof, corrected source and native lineage mismatch hold before projection',async()=>{
 for(const change of [x=>{x.options.readCompleteScope=async(...args)=>({...await x.f.readCompleteScope(...args),complete:false});},
  x=>{x.proof.configurationSourceDigest=sha('wrong');for(const r of x.d.rows.values())if(r.state.kind==='report_delivery_attestation_v1')r.state.configurationSourceDigest=x.proof.configurationSourceDigest;},
  x=>{x.options.readNativeConversion=async()=>({dealId:'foreign'});}]){
  const x=await fixture();change(x);await assert.rejects(createReportDeliveryReaders(x.options).readProjection({dealId:x.b.dealId}));
 }
});
test('actual SDK ledger factory composes protected readers and private view with delivery switches off',async()=>{
 const x=await fixture(),sdk=require('./helpers/report-run-sdk-fixture').fixture();let credentials=0,network=0;
 const app=sdk.app;app.connections=()=>{credentials++;assert.fail('No credential read allowed');};try{
 const runs=require('../lib/report-successor-store').createReportSuccessorStore({app,environment:'development'});
 for(const r of x.d.rows.values())await runs.insert(r.key,r.state);
 const now=x.f.now(),binding={environment:'development',sourceRevision:x.f.runtime.config.sourceRevision,projectId:app.config.projectId,
  readers:{crm:{crmOrganizationId:'606',crmOrganizationSha256:sha('606')}},
  verifiedAt:now-1000,expiresAt:now+3600000,...Object.fromEntries(['schemaDigest','nativeLineageDigest','recipientContractDigest','authorizationContractDigest','storageContractDigest'].map(k=>[k,sha(k)])),
  systemActor:x.worker,crmEmail:{environment:'development',provider:'crm_native',apiOrigin:'https://sandbox.zohoapis.com',crmOrganizationSha256:sha('606'),fromName:'Sylvara',maxReconciliationPages:3,senderQualificationDigest:sha('sender'),
   fromAddress:'sender@example.invalid',
   contractQualificationDigest:sha('crm email'),verifiedAt:now-1000,expiresAt:now+3600000,timeoutMs:1000,connectionReference:'synthetic_crm_email'}};
 const handler=createReportDeliveryFactory({binding,now:x.f.now,fetchImpl:async()=>{network++;assert.fail('No provider dispatch');},
  createReaders(app,config,store,{reportRunStore}){return {...createReportDeliveryReaders({...x.options,reportRunStore}),readSummary:async()=>Buffer.from('%PDF-1.7\n synthetic source proof\n%%EOF\n')};}})(app,x.f.runtime.config,x.f.runtime.store);
 const result=await handler.handle({profile:'report_delivery_v1',action:'view',dealId:x.b.dealId},{actor:x.actor});
 assert.equal(result.manifestSha256,x.pair.manifestSha256);assert.match(result.url,/version=1$/);
 assert.equal((await handler.afterPair(x.f.identity,x.pair)).status,'held');assert.equal(credentials,0);assert.equal(network,0);
 // Enable only projection in this synthetic local factory. Mail stays disabled.
 x.records.deal.Modified_Time='2026-08-27T12:00:00+00:00';
 delete x.records.deal.Test_Report_Revision;delete x.records.deal.Test_Report_Recipient_Email;
 delete x.records.deal.Test_Report_Recipient_Verified_At;
 binding.crmProjection={environment:'development',apiOrigin:'https://sandbox.zohoapis.com',crmOrganizationSha256:sha('606'),
  principalQualificationDigest:sha('principal'),schemaDigest:sha('fields'),verifiedAt:now-1000,expiresAt:now+3600000,
  timeoutMs:5000,connectionReference:'synthetic_projection'};
 for(const role of ['crmProjection','crmEmail']){
  for(const pin of [undefined,sha('607')]){
   const wrong=structuredClone(binding);wrong[role].crmOrganizationSha256=pin;
   assert.throws(()=>createReportDeliveryFactory({binding:wrong,projectionEnabled:true,now:x.f.now}),
    {code:'REPORT_DELIVERY_BINDING_REQUIRED'});
  }
 }
 assert.equal(credentials,0);assert.equal(network,0);
 app.connections=()=>({getConnectionCredentials:async name=>{credentials++;assert.equal(name,'synthetic_projection');
  return {headers:{Authorization:`Zoho-oauthtoken ${'x'.repeat(30)}`}};}});
 const projecting=createReportDeliveryFactory({binding,projectionEnabled:true,now:x.f.now,
  fetchImpl:async(url,request)=>{network++;assert.equal(request.method,'PUT');
   const patch=JSON.parse(request.body).data[0];for(const [k,v] of Object.entries(patch))if(k!=='skip_feature_execution')x.records.deal[k]=v;
   return new Response(JSON.stringify({data:[{status:'success',code:'SUCCESS',details:{id:x.b.dealId}}]}),{headers:{'content-type':'application/json'}});},
  createReaders(app,config,store,{reportRunStore}){return {...createReportDeliveryReaders({...x.options,reportRunStore}),
   readRecords:x.options.crm.getReportRecords,readSummary:async()=>Buffer.from('%PDF-1.7\n synthetic source proof\n%%EOF\n')};}})(app,x.f.runtime.config,x.f.runtime.store);
 assert.equal((await projecting.afterPair(x.f.identity,x.pair)).status,'held');
 assert.equal(network,1);assert.equal(credentials,1);assert.equal(x.records.deal.Test_Report_Revision,x.pair.manifestSha256);
 assert.equal(x.records.deal.Test_Report_Delivery_Status,'Held');
 assert.equal((await projecting.afterPair(x.f.identity,x.pair)).status,'held');assert.equal(network,1);

 }finally{sdk.restore();}

});

test('default managed SDK reader composition constructs without credentials, provider dispatch or datastore access',()=>{
 const {TARGET_TABLE_NAMES}=require('../lib/config');let effects=0;
 const blocked=()=>{effects++;assert.fail('Construction accessed external boundary');};
 const app={config:{projectId:'123456789'},zcql:blocked,datastore:blocked,connections:blocked};
 const runtimeConfig={environment:'development',sourceRevision:'a'.repeat(40)};
 const binding={authorityDigest:sha('authority'),analytics:{environment:'development',catalystEnvironment:'Development',
  sourceRevision:runtimeConfig.sourceRevision,expectedProjectId:app.config.projectId,tables:{outbox:'AnalyticsSyncOutbox',checkpoint:'AnalyticsSyncCheckpoints'},
  provider:{apiBaseUrl:'https://analyticsapi.zoho.com',readConnection:'synthetic_analytics_read',
   targets:Object.fromEntries(Object.entries(TARGET_TABLE_NAMES).map(([kind,table],i)=>[kind,{table,viewId:String(1000+i)}]))}},
  crm:{environment:'development',crmApiBaseUrl:'https://sandbox.zohoapis.com/crm/v8',crmOrganizationId:'123456789',readConnection:'synthetic_crm_read',
   crmOrganizationSha256:sha('123456789'),form1DestinationSha256:sha('form'),platformTimeoutMs:1000}};
 const readers=createManagedReportDeliveryReaders({app,runtimeConfig,runtimeStore:{},reportRunStore:{get:blocked},binding,readDestinationBinding:blocked,fetchImpl:blocked});
 for(const change of [{environment:'production'},{crmApiBaseUrl:'https://www.zohoapis.com/crm/v8'},
  {crmOrganizationSha256:sha('other')},{crmOrganizationId:123456789}]){
  assert.throws(()=>createManagedReportDeliveryReaders({app,runtimeConfig,runtimeStore:{},reportRunStore:{get:blocked},
   binding:{...binding,crm:{...binding.crm,...change}},readDestinationBinding:blocked,fetchImpl:blocked}),
  {code:'REPORT_DELIVERY_SELECTION_HELD'});
 }
 assert.equal(typeof readers.readSnapshot,'function');assert.equal(typeof readers.readRecords,'function');assert.equal(effects,0);
});

test('CRM report selection stops before reading a record outside the pinned sandbox',async()=>{
 for(const org of [{type:'production',zgid:'606'},{type:'sandbox',zgid:'607'},{zgid:'606'}]){
  const x=await fixture(),transport=await createCrmReportDeliveryTransport(x,{org});
  await assert.rejects(transport.crm.getReportRecords(x.b.dealId),{code:'CRM_ORGANIZATION_MISMATCH'});
  assert.deepEqual(transport.calls,[{path:'/crm/v8/org',query:'',method:'GET'}]);
  assert.equal(transport.uploads,0);assert.equal(transport.sends,0);
 }
});

// Join production readers and orchestration; only provider transport and sending
// are synthetic. Every WorkDrive read parses the actual JSON:API/binary envelope.
async function deliveryIntegration({loseSendAt=0,loseProjectionAt=0,transportFactory=null}={}){
 const x=await fixture();let storageReads=0,sends=0,puts=0,acceptance=null;
 const nativeReader=x.options.readNativeConversion;
 x.options.readNativeConversion=async(...args)=>({...await nativeReader(...args),observedAt:x.f.now()});
 const transport=transportFactory===null?null:await transportFactory(x);
 if(transport)x.options.crm=transport.crm;
 const readers=createReportDeliveryReaders(x.options);
 const workdrive=require('../lib/workdrive-client').createWorkDriveClient({
  apiOrigin:'https://www.zohoapis.com',downloadOrigin:'https://download.zoho.com',timeoutMs:1000,now:x.f.now,
  authorizationProvider:async()=> 'Zoho-oauthtoken synthetic-only',
  async fetchImpl(url,request){
   assert.equal(request.method,'GET');storageReads++;x.f.runtime.clock.value++;
   const u=new URL(url),id=u.pathname.split('/').filter(Boolean).at(-1);
   if(u.origin==='https://download.zoho.com'){
    assert.equal(u.searchParams.get('version'),'1');
    return new Response(x.d.resources.get(id).bytes,{headers:{'content-type':'application/pdf'}});
   }
   let data;
   if(id==='versions'){
    const resourceId=u.pathname.split('/').at(-2),r=x.d.resources.get(resourceId);
    data=r.versions.map(v=>({id:v.versionId,type:'versions',attributes:{resource_id:resourceId,
     version_id:v.versionId,version_number:Number(v.versionNumber),file_size:r.bytes.length,size_in_bytes:'formatted bytes'}}));
   }else{
    const m=id===x.d.parent.id?x.d.parent:x.d.resources.get(id).metadata;
    data={id:m.id,type:'files',attributes:{name:m.name,parent_id:m.parentId,org_id:m.organizationId,
     library_id:m.teamFolderId,is_folder:m.isFolder,status:1,storage_info:{size_in_bytes:m.sizeBytes}}};
   }
   return new Response(JSON.stringify({data}),{headers:{'content-type':'application/vnd.api+json'}});
  }});
 const readSummary=require('../lib/report-delivery-storage').createReportDeliveryStorageReader({
  reportRunStore:x.d.runs,workdrive,readDestinationBinding:x.d.readDestinationBinding,now:x.f.now});
 const control=require('../lib/report-delivery-control').createReportDeliveryControl({store:x.d.runs,
  readSnapshot:readers.readSnapshot,authorize:readers.authorize,readSummary,now:x.f.now,autoDeliveryEnabled:true,
  sender:transport?.sender||{async sendSummary({operationKey,snapshot,bytes}){
   sends++;assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),x.pair.manifest.artifacts.summary.documentSha256);
   acceptance={accepted:true,operationKey,documentSha256:snapshot.report.summary.documentSha256,
    recipientVerificationDigest:snapshot.recipient.verificationDigest,messageReferenceDigest:sha('synthetic acceptance'),acceptedAt:x.f.now()};
   if(sends===loseSendAt)throw Error('synthetic lost send response');return acceptance;
  },async lookupAcceptance(){return acceptance;}}});
 x.records.deal.Modified_Time='2026-08-27T12:00:00+00:00';
 const project=require('../lib/report-crm-projection').createReportCrmProjectionWriter({store:x.d.runs,
  readRecords:x.options.crm.getReportRecords,authorize:readers.authorize,now:x.f.now,
  async readProjection(request){const selected=await readers.readProjection(request);await readSummary({snapshot:selected.snapshot});return selected;},
  authorizationProvider:async()=> 'Zoho-oauthtoken '+ 's'.repeat(30),
  binding:{environment:'development',apiOrigin:'https://sandbox.zohoapis.com',crmOrganizationSha256:sha('606'),principalQualificationDigest:sha('principal'),
   schemaDigest:sha('schema'),verifiedAt:x.f.now()-1000,expiresAt:x.f.now()+3600000,timeoutMs:5000},
  async fetchImpl(url,request){puts++;assert.equal(request.method,'PUT');assert.ok(url.endsWith('/Deals/'+x.b.dealId));
   const body=JSON.parse(request.body);assert.deepEqual(body.trigger,[]);
   assert.equal(request.headers['If-Unmodified-Since'],x.records.deal.Modified_Time);
   for(const [key,value]of Object.entries(body.data[0]))if(key!=='skip_feature_execution')x.records.deal[key]=value;
   if(puts===loseProjectionAt)throw Error('synthetic lost conditional PUT response');
   return new Response(JSON.stringify({data:[{status:'success',code:'SUCCESS',details:{id:x.b.dealId}}]}),{headers:{'content-type':'application/json'}});
  }});
 const handlers=require('../lib/report-delivery-handlers').createReportDeliveryHandlers({control,
  readSnapshot:readers.readSnapshot,readPrivateView:readers.readPrivateView,projectReport:project,systemActor:x.worker,now:x.f.now,
  readDealForScope:async()=>({...x.f.identity,dealId:x.b.dealId,testStatus:'Completed'})});
 return {...x,handlers,readers,readSummary,transport,get sends(){return sends;},get puts(){return puts;},get storageReads(){return storageReads;}};
}

test('integrated pair receipts, advancing WorkDrive reads and CRM projection deliver once across resume',async()=>{
 for(const unknownSend of [false,true]){
  const x=await deliveryIntegration({loseSendAt:unknownSend?1:0}),first=await x.handlers.afterPair(x.f.identity,x.pair);
  assert.equal(first.status,unknownSend?'delivery_reconciliation_required':'provider_accepted');
  assert.equal(x.records.deal.Test_Report_Delivery_Status,unknownSend?'Unknown':'Provider Accepted');
  assert.equal(first.crmProjectionStatus,'verified');
  assert.equal(x.sends,1);assert.ok(x.storageReads>=12);
  x.f.runtime.clock.value+=1000;
  const resumed=await x.handlers.afterPair(x.f.identity,x.pair);
  assert.equal(resumed.status,'provider_accepted');assert.equal(resumed.crmProjectionStatus,'verified');
  assert.equal(x.records.deal.Test_Report_Delivery_Status,'Provider Accepted');assert.equal(x.sends,1);assert.equal(x.puts,unknownSend?3:2);
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'provider_accepted');assert.equal(x.puts,unknownSend?3:2);
  assert.equal(x.d.uploads.length,2);
 }
});

test('integrated unknown conditional projection recovers by exact readback before initial delivery',async()=>{
 const x=await deliveryIntegration({loseProjectionAt:1});
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'held');assert.equal(x.sends,0);assert.equal(x.puts,1);
 x.f.runtime.clock.value+=1000;
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'provider_accepted');
 assert.equal(x.sends,1);assert.equal(x.puts,2);assert.equal(x.records.deal.Test_Report_Delivery_Status,'Provider Accepted');
});

test('an old initial receipt cannot settle an uncertain resend, even after a lost status write response',async()=>{
 for(const lost of [false,true]){
  const x=await deliveryIntegration({loseSendAt:2,loseProjectionAt:lost?3:0});
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'provider_accepted');
  const command={profile:'report_delivery_v1',dealId:x.b.dealId},context={actor:x.actor};
  const {confirmationId}=await x.handlers.handle({...command,action:'prepare_resend'},context);
  const confirm={...command,action:'confirm_resend',confirmationId,confirmed:true};
  const pending=await x.handlers.handle(confirm,context);
  assert.equal(pending.status,'delivery_reconciliation_required');
  assert.equal(pending.crmProjectionStatus,lost?'held':'verified');
  assert.equal(x.records.deal.Test_Report_Delivery_Status,'Unknown');
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'held');
  assert.equal(x.records.deal.Test_Report_Delivery_Status,'Unknown');
  assert.equal(x.puts,3);
  if(lost){
   // Even after provider recovery, a missing CRM update cannot be replayed.
   x.records.deal.Test_Report_Delivery_Status='Provider Accepted';
   const disputed=await x.handlers.handle(confirm,context);
   assert.equal(disputed.status,'provider_accepted');assert.equal(disputed.crmProjectionStatus,'held');
   assert.equal(x.puts,3);
   x.records.deal.Test_Report_Delivery_Status='Unknown';
  }
  const reconciled=await x.handlers.handle(confirm,context);
  assert.equal(reconciled.status,'provider_accepted');assert.equal(reconciled.crmProjectionStatus,'verified');
  assert.equal(x.records.deal.Test_Report_Delivery_Status,'Provider Accepted');
  assert.equal(x.puts,4);assert.equal(x.sends,2);assert.equal(x.d.uploads.length,2);
 }
});

test('an accepted WorkDrive pair loses eligibility if its CRM call confirmation no longer matches',async()=>{
 const x=await deliveryIntegration();
 const operation=x.f.runtime.store.rows.get(x.f.runtime.config.tables.OPERATION_TABLE)
  .find(row=>row.ACTION==='sync_report_summary');
 const original=operation.OPERATION_PAYLOAD_JSON,summary=JSON.parse(original);
 summary.sourceVersions[0][1]++;
 operation.OPERATION_PAYLOAD_JSON=JSON.stringify(summary);
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'held');
 assert.equal(x.puts,0);assert.equal(x.sends,0);assert.equal(x.d.uploads.length,2);
 operation.OPERATION_PAYLOAD_JSON=original;
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'provider_accepted');
 assert.equal(x.sends,1);assert.equal(x.d.uploads.length,2);
});

test('integrated stored byte, version, privacy and recipient failures hold before any send or CRM PUT',async()=>{
 for(const mutate of [x=>{[...x.d.resources.values()][0].bytes[10]^=1;},
  x=>{[...x.d.resources.values()][0].versions[0].versionId='foreign_version';},
  x=>{x.d.binding.externalSharing=true;},x=>{x.records.contact.Email_Opt_Out=true;}]){
  const x=await deliveryIntegration();mutate(x);
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'held');
  assert.equal(x.sends,0);assert.equal(x.puts,0);assert.equal(x.d.uploads.length,2);
 }
});

test('integrated expired authority and changed source cannot resume an ambiguous send',async()=>{
 for(const mutate of [x=>{x.f.runtime.clock.value=x.proof.expiresAt;},
  x=>{x.f.imported.get('call').clear();},
  x=>{x.records.deal.Contact_Name.id='foreign';}]){
  const x=await deliveryIntegration({loseSendAt:1});
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'delivery_reconciliation_required');
  mutate(x);
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'held');assert.equal(x.sends,1);
  assert.equal(x.records.deal.Test_Report_Delivery_Status,'Unknown');assert.equal(x.d.uploads.length,2);
 }
});

const {createCrmReportDeliveryTransport}=require('./helpers/crm-report-delivery-transport-fixture');
const transportFixture=options=>deliveryIntegration({transportFactory:x=>createCrmReportDeliveryTransport(x,options)});

test('actual field-selected CRM readers and managed mail recover a lost send through paginated exact email detail once',async()=>{
 const x=await transportFixture({outcome:'unknown_send'}),t=x.transport;
 const records=await t.crm.getReportRecords(x.b.dealId),request=await t.crm.getReportRequestEvidence(x.b.originalLeadId);
 assert.equal(records.contact.Email,x.proof.recipient.address);assert.equal(request.Free_Test_Contact_Consent,true);
 assert.doesNotMatch(JSON.stringify({records,request}),/unrequested_private|synthetic must be discarded|\$layout/);
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'delivery_reconciliation_required');
 assert.equal(t.uploads,1);assert.equal(t.sends,1);assert.equal(x.records.deal.Test_Report_Delivery_Status,'Unknown');
 x.f.runtime.clock.value+=1000;
 assert.deepEqual(await x.handlers.afterPair(x.f.identity,x.pair),{status:'provider_accepted',crmProjectionStatus:'verified'});
 assert.equal(t.details,1);assert.equal(t.uploads,1);assert.equal(t.sends,1);assert.equal(x.puts,3);
 assert.equal(crypto.createHash('sha256').update(t.file).digest('hex'),x.pair.manifest.artifacts.summary.documentSha256);
 assert.ok(t.calls.some(c=>c.query==='type=sent_from_crm&index=synthetic_next'));
 assert.ok(t.connections.includes('synthetic_report_read')&&t.connections.includes('synthetic_report_mail'));
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'provider_accepted');
 assert.equal(t.uploads,1);assert.equal(t.sends,1);assert.equal(t.details,1);
});

test('real CRM reader rejects partial consent cohorts and omitted optout before mail upload/send',async()=>{
 for(const change of [t=>{t.state.requestInfo.more_records=true;t.state.requestInfo.next_page_token='synthetic_next';},
  t=>{t.state.requestInfo.more_records=false;t.state.requestInfo.next_page_token='contradictory';},
  t=>{t.state.readFault='missing_optout';}]){
  const x=await transportFixture(),t=x.transport;change(t);
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'held');assert.equal(x.puts,0);
  assert.equal(t.uploads,0);assert.equal(t.sends,0);
  assert.equal([...x.d.rows.values()].filter(r=>r.state.kind==='report_delivery_v1').length,0);
 }
});

test('real mail upload ambiguity and incomplete/mismatched email history cannot repeat a consumed delivery',async()=>{
 for(const [outcome,scan,expected]of [['unknown_upload','exact','delivery_reconciliation_required'],
  ['unknown_send','truncated','delivery_reconciliation_required'],['unknown_send','wrong_attachment','delivery_reconciliation_required'],
  ['unknown_send','duplicate','delivery_reconciliation_required'],
  ['unknown_send','repeated_index','held']]){
  const x=await transportFixture({outcome,scan}),t=x.transport;
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'delivery_reconciliation_required');
  x.f.runtime.clock.value+=1000;
  assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,expected);
  assert.equal(t.uploads,1);assert.equal(t.sends,outcome==='unknown_upload'?0:1);
  assert.equal(x.records.deal.Test_Report_Delivery_Status,'Unknown');assert.equal(x.puts,2);
 }
});

test('managed mail streamed response timeout cancels locally and exact readback resumes without second send',async()=>{
 const x=await transportFixture({outcome:'timeout_send',timeoutMs:250}),t=x.transport;
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'delivery_reconciliation_required');
 assert.equal(t.lateReaderCancelled,true);assert.equal(t.uploads,1);assert.equal(t.sends,1);
 x.f.runtime.clock.value+=1000;
 assert.equal((await x.handlers.afterPair(x.f.identity,x.pair)).status,'provider_accepted');
 assert.equal(t.uploads,1);assert.equal(t.sends,1);assert.equal(t.details,1);
 assert.equal(x.records.deal.Test_Report_Delivery_Status,'Provider Accepted');
});

test('managed mail definitive rejection projects Failed and retains the single-send claim on repeated terminal hooks',async()=>{
 const x=await transportFixture({outcome:'rejected'}),t=x.transport;
 assert.deepEqual(await x.handlers.afterPair(x.f.identity,x.pair),{status:'provider_rejected',crmProjectionStatus:'verified'});
 assert.equal(x.records.deal.Test_Report_Delivery_Status,'Failed');assert.equal(t.uploads,1);assert.equal(t.sends,1);
 assert.deepEqual(await x.handlers.afterPair(x.f.identity,x.pair),{status:'provider_rejected',crmProjectionStatus:'verified'});
 assert.equal(t.uploads,1);assert.equal(t.sends,1);assert.equal(t.details,0);assert.equal(x.puts,2);
});
