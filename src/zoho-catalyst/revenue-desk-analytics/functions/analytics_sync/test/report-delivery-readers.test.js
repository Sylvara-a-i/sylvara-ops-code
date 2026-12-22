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
async function fixture(runs){
 const f=await createReconciledReportFixture(),prepared=await f.readInput(f.identity);
 const source=prepareFreeTestDocument(prepared.input,{now:f.now(),synthetic:true,callDetails:prepared.callDetails});
 const d=createWorkDriveDraftFixture(source,{now:f.now()});
 if(runs)d.runs=runs;
 const pair=await createDurableReportComposition({...f.readerOptions,reportRunStore:d.runs,workdrive:d.workdrive,
  readDestinationBinding:d.readDestinationBinding,now:f.now,synthetic:true,reportBundle:true,
  pdfRenderer:{version:'synthetic-pair-v1',qualificationDigest:'d'.repeat(64),async render({html}){
   return Buffer.from('%PDF-1.7\n synthetic source '+sha(html.toString())+'\n%%EOF\n');
  }}})(f.identity);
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
 const readSummary=async()=>Buffer.from([...x.d.resources.values()].find(file=>
  file.metadata.name.includes(x.pair.manifest.artifacts.summary.generationKey)).bytes);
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
  createReaders(app,config,store,{reportRunStore}){return {...createReportDeliveryReaders({...x.options,reportRunStore}),readSummary};}})(app,x.f.runtime.config,x.f.runtime.store);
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
   readRecords:x.options.crm.getReportRecords,readSummary};}})(app,x.f.runtime.config,x.f.runtime.store);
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
async function deliveryIntegration({loseSendAt=0,loseProjectionAt=0,transportFactory=null,runs}={}){
 const x=await fixture(runs);let storageReads=0,sends=0,puts=0,acceptance=null;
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

test('an older accepted pair with identical PDFs cannot enter projection, initial delivery or resend',async()=>{
 const x=await deliveryIntegration(),bundle=x.d.rows.get(x.pair.generationKey).state;
 const {summary,supporting}=bundle.manifest.artifacts;
 supporting.documentSha256=summary.documentSha256;
 bundle.manifestSha256=x.records.deal.Test_Report_Revision=sha(bundle.manifest);
 const pair={...x.pair,manifest:bundle.manifest,manifestSha256:bundle.manifestSha256};
 const dealId=x.b.dealId;
 await assert.rejects(x.readers.readSnapshot({dealId}),{code:'REPORT_DELIVERY_SELECTION_HELD'});
 await assert.rejects(x.readers.readProjection({dealId}),{code:'REPORT_DELIVERY_SELECTION_HELD'});
 assert.equal((await x.handlers.afterPair(x.f.identity,pair)).status,'held');
 await assert.rejects(x.handlers.handle({profile:'report_delivery_v1',action:'prepare_resend',dealId},{actor:x.actor}));
 assert.deepEqual([x.storageReads,x.puts,x.sends],[0,0,0]);
});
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

const { reviewInitialReportReceipt: reviewReceipt, reviewConfirmedResendReceipt: reviewResend } = require('../../../tools/review-report-receipt');
const { initialDeliveryKey, validateSnapshot } = require('../lib/report-delivery-control');
const receiptHeld = { code: 'REPORT_RECEIPT_HELD' };

async function receiptFixture(transportFactory = source => createCrmReportDeliveryTransport(source, { outcome: 'unknown_send' })) {
  const db = require('./helpers/report-successor-fixture').fixture();
  const x = await deliveryIntegration({ runs: db.store, transportFactory });
  const { now } = x.f;
  const deliver = () => x.handlers.afterPair(x.f.identity, x.pair);
  assert.equal((await deliver()).status, 'delivery_reconciliation_required');
  const receivedAt = now();
  x.f.runtime.clock.value += 1000;
  assert.equal((await deliver()).status, 'provider_accepted');
  const raw = await x.readers.readSnapshot({ dealId: x.b.dealId });
  const snapshot = validateSnapshot(raw, now());
  const operationKey = initialDeliveryKey(snapshot);
  const accepted = (await db.store.get(operationKey)).state;
  assert.ok(accepted.provider.acceptedAt > receivedAt);

  const key = () => crypto.generateKeyPairSync('ed25519');
  const access = key(), inbox = key(), stages = [];
  const selection = { environment: 'development', dealId: x.b.dealId, operationKey,
    snapshotDigest: sha(snapshot), senderDigest: sha('reports@example.invalid'),
    messageReferenceDigest: accepted.provider.messageReferenceDigest,
    receiptKeyDigest: crypto.createHash('sha256').update(inbox.publicKey.export({ format: 'der', type: 'spki' })).digest('hex'),
    verifiedAt: now(), expiresAt: now() + 120000 };
  const observation = { status: 'received', operationKey, senderDigest: selection.senderDigest,
    recipientAddressDigest: sha(snapshot.recipient.address), documentSha256: snapshot.report.summary.documentSha256,
    recipientCount: 1, attachmentCount: 1, receiptDigest: sha('independent receipt'), receivedAt };
  function signed(purpose, signer, read) {
    return async ({ stage, challenge }, signal) => {
      stages.push(stage);
      signal.throwIfAborted();
      const facts = { stage, challenge, approval: read(stage), observedAt: now() };
      const signature = crypto.sign(null, Buffer.from(purpose + '\0' + canonicalJson(facts)), signer.privateKey);
      return { facts, signature: signature.toString('hex') };
    };
  }
  const authorize = read => signed('report-receipt-access-v1', access, read);
  const observe = list => signed('report-inbox-observation-v1', inbox, () => list);
  const options = { store: db.make(), readAccess: authorize(() => selection), readReceipt: observe([observation]),
    accessKey: access.publicKey, receiptKey: inbox.publicKey, selection, now,
    readSummary: x.readSummary, readSnapshot: x.readers.readSnapshot };
  const grant = read => signed('report-resend-receipt-access-v1', access, read);
  const witness = read => signed('report-resend-inbox-observation-v1', inbox, read);
  return { x, db, raw, stages, selection, observation, authorize, observe, options, grant, witness };
}

// The single-send fixture reuses one synthetic CRM message ID. Supply separate
// IDs in the paginated transport and keep the actual sender and recovery logic.
async function resendTransport(x) {
  const transport = await createCrmReportDeliveryTransport(x, { outcome: 'unknown_send' });
  transport.sender = require('../lib/report-mail-sender').createReportCrmSender({
    store: x.d.runs, now: x.f.now, authorizationProvider: async () => transport.tokens.synthetic_report_mail,
    binding: { environment: 'development', provider: 'crm_native', apiOrigin: 'https://sandbox.zohoapis.com',
      crmOrganizationSha256: sha('606'), fromAddress: 'reports@example.invalid', fromName: 'Sylvara',
      contractQualificationDigest: sha('contract'), senderQualificationDigest: sha('sender'),
      verifiedAt: x.f.now() - 1, expiresAt: x.f.now() + 3600000, timeoutMs: 1000, maxReconciliationPages: 3 },
    async fetchImpl(url, request) {
      const message = 'synthetic_message_' + transport.sends;
      const response = await transport.fetchImpl(url.replace('/Emails/' + message, '/Emails/synthetic_message'), request);
      if (!url.includes('/Emails?')) return response;
      const body = await response.json();
      for (const email of body.Emails) email.message_id = message;
      return Response.json(body);
    },
  });
  return transport;
}

async function confirmedFixture(corrected = true) {
  const f = await receiptFixture(resendTransport);
  const { x, db, grant, witness } = f, { now } = x.f;
  let pair = x.pair;
  if (corrected) {
    x.f.runtime.clock.value += 900001;
    pair = await createDurableReportComposition({ ...x.f.readerOptions, reportRunStore: x.d.runs, workdrive: x.d.workdrive,
      readDestinationBinding: x.d.readDestinationBinding, now, synthetic: true, reportBundle: true,
      pdfRenderer: { version: 'synthetic-pair-v2', qualificationDigest: sha('correction'),
        async render({ html }) { return Buffer.from('%PDF-1.7\n correction ' + sha(html.toString()) + '\n%%EOF\n'); } } })(x.f.identity);
    assert.equal((await x.handlers.afterPair(x.f.identity, pair)).status, 'held');
    assert.equal(x.transport.sends, 1);
  }
  async function confirm() {
    const command = { profile: 'report_delivery_v1', dealId: x.b.dealId }, actor = { actor: x.actor };
    const prepared = await x.handlers.handle({ ...command, action: 'prepare_resend' }, actor);
    assert.equal(prepared.manifestSha256, pair.manifestSha256);
    const operationKey = prepared.confirmationId;
    const send = () => x.handlers.handle({ ...command, action: 'confirm_resend', confirmationId: operationKey, confirmed: true }, actor);
    assert.equal((await send()).status, 'delivery_reconciliation_required');
    const receivedAt = now();
    x.f.runtime.clock.value += 1000;
    assert.equal((await send()).status, 'provider_accepted');
    const { state, version } = await db.store.get(operationKey);
    assert.equal(version, 3);
    const raw = await x.readers.readSnapshot({ dealId: x.b.dealId });
    const selection = { ...f.selection, operationKey, messageReferenceDigest: state.provider.messageReferenceDigest,
      snapshotDigest: sha(validateSnapshot(raw, now())), verifiedAt: now(), expiresAt: now() + 120000 };
    const observation = { ...f.observation, operationKey, receivedAt,
      documentSha256: crypto.createHash('sha256').update(x.transport.file).digest('hex'),
      inboxMessageDigest: sha('inbox ' + x.transport.sends), messageReferenceDigest: selection.messageReferenceDigest };
    delete observation.receiptDigest;
    observation.receiptDigest = sha(observation);
    const options = { ...f.options, selection, readAccess: grant(() => selection), readReceipt: witness(() => [observation]) };
    return { raw, selection, observation, options };
  }
  return { ...f, confirm };
}

test('confirmed resend requires two matching inbox observations of the corrected summary without promoting delivery', async t => {
  const f = await confirmedFixture(), { x, db, stages } = f;
  const { options, observation } = await f.confirm();
  assert.notEqual(observation.documentSha256, f.observation.documentSha256);
  const effects = () => [db.writes.length, x.puts, x.transport.sends, x.transport.uploads, x.d.uploads.length];
  const original = effects(), reads = x.storageReads, queries = db.queries.length;
  let direct = 0;
  const store = { async get(...args) {
    const before = db.queries.length;
    const result = await options.store.get(...args);
    direct += db.queries.length - before;
    return result;
  } };
  const expected = { inboxReceipt: 'verified', receivedAt: observation.receivedAt, readReceipt: 'unknown', followUp: 'unknown',
    crmTransitionAuthorized: false, subscriptionAuthorized: false };
  assert.deepEqual(await reviewResend({ ...options, store }), expected);
  assert.deepEqual(stages, ['open', 'inbox', 'inbox-recheck', 'close']);
  assert.equal(direct, 16);
  assert.equal(db.queries.length - queries, 44); // 16 direct, 20 for two current snapshots, eight for one PDF
  assert.equal(x.storageReads - reads, 7);
  t.diagnostic(direct + ' receipt queries and ' + (db.queries.length - queries) + ' queries across all readers');
  assert.deepEqual(await reviewResend({ ...options, readReceipt: f.witness(() => []) }),
    { ...expected, receivedAt: null, inboxReceipt: 'unknown' });
  assert.equal(x.storageReads - reads, 7);
  assert.deepEqual(effects(), original);
  assert.equal(x.transport.sends, 2);
  assert.equal(x.records.deal.Test_Report_Delivery_Status, 'Provider Accepted');
  assert.equal((await db.store.get(options.selection.operationKey)).state.inboxReceipt, 'unknown');
});

test('confirmed resend rejects an initial or earlier receipt even for the same address and PDF', async () => {
  const f = await confirmedFixture(false), previous = await f.confirm(), current = await f.confirm();
  const { options, selection, raw, observation } = current;
  assert.equal(observation.documentSha256, f.observation.documentSha256);
  assert.equal(observation.documentSha256, previous.observation.documentSha256);
  assert.equal((await reviewResend(options)).inboxReceipt, 'verified');
  const inputs = { ...options, readSnapshot: async () => raw };
  const reads = f.x.storageReads;
  await assert.rejects(reviewReceipt({ ...inputs, readAccess: f.authorize(() => selection) }), receiptHeld);
  await assert.rejects(reviewResend({ ...inputs, readAccess: f.authorize(() => selection) }), receiptHeld);
  await assert.rejects(reviewResend({ ...inputs, readReceipt: f.observe([observation]) }), receiptHeld);
  for (const prior of [f.observation, previous.observation]) {
    for (const candidate of [prior, { ...prior, operationKey: selection.operationKey },
      { ...observation, receiptDigest: prior.receiptDigest }]) {
      await assert.rejects(reviewResend({ ...inputs, readReceipt: f.witness(() => [candidate]) }), receiptHeld);
    }
  }
  await assert.rejects(reviewResend({ ...inputs, readReceipt: f.witness(() => [observation, observation]) }), receiptHeld);
  assert.equal(f.x.storageReads, reads);
  assert.equal(f.x.transport.sends, 3);
});

test('confirmed resend holds on a missing confirmation, conflicting original send or changed history', async () => {
  const f = await confirmedFixture(), { options, raw, selection } = await f.confirm();
  const { db, x } = f, writes = db.writes.length;
  const inputs = { ...options, readSnapshot: async () => raw, readSummary: async () => Buffer.from(x.transport.file) };
  const selected = await db.store.get(selection.operationKey);
  for (const [position, change] of [
    [1, row => { row.version = 2; }],
    [1, row => { row.state.phase = 'dispatch_started'; }],
    [1, row => { row.origin.state.claimToken = row.state.claimToken; }],
    [1, row => { row.origin.state.snapshot.report.manifestSha256 = sha('older'); }],
    [1, row => { row.previous.state.claimToken = sha('different dispatch'); }],
    [1, row => { row.previous.rowId = row.origin.rowId; }],
    [1, row => { for (const item of [row, row.origin, row.previous]) item.state.confirmBy = row.state.createdAt; }],
    [2, row => { row.state.operationKey = f.selection.operationKey; }],
    [3, row => { row.state.claimToken = sha('other upload'); }],
    [4, row => { row.origin.rowId = selected.rowId; }],
    [4, row => { row.state.provider.messageReferenceDigest = selection.messageReferenceDigest; }],
    [4, row => { row.state.provider.acceptedAt = row.state.createdAt - 1; }],
    [4, row => { row.state.provider.acceptedAt = selected.state.createdAt + 1; }],
    [4, row => { row.state.phase = 'dispatch_started'; }],
    [4, row => { row.origin.state.claimToken = sha('other initial'); }],
    [4, row => { for (const item of [row, row.origin]) item.state.snapshot.binding.dealId = 'another'; }],
    [5, row => { row.previous.rowId = '99991'; }],
    [6, row => { row.rowId = '99992'; }],
    [7, row => { row.state.fileId = 'other_file'; }],
    [8, row => { row.origin.rowId = '99993'; }],
  ]) {
    let reads = 0;
    const store = { async get(...args) {
      const row = structuredClone(await options.store.get(...args));
      if (++reads === position || reads === position + 4) change(row);
      return row;
    } };
    await assert.rejects(reviewResend({ ...inputs, store }), receiptHeld, 'ledger read ' + position);
    assert.ok(reads >= position);
  }
  assert.equal(db.writes.length, writes);
  assert.equal(x.transport.sends, 2);
});

test('confirmed resend rechecks the current edition, access and inbox observation through return', async () => {
  const f = await confirmedFixture(), { options, raw, selection, observation } = await f.confirm();
  const inputs = { ...options, readSnapshot: async () => raw };
  const inbox = f.witness(stage => stage === 'inbox' ? [observation] : []);
  await assert.rejects(reviewResend({ ...inputs, readReceipt: inbox }), receiptHeld);
  const changed = f.grant(stage => stage === 'open' ? selection : f.selection);
  await assert.rejects(reviewResend({ ...inputs, readAccess: changed }), receiptHeld);
  const prior = [...f.x.d.resources.values()][0].bytes;
  await assert.rejects(reviewResend({ ...inputs, readSummary: async () => prior }), receiptHeld);
  let count = 0;
  await assert.rejects(reviewResend({ ...inputs, readSnapshot: async () => ++count === 1 ? raw : f.raw }), receiptHeld);
  assert.equal(count, 2);
  const expired = f.witness(stage => {
    if (stage === 'inbox-recheck') f.x.f.runtime.clock.value = selection.expiresAt;
    return [observation];
  });
  await assert.rejects(reviewResend({ ...inputs, readReceipt: expired }), receiptHeld);
  assert.equal(f.stages.at(-1), 'inbox-recheck');
});

test('independent arrival can precede a recovered CRM acknowledgment and never promotes delivery state', async () => {
  const { x, db, stages, selection, observation, observe, options } = await receiptFixture();
  const original = [db.writes.length, x.puts, x.transport.sends, x.transport.uploads], reads = x.storageReads;
  const expected = { inboxReceipt: 'unknown', receivedAt: null, readReceipt: 'unknown', followUp: 'unknown',
    crmTransitionAuthorized: false, subscriptionAuthorized: false };
  assert.deepEqual(await reviewReceipt({ ...options, readReceipt: observe([]) }), expected);
  assert.equal(x.storageReads, reads);
  assert.deepEqual(await reviewReceipt(options), { ...expected, inboxReceipt: 'verified', receivedAt: observation.receivedAt });
  assert.ok(x.storageReads > reads);
  assert.deepEqual(stages, ['open', 'inbox', 'close', 'open', 'inbox', 'close']);
  assert.equal((await db.store.get(selection.operationKey)).state.inboxReceipt, 'unknown');
  assert.deepEqual([db.writes.length, x.puts, x.transport.sends, x.transport.uploads], original);
  assert.equal(x.transport.sends, 1);
});

test('a private receipt requires one exact observation of the original report, address and operation', async () => {
  const { x, raw, stages, observation, options, observe } = await receiptFixture();
  const inputs = { ...options, readSnapshot: async () => raw };
  const reads = x.storageReads;
  for (const patch of [
    { senderDigest: sha('other') }, { recipientAddressDigest: sha('other') }, { documentSha256: sha('revision') },
    { operationKey: sha('resend') }, { recipientCount: 2 }, { attachmentCount: 2 }, { extra: 'unrequested' },
    { receiptDigest: options.selection.messageReferenceDigest }, { receivedAt: raw.recipient.verifiedAt - 1 },
    { receivedAt: options.now() + 100000 }, { status: 'accepted' },
  ]) {
    await assert.rejects(reviewReceipt({ ...inputs, readReceipt: observe([{ ...observation, ...patch }]) }),
      receiptHeld, Object.keys(patch).join(','));
  }
  await assert.rejects(reviewReceipt({ ...inputs, readReceipt: observe([observation, observation]) }), receiptHeld);
  const replay = await inputs.readReceipt({ stage: 'inbox', challenge: 'earlier' }, new AbortController().signal);
  await assert.rejects(reviewReceipt({ ...inputs, readReceipt: async () => replay }), receiptHeld);
  assert.equal(x.storageReads, reads);
  assert.ok(!stages.includes('close'));
});

test('receipt access, the current report and all three original storage rows must remain unambiguous', async () => {
  const { db, raw, stages, selection, authorize, options } = await receiptFixture();
  const inputs = { ...options, readSnapshot: async () => raw };
  const other = { ...selection, operationKey: sha('other') };
  for (const patch of [
    { readAccess: authorize(() => other) }, { selection: { ...selection, environment: 'production' } },
    { accessKey: options.receiptKey }, { receiptKey: options.accessKey }, { readReceipt: options.readAccess },
    { selection: { ...selection, expiresAt: options.now() } },
  ]) await assert.rejects(reviewReceipt({ ...inputs, ...patch }), receiptHeld);
  assert.ok(!stages.includes('inbox'));
  const read = db.make().get;
  const legacy = { async get(...args) { return { ...await read(...args), storageRevision: 'legacy' }; } };
  await assert.rejects(reviewReceipt({ ...inputs, store: legacy }), receiptHeld, 'unchained history');
  for (const [position, change] of [
    [1, row => { row.state.phase = 'dispatch_started'; }],
    [1, row => { row.state.provider.messageReferenceDigest = sha('other'); }],
    [2, row => { row.state.claimToken = sha('competing owner'); }],
    [3, row => { row.state.contactId = '190000088'; }],
    [3, row => { row.state.acceptedAt = options.now() + 1; }],
    [4, row => { row.rowId = '9900'; }],
    [5, row => { row.version++; }],
    [6, row => { row.state.fileId = 'replacement'; }],
  ]) {
    let seen = 0;
    const store = { async get(...args) {
      const row = structuredClone(await read(...args));
      if (++seen === position) change(row);
      return row;
    } };
    await assert.rejects(reviewReceipt({ ...inputs, store }), receiptHeld, 'row ' + position);
    assert.equal(seen >= position, true);
  }
  await assert.rejects(reviewReceipt({ ...inputs, readSummary: async () => Buffer.from('changed PDF') }), receiptHeld);
  let pass = 0;
  await assert.rejects(reviewReceipt({ ...inputs, readSnapshot: async () => {
    const snapshot = structuredClone(raw);
    if (++pass === 2) snapshot.report.manifestSha256 = sha('changed');
    return snapshot;
  } }), receiptHeld);
  assert.equal(pass, 2);
  await assert.rejects(reviewReceipt({ ...inputs, readAccess: authorize(stage => stage === 'close' ? other : selection) }), receiptHeld);
  assert.equal(stages.at(-1), 'close');
});

test('withdrawn or expired recipient eligibility stops protected reads and cancels a stalled review', async () => {
  const { x, db, raw, stages, options, authorize, selection } = await receiptFixture();
  let cancelled = false;
  const controller = new AbortController();
  const never = ({ signal }) => new Promise(() => {
    signal.addEventListener('abort', () => { cancelled = true; }, { once: true });
    controller.abort();
  });
  await assert.rejects(reviewReceipt({ ...options, readSnapshot: never, signal: controller.signal }), receiptHeld);
  assert.equal(cancelled, true);
  x.f.runtime.clock.value = raw.recipient.expiresAt - 100;
  const approved = { ...selection, verifiedAt: x.f.now(), expiresAt: x.f.now() + 30000 };
  // Simulate the original verified window ending while its delivery row is being read.
  const read = db.make().get;
  let reads = 0;
  const store = { async get(...args) {
    const row = await read(...args);
    if (++reads === 1) x.f.runtime.clock.value = raw.recipient.expiresAt;
    return row;
  } };
  await assert.rejects(reviewReceipt({ ...options, selection: approved, readAccess: authorize(() => approved),
    readSnapshot: async () => raw, store }), receiptHeld);
  assert.equal(reads, 1);
  assert.ok(!stages.includes('inbox'));
});

test('a valid successor must retain the original initial dispatch claim', async () => {
  const { db, raw, options, selection } = await receiptFixture();
  const { operationKey } = selection;
  const accepted = (await db.store.get(operationKey)).state;
  const { provider, ...claim } = accepted;
  assert.equal(provider.accepted, true);
  const other = require('./helpers/report-successor-fixture').fixture();
  const original = await other.store.insert(operationKey,
    { ...claim, phase: 'dispatch_started', claimToken: sha('different original dispatch') });
  await other.store.compareAndSwap(original, accepted);
  const store = { get(key, settings) {
    return (key === operationKey ? other.store : db.store).get(key, settings);
  } };
  await assert.rejects(reviewReceipt({ ...options, store, readSnapshot: async () => raw }), receiptHeld);
});
