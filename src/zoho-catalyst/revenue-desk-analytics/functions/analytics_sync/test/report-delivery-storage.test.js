'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {canonicalJson}=require('../lib/facts');
const {createReportDeliveryStorageReader}=require('../lib/report-delivery-storage');
const sha=x=>crypto.createHash('sha256').update(Buffer.isBuffer(x)||typeof x==='string'?x:canonicalJson(x)).digest('hex');
const clone=x=>structuredClone(x);
function fixture({versionId='version_a',versionNumber='1',bytes=Buffer.from('%PDF-1.7\n synthetic stored summary\n%%EOF\n')}={}){
 let at=1800000000000,downloads=0,reads=0;
 const b={clientId:'client_a',deploymentId:'test_a',dealId:'deal_a',accountId:'account_a',contactId:'contact_a',configurationVersion:'config_a',periodStart:'2026-09-01',periodEnd:'2026-09-08'};
 const generation=sha('summary'),bundleKey=sha('bundle'),scope={environment:'development',clientKey:sha('client'),deploymentKey:sha('test'),configurationVersion:'config_a',sourceRevision:'a'.repeat(40)};
 const binding={...b,scope,environment:'development',company:'Sylvara',externalSharing:false,ownerReviewRequired:true,
  parentId:'reports_a',parentParentId:'clients_a',organizationId:'org_a',teamFolderId:'team_a',writerId:'owner_a',
  accessApprovalDigest:sha('access'),retentionApprovalDigest:sha('retention'),contractQualificationDigest:sha('contract'),verifiedAt:at-1000,expiresAt:at+60000};
 const receipt={resourceId:'file_a',versionId,versionNumber,documentSha256:sha(bytes),parentId:'reports_a',status:'draft_generated_owner_review_required_delivery_not_authorized'};
 const ref={generationKey:generation,documentSha256:sha(bytes),privateReceiptKey:sha(`workdrive-draft-v1\0${generation}`),receiptSha256:sha(receipt)};
 const manifest={schemaVersion:1,initialDeliveryArtifact:'summary',supportingAvailability:'private',artifacts:{summary:ref,
  supporting:{generationKey:sha('supporting'),documentSha256:sha('private packet')}}};
 const bundle={key:bundleKey,version:1,state:{kind:'report_bundle_v1',phase:'accepted',identity:{...b,configurationVersionId:'config_a'},manifest,manifestSha256:sha(manifest)}};
 const draft={key:ref.privateReceiptKey,version:1,state:{kind:'workdrive_draft_v1',phase:'verified',identity:{...binding,format:'pdf',generationKey:generation,documentSha256:sha(bytes),byteLength:bytes.length,filename:`free-test-${generation}.pdf`},receipt}};
 const rows=new Map([[bundleKey,bundle],[ref.privateReceiptKey,draft]]);
 const parent={id:'reports_a',isFolder:true,parentId:'clients_a',organizationId:'org_a',teamFolderId:'team_a',name:'Reports',sizeBytes:0};
 const meta={id:'file_a',isFolder:false,parentId:'reports_a',organizationId:'org_a',teamFolderId:'team_a',name:draft.state.identity.filename,sizeBytes:bytes.length};
 const versions=[{resourceId:'file_a',versionId,versionNumber,sizeBytes:bytes.length}];
 const workdrive={getMetadata:async id=>clone(id==='reports_a'?parent:meta),listVersions:async()=>clone(versions),downloadVersion:async(id,selector)=>{downloads++;assert.equal(id,'file_a');assert.deepEqual(selector,{versionId,versionNumber});return Buffer.from(bytes);}};
 const options={reportRunStore:{get:async key=>{reads++;return clone(rows.get(key));}},workdrive,readDestinationBinding:async()=>clone(binding),now:()=>at};
 const snapshot={binding:b,report:{generationKey:bundleKey,manifestSha256:sha(manifest),summary:{role:'summary',...ref}}};
 return {options,snapshot,bytes,bundle,draft,rows,binding,meta,parent,versions,get downloads(){return downloads;},get reads(){return reads;},advance:n=>at+=n,read:()=>createReportDeliveryStorageReader(options)({snapshot})};
}
const held=promise=>assert.rejects(promise,error=>error.code==='REPORT_DELIVERY_STORAGE_HELD');
test('reads only the accepted exact immutable summary and rechecks ledger',async()=>{const f=fixture();assert.deepEqual(await f.read(),f.bytes);assert.equal(f.downloads,1);assert.equal(f.reads,4);assert.equal('upload'in f.options.workdrive,false);});
test('a stored pair must prove distinct document hashes before any WorkDrive download',async()=>{
 for(const invalid of ['duplicate','missing','malformed']){
  const f=fixture(),{manifest}=f.bundle.state;
  const {summary,supporting}=manifest.artifacts;
  if(invalid==='missing')delete supporting.documentSha256;
  else supporting.documentSha256=invalid==='duplicate'?summary.documentSha256:'invalid';
  f.snapshot.report.manifestSha256=f.bundle.state.manifestSha256=sha(manifest);
  await held(f.read());assert.equal(f.reads,1);assert.equal(f.downloads,0);
 }
});
test('raw WorkDrive version numbers retain the decimal through receipt selection and exact PDF download',async t=>{
 const {createWorkDriveClient}=require('../lib/workdrive-client');
 const apiOrigin='https://www.zohoapis.com',downloadOrigin='https://download.zoho.com';
 const files=apiOrigin+'/workdrive/api/v1/files/',download=downloadOrigin+'/v1/workdrive/download/file_a?version=';
 // Equal lengths make an accidental latest-version response detectable only by its bytes.
 const older=Buffer.from('%PDF-1.7\n synthetic revision 3\n%%EOF\n');
 const newer=Buffer.from('%PDF-1.7\n synthetic revision 4\n%%EOF\n');
 assert.equal(older.length,newer.length);
 const payloads=new Map([[download+'3.0',older],[download+'4.0',newer]]);
 // Serializing JavaScript numbers would remove the exact selector suffix under test.
 const versions='{"data":['+
  '{"type":"versions","attributes":{"resource_id":"file_a","version_id":"rev_four","version_number":4.0,"file_size":'+newer.length+'}},'+
  '{"type":"versions","attributes":{"resource_id":"file_a","version_id":"rev_three","version_number":3.0,"file_size":'+older.length+'}}]}';
 function reader(versionId,versionNumber,bytes,status=()=>1){
  const f=fixture({versionId,versionNumber,bytes}),downloads=[];
  const metadata=m=>Response.json({data:{type:'files',id:m.id,attributes:{
   name:m.name,is_folder:m.isFolder,parent_id:m.parentId,org_id:m.organizationId,library_id:m.teamFolderId,
   status:status(m,downloads.length),storage_info:{size_in_bytes:m.sizeBytes}}}});
  f.options.workdrive=createWorkDriveClient({apiOrigin,downloadOrigin,timeoutMs:1000,now:f.options.now,
   authorizationProvider:async()=> 'Zoho-oauthtoken synthetic-only',
   async fetchImpl(url,{method}){
    assert.equal(method,'GET');
    if(url===files+'reports_a')return metadata(f.parent);
    if(url===files+'file_a')return metadata(f.meta);
    if(url===files+'file_a/versions')return new Response(versions,{headers:{'content-type':'application/vnd.api+json'}});
    downloads.push(url);
    const selected=payloads.get(url);
    return selected?new Response(selected,{headers:{'content-type':'application/pdf'}}):new Response(null,{status:404});
   }});
  return {read:f.read,downloads};
 }
 for(const [id,number,bytes] of [['rev_three','3.0',older],['rev_four','4.0',newer]]){
  const f=reader(id,number,bytes);
  assert.deepEqual(await f.read(),bytes);
  assert.deepEqual(f.downloads,[download+number]);
 }
 for(const number of ['3','4.0']){
  const f=reader('rev_three',number,older);
  await held(f.read());
  assert.deepEqual(f.downloads,[]);
 }
 await t.test('a trashed parent blocks the version download',async()=>{
  const f=reader('rev_three','3.0',older,m=>m.isFolder?51:1);
  await held(f.read());
  assert.deepEqual(f.downloads,[]);
 });
 for(const folder of [false,true])await t.test('discard verified bytes if the '+(folder?'folder':'file')+' was trashed during download',async()=>{
  const f=reader('rev_three','3.0',older,(m,downloaded)=>downloaded&&m.isFolder===folder?51:1);
  await held(f.read());
  assert.deepEqual(f.downloads,[download+'3.0']);
 });
 const wrongBytes=reader('rev_three','3.0',older);
 payloads.set(download+'3.0',newer);
 await held(wrongBytes.read());
 assert.deepEqual(wrongBytes.downloads,[download+'3.0']);
});
test('changed current file size holds an older approved revision before downloading',async()=>{
 const f=fixture({versionNumber:'3.0'});
 f.meta.sizeBytes+=1;
 await held(f.read());
 assert.equal(f.downloads,0);
});

test('destination expires during version selection before the download is admitted',async()=>{
 const f=fixture(),list=f.options.workdrive.listVersions;
 f.binding.expiresAt=f.options.now()+10;
 f.options.workdrive.listVersions=async(...args)=>{const versions=await list(...args);f.advance(10);return versions;};
 await held(f.read());
 assert.equal(f.downloads,0);
});
test('WorkDrive authorization cannot outlive the destination grant before download transport',async()=>{
 const f=fixture();let authorizations=0,downloads=0;
 f.binding.expiresAt=f.options.now()+10;
 const {createWorkDriveClient}=require('../lib/workdrive-client');
 const client=createWorkDriveClient({apiOrigin:'https://www.zohoapis.com',downloadOrigin:'https://download.zoho.com',
  timeoutMs:1000,now:f.options.now,
  authorizationProvider:async()=>{authorizations++;f.advance(10);return 'Zoho-oauthtoken synthetic-only';},
  fetchImpl:async()=>{downloads++;return new Response(f.bytes,{headers:{'content-type':'application/pdf'}});}});
 f.options.workdrive.downloadVersion=client.downloadVersion;
 await held(f.read());
 assert.equal(authorizations,1);
 assert.equal(downloads,0);
});
test('destination expires during final ledger read and no verified bytes leave storage',async()=>{
 for(const boundary of [3,4]){
  const f=fixture(),get=f.options.reportRunStore.get;
  f.binding.expiresAt=f.options.now()+10;
  f.options.reportRunStore.get=async(...args)=>{const row=await get(...args);if(f.reads===boundary)f.advance(10);return row;};
  await held(f.read());
  assert.equal(f.downloads,1);
  assert.equal(f.reads,boundary);
 }
});
test('cross-client or deployment bundle cannot dispatch download',async()=>{for(const key of ['clientId','deploymentId']){const f=fixture();f.bundle.state.identity[key]='other';await held(f.read());assert.equal(f.downloads,0);}});
test('incorrect bundle manifest or receipt hash is held',async()=>{const f=fixture();f.bundle.state.manifestSha256=sha('wrong');await held(f.read());assert.equal(f.downloads,0);const g=fixture();g.draft.state.receipt.versionNumber='2';await held(g.read());assert.equal(g.downloads,0);});
test('unverified or non-PDF stored draft is held',async()=>{for(const [key,value]of [['phase','upload_started'],['format','html']]){const f=fixture();if(key==='phase')f.draft.state[key]=value;else f.draft.state.identity[key]=value;await held(f.read());assert.equal(f.downloads,0);}});
test('wrong parent lineage or scope cannot dispatch download',async()=>{const f=fixture();f.parent.parentId='other_client';await held(f.read());assert.equal(f.downloads,0);const g=fixture();g.binding.scope.configurationVersion='other';await held(g.read());assert.equal(g.downloads,0);});
test('missing or ambiguous exact version is held',async()=>{const f=fixture();f.versions.length=0;await held(f.read());const g=fixture();g.versions.push(clone(g.versions[0]));await held(g.read());assert.equal(g.downloads,0);});
test('a second row claiming either selector blocks download even when an exact row exists',async()=>{
 for(const patch of [{versionNumber:'2'},{versionId:'other'},{versionId:'other',versionNumber:1},
  {versionId:42,versionNumber:'2'},{sizeBytes:1},{resourceId:'other_file'},
  {versionNumber:'2',resourceId:'other_file',sizeBytes:1}]){
  const f=fixture({versionId:'42'});
  f.versions.unshift({...f.versions[0],...patch});
  await held(f.read());
  assert.equal(f.downloads,0);
 }
});
test('a single partial match cannot substitute for the approved version',async()=>{
 for(const patch of [{versionNumber:'2'},{versionId:'other'},{versionNumber:1},
  {sizeBytes:1},{resourceId:'other_file'}]){
  const f=fixture();
  Object.assign(f.versions[0],patch);
  await held(f.read());
  assert.equal(f.downloads,0);
 }
});
test('unrelated history preserves the exact decimal selector and large version ID',async()=>{
 const boundary=BigInt(Number.MAX_SAFE_INTEGER);
 const f=fixture({versionId:String(boundary+2n),versionNumber:'3.0'});
 const download=f.options.workdrive.downloadVersion;
 f.options.workdrive.downloadVersion=async(...args)=>{
  const bytes=await download(...args);
  f.versions.unshift({...f.versions[0],versionId:String(boundary+1n),versionNumber:'4.0',sizeBytes:1});
  return bytes;
 };
 assert.deepEqual(await f.read(),f.bytes);
 assert.equal(f.downloads,1);
});
test('unchanged PDF bytes cannot hide a version switch or ambiguity during download',async()=>{
 for(const change of [
  rows=>{rows[0].versionId='replacement';},rows=>{rows[0].versionNumber='3';},
  rows=>{rows[0].resourceId='other_file';},rows=>{rows[0].sizeBytes++;},rows=>rows.pop(),
  rows=>rows.push({...rows[0],versionId:'replacement'}),rows=>rows.push({...rows[0],versionNumber:'4.0'}),
 ]){
  const f=fixture({versionNumber:'3.0'});
  const download=f.options.workdrive.downloadVersion;
  f.options.workdrive.downloadVersion=async(...args)=>{
   const bytes=await download(...args);
   change(f.versions);
   return bytes;
  };
  await held(f.read());
  assert.equal(f.downloads,1);
 }
});
test('actual stored byte mismatch is never accepted',async()=>{const f=fixture();f.options.workdrive.downloadVersion=async()=>Buffer.from('%PDF-1.7\nwrong\n%%EOF');await held(f.read());});
test('concurrent receipt or bundle correction is detected after content read',async()=>{for(const row of ['draft','bundle']){const f=fixture();f.options.workdrive.downloadVersion=async()=>{f[row].version++;return f.bytes;};await held(f.read());}});
test('expired binding or changed parent after download is held',async()=>{const f=fixture();f.options.workdrive.downloadVersion=async()=>{f.advance(60001);return f.bytes;};await held(f.read());const g=fixture();g.options.workdrive.downloadVersion=async()=>{g.parent.parentId='moved';return g.bytes;};await held(g.read());});
test('already cancelled read performs no store or provider operation',async()=>{const f=fixture(),c=new AbortController();c.abort();await held(createReportDeliveryStorageReader(f.options)({snapshot:f.snapshot,signal:c.signal}));assert.equal(f.reads,0);assert.equal(f.downloads,0);});

test('actual delivery control reads persisted lowercase physical scope independently of CRM label',async()=>{
 const f=fixture();f.snapshot.binding.configurationVersion='crm_label';
 const full={...f.snapshot,nativeRelationshipEvidenceSha256:sha('native'),
  report:{...f.snapshot.report,completed:true,fresh:true,validated:true,sourceRevisionDigest:sha('source')},
  recipient:{contactId:'contact_a',address:'synthetic@example.com',explicitlySelected:true,verified:true,eligible:true,suppressed:null,suppressionStatus:'provider_enforcement_pending',consentEvidenceDigest:'a'.repeat(64),preflightEvidenceDigest:'b'.repeat(64),
   verificationDigest:sha('recipient'),verifiedAt:1800000000000-1000,expiresAt:1800000000000+60000}};
 const control=require('../lib/report-delivery-control').createReportDeliveryControl({
  store:{get:async()=>{},insert:async()=>{throw Error('unexpected write');},compareAndSwap:async()=>{throw Error('unexpected write');}},
  readSnapshot:async()=>clone(full),authorize:async()=>true,readSummary:createReportDeliveryStorageReader(f.options),
  sender:{sendSummary:async()=>{throw Error('unexpected send');},lookupAcceptance:async()=>null},now:()=>1800000000000});
 assert.equal((await control.view({dealId:'deal_a',actor:{}})).manifestSha256,f.snapshot.report.manifestSha256);
 assert.equal(f.downloads,1);assert.equal(f.reads,4);
});
