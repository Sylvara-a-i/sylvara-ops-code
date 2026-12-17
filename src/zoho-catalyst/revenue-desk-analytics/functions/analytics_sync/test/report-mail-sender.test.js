'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createReportCrmSender,projection}=require('../lib/report-mail-sender');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
function fixture(){
 let at=1800000000000;const requests=[],rows=new Map(),bytes=Buffer.from('%PDF-1.7\n synthetic summary\n%%EOF\n');
 const snapshot={binding:{clientId:'synthetic',deploymentId:'test',contactId:'19000003',periodStart:'2027-01-01',periodEnd:'2027-01-07'},
  report:{summary:{role:'summary',documentSha256:sha(bytes)}},recipient:{contactId:'19000003',address:'owner@example.invalid',verificationDigest:sha('recipient'),
   verifiedAt:at-1000,expiresAt:at+10000}};
 const contact={id:snapshot.binding.contactId,Email:snapshot.recipient.address,Email_Opt_Out:false};
 const history={Emails:[],info:{more_records:false}};
 const binding={environment:'development',provider:'crm_native',apiOrigin:'https://sandbox.zohoapis.com',crmOrganizationSha256:sha('606'),
  fromAddress:'reports@example.invalid',fromName:'Sylvara',
  contractQualificationDigest:sha('contract'),senderQualificationDigest:sha('sender'),verifiedAt:at-1000,expiresAt:at+60000,timeoutMs:1000,maxReconciliationPages:3};
 const replies=[{data:[{code:'SUCCESS',status:'success',details:{name:'7-Day Revenue Leak Test.pdf',id:'synthetic_zfs'}}]},
  {data:[{code:'SUCCESS',status:'success',details:{message_id:'synthetic_message'}}]}];
 const store={async get(key){return rows.has(key)?{key,state:structuredClone(rows.get(key))}:null;},async insert(key,state){projection(state);
  if(!rows.has(key))rows.set(key,structuredClone(state));return this.get(key);}};
 const options={binding,store,now:()=>at,authorizationProvider:async()=>`Zoho-oauthtoken ${'s'.repeat(24)}`,
  fetchImpl:async(url,init)=>{requests.push({url,init});
   const value=init.method==='GET'&&url.includes('?fields=')?{data:[contact]}:
    init.method==='GET'&&url.endsWith('/Emails')?history:replies.shift();
   return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});}};
 const request={operationKey:sha('operation'),snapshot,bytes,signal:new AbortController().signal};
 return {options,request,requests,replies,rows,contact,history,advance:n=>at+=n};
}
test('CRM native transport preserves upload receipt and one Contact/org sender',async()=>{
 const f=fixture(),proof=await createReportCrmSender(f.options).sendSummary(f.request);
 assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);assert.equal(f.requests[2].url,'https://sandbox.zohoapis.com/crm/v8/files');
 const file=f.requests[2].init.body.get('file');assert.equal(file.type,'application/pdf');assert.deepEqual(Buffer.from(await file.arrayBuffer()),f.request.bytes);
 const send=f.requests[3];assert.ok(send.url.endsWith('/Contacts/19000003/actions/send_mail'));
 const data=JSON.parse(send.init.body).data[0];assert.deepEqual(data.to,[{email:'owner@example.invalid'}]);assert.equal(data.org_email,true);
 assert.equal(data.from.email,'reports@example.invalid');assert.deepEqual(data.attachments,[{id:'synthetic_zfs'}]);
 for(const key of ['cc','bcc','consent_email','scheduled_time'])assert.ok(!(key in data));
 assert.equal(proof.accepted,true);assert.equal(proof.documentSha256,sha(f.request.bytes));assert.equal(f.rows.size,2);
 assert.ok([...f.rows.values()].some(x=>x.fileId==='synthetic_zfs'));
 await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);
});
test('array-valued upload or send identifiers cannot prove provider acceptance',async()=>{
 for(const [step,key] of [[0,'id'],[1,'message_id']]){
  const f=fixture(),details=f.replies[step].data[0].details;
  details[key]=[details[key]];
  const sender=createReportCrmSender(f.options);
  await assert.rejects(sender.sendSummary(f.request),{ambiguous:true});
  await assert.rejects(sender.sendSummary(f.request));
  assert.equal(f.requests.filter(r=>r.init.method==='POST').length,step+1);
 }
});
test('concurrent repeats dispatch upload/send once',async()=>{
 const f=fixture(),sender=createReportCrmSender(f.options);const results=await Promise.allSettled([sender.sendSummary(f.request),sender.sendSummary(f.request)]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);
});
test('missing, future or expired recipient verification holds before CRM access or upload claim',async()=>{
 for(const changed of [{verifiedAt:undefined},{expiresAt:null},{verifiedAt:1800000000001},{expiresAt:1800000000000}]){
  const f=fixture();Object.assign(f.request.snapshot.recipient,changed);
  await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request),{code:'REPORT_CRM_EMAIL_HELD'});
  assert.equal(f.requests.length,0);assert.equal(f.rows.size,0);
 }
});
test('recipient expiry during authorization or Contact lookup prevents the next CRM read',async()=>{
 for(const stage of ['authorization','contact']){
  const f=fixture(),authorize=f.options.authorizationProvider,fetch=f.options.fetchImpl;
  f.request.snapshot.recipient.expiresAt=f.options.now()+10;
  if(stage==='authorization'){
   f.options.authorizationProvider=async()=>{const value=await authorize();f.advance(10);return value;};
  }else{
   f.options.fetchImpl=async(...args)=>{const response=await fetch(...args);f.advance(10);return response;};
  }
  await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request),
   {code:'REPORT_CRM_EMAIL_HELD',ambiguous:false});
  assert.deepEqual(f.requests.map(r=>r.init.method),stage==='authorization'?[]:['GET']);
  assert.equal(f.rows.size,0);
 }
});
test('recipient expiry while reserving upload leaves the claim and prevents the first CRM write',async()=>{
 const f=fixture(),insert=f.options.store.insert.bind(f.options.store);
 f.request.snapshot.recipient.expiresAt=f.options.now()+10;
 f.options.store.insert=async(...args)=>{const claim=await insert(...args);f.advance(10);return claim;};
 await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request),{code:'REPORT_CRM_EMAIL_HELD'});
 assert.equal(f.requests.filter(r=>r.init.method==='POST').length,0);
 assert.deepEqual([...f.rows.values()].map(r=>r.phase),['upload_started']);
});
test('recipient expiry during upload preserves the receipt but never sends or repeats the upload',async()=>{
 const f=fixture(),fetch=f.options.fetchImpl;
 f.request.snapshot.recipient.expiresAt=f.options.now()+10;
 f.options.fetchImpl=async(...args)=>{const response=await fetch(...args);if(args[0].endsWith('/files'))f.advance(10);return response;};
 const sender=createReportCrmSender(f.options);
 await assert.rejects(sender.sendSummary(f.request),{code:'REPORT_CRM_EMAIL_HELD',ambiguous:true});
 assert.deepEqual([...f.rows.values()].map(r=>r.phase),['upload_started','uploaded']);
 f.request.snapshot.recipient.expiresAt+=60000;
 await assert.rejects(sender.sendSummary(f.request));
 assert.equal(f.requests.filter(r=>r.init.method==='POST').length,1);
});
test('recipient expiry after dispatch does not discard provider acceptance',async()=>{
 const f=fixture(),fetch=f.options.fetchImpl;
 f.request.snapshot.recipient.expiresAt=f.options.now()+10;
 f.options.fetchImpl=async(...args)=>{const response=await fetch(...args);if(args[0].endsWith('/actions/send_mail'))f.advance(10);return response;};
 const proof=await createReportCrmSender(f.options).sendSummary(f.request);
 assert.equal(proof.accepted,true);assert.equal(proof.acceptedAt,f.request.snapshot.recipient.expiresAt);
});
test('invalid binding or artifact never dispatches',async()=>{
 for(const mutate of [f=>f.options.binding.provider='mail',f=>f.options.binding.apiOrigin='https://mail.zoho.com',
  f=>f.options.binding.apiOrigin='https://www.zohoapis.com',f=>delete f.options.binding.crmOrganizationSha256,
  f=>f.request.snapshot.binding.contactId='unknown',f=>f.request.bytes[10]=0,f=>f.request.snapshot.report.summary.role='supporting',
  f=>f.request.snapshot.recipient.address='a@example.invalid,b@example.invalid',f=>f.options.binding.expiresAt=1800000000000]){
  const f=fixture();mutate(f);await assert.rejects(async()=>createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.length,0);}
});
test('unknown upload and failed durable receipt never send or re-upload',async()=>{
 for(const mode of ['unknown','receipt']){const f=fixture();if(mode==='unknown')f.replies[0]={data:[]};else{
  const insert=f.options.store.insert.bind(f.options.store);f.options.store.insert=async(k,s)=>{if(s.phase==='uploaded')throw Error('unknown');return insert(k,s);};}
  await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,1);
  await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,1);}
});
test('timeout after upload dispatch cancels and never admits another POST',async()=>{
 const f=fixture();f.options.binding.timeoutMs=30;let signal;const fetch=f.options.fetchImpl;
 f.options.fetchImpl=async(u,o)=>{if(o.method==='GET')return fetch(u,o);f.requests.push({url:u,init:o});signal=o.signal;return new Promise(()=>{});};
 await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(signal.aborted,true);
 await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,1);
});

test('malformed suppression error stays ambiguous, never bypassed or replayed',async()=>{
 const f=fixture();f.replies[1]={data:[{code:'EMAIL_OPT_OUT',status:'error'}]};await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));
 await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);
});
test('reconciliation paginates Contact CRM emails and requires exact body/attachment/recipient/sender',async()=>{
 for(const mode of ['exact','recipient','attachment','truncated','absent']){
  const f=fixture();f.replies[1]={data:[]};const sender=createReportCrmSender(f.options);await assert.rejects(sender.sendSummary(f.request));
  const sent=JSON.parse(f.requests[3].init.body).data[0];
  f.replies.push({Emails:[],info:{more_records:true,next_index:'opaque_index'}},
   {Emails:mode==='absent'?[]:[{subject:sent.subject,message_id:'synthetic_message'}],info:{more_records:mode==='truncated',next_index:'next'}},
   mode==='truncated'?{Emails:[],info:{more_records:true,next_index:'last'}}:{Emails:[{...sent,sent:true,attachments:[{id:'synthetic_zfs',name:'7-Day Revenue Leak Test.pdf',size:String(f.request.bytes.length)}]}]});
  if(mode==='recipient')f.replies[2].Emails[0].to=[{email:'other@example.invalid'}];
  if(mode==='attachment')f.replies[2].Emails[0].attachments[0].id='different';
  // Expiry blocks a new send but does not erase an already dispatched operation.
  f.advance(10000);
  const result=await sender.lookupAcceptance(f.request);assert.equal(result?.accepted===true,mode==='exact');
  assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);
  assert.ok(f.requests[5].url.includes('index=opaque_index'));}
});
async function uncertainDelivery(){
 const f=fixture();f.replies[1]={data:[]};
 await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request),{ambiguous:true});
 const sent=JSON.parse(f.requests[3].init.body).data[0];
 const candidate={subject:sent.subject,message_id:'synthetic_message',sent:true,to:sent.to};
 const detail={...sent,sent:true,cc:null,bcc:null,
  attachments:[{id:'synthetic_zfs',name:'7-Day Revenue Leak Test.pdf',size:String(f.request.bytes.length)}]};
 f.advance(10000);
 return {...f,candidate,detail};
}
async function reconcile(f,emails,expected,detailInfo){
 const sender=createReportCrmSender(f.options);
 f.replies.push(...emails,{Emails:[f.detail],info:detailInfo});
 const result=await sender.lookupAcceptance(f.request);
 assert.equal(result?.accepted===true,expected);
 assert.equal(f.requests.filter(r=>r.init.method==='POST').length,2);
 assert.deepEqual([...f.rows.values()].map(r=>r.phase),['upload_started','uploaded']);
}
test('a final page still claiming more records cannot authorize recovery with an empty cursor',async()=>{
 for(const next_index of ['', ' ', 'next']){
  const f=await uncertainDelivery();f.options.binding.maxReconciliationPages=1;
  await reconcile(f,[{Emails:[f.candidate],info:{more_records:true,next_index}}],false);
  assert.equal(f.requests.length,5);
 }
});
test('duplicate pages, incomplete counts and unidentifiable matches cannot prove uniqueness',async()=>{
 for(const change of ['missing_id','array_id','second_id','mismatched_count','overlap']){
  const f=await uncertainDelivery(),other={subject:'Other request',message_id:'other'};
  const first={Emails:[other],info:{more_records:true,next_index:'opaque_index'}};
  const last={Emails:[f.candidate],info:{more_records:false}};
  if(change==='missing_id')last.Emails.push({...f.candidate,message_id:null});
  if(change==='array_id')f.candidate.message_id=['synthetic_message'];
  if(change==='second_id')last.Emails.push({...f.candidate,message_id:'second'});
  if(change==='mismatched_count')last.info.count=2;
  if(change==='overlap')last.Emails.push(other);
  await reconcile(f,[first,last],false);
  assert.equal(f.requests.length,6);
 }
});
test('a second message with an unclassifiable subject cannot prove a unique send',async()=>{
 for(const subject of [undefined,null,'',' ',['invalid subject type']]){
  const f=await uncertainDelivery();
  const other={message_id:'second',subject};
  await reconcile(f,[{Emails:[f.candidate,other],info:{more_records:false,count:2}}],false);
  assert.equal(f.requests.length,5);
 }
});
test('CRM message detail may omit pagination but must identify one complete result when supplied',async()=>{
 for(const [info,accepted] of [
  [undefined,true],[{count:1,more_records:false},true],[{count:1},true],
  [{count:2},false],[{count:'1'},false],[{more_records:true},false],
  [{more_records:'false'},false],[null,false],[[],false],
 ]){
  const f=await uncertainDelivery();
  await reconcile(f,[{Emails:[f.candidate],info:{more_records:false}}],accepted,info);
  assert.equal(f.requests.length,6);
 }
});
test('matching CRM list and detail identities cannot contradict the one-recipient operation',async()=>{
 const other={email:'other@example.invalid'};
 for(const mismatch of [{from:other},{to:[other]},{to:[{email:'owner@example.invalid'},other]},
  {cc:other},{bcc:'wrong'},{cc:[other]},{sent:false}]){
  for(const target of ['detail','candidate']){
   const f=await uncertainDelivery();Object.assign(f[target],mismatch);
   await reconcile(f,[{Emails:[f.candidate],info:{more_records:false}}],false);
  }
 }
});
test('detail identity may be omitted on the exact GET but must match when supplied',async()=>{
 for(const id of ['synthetic_message',undefined,'other_message',null,['synthetic_message']]){
  const f=await uncertainDelivery();
  if(id!==undefined)Object.assign(f.detail,{message_id:id,cc:[],bcc:[]});
  await reconcile(f,[{Emails:[f.candidate],info:{more_records:false,count:1,next_index:null}}],
   id===undefined||id==='synthetic_message');
  assert.ok(f.requests.at(-1).url.endsWith('/Emails/synthetic_message'));
 }
});
test('CRM attachment length must be the exact integer or decimal string',async()=>{
 for(const shape of ['number','string','array','exponent']){
  const f=await uncertainDelivery(),size=f.request.bytes.length;
  f.detail.attachments[0].size={number:size,string:String(size),array:[size],exponent:size+'e0'}[shape];
  await reconcile(f,[{Emails:[f.candidate],info:{more_records:false}}],['number','string'].includes(shape));
 }
});
test('changed source cannot reuse the previous receipt',async()=>{
 const f=fixture();await createReportCrmSender(f.options).sendSummary(f.request);f.request.snapshot.report.summary.documentSha256=sha('changed');
 await assert.rejects(createReportCrmSender(f.options).lookupAcceptance(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);
});

test('documented definitive rejection is sanitized and distinct from uncertain SMTP/5xx/malformed outcomes',async()=>{
 for(const code of ['NOT_ALLOWED','NO_PERMISSION','INVALID_DATA','MANDATORY_NOT_FOUND','FILE_SIZE_EXCEEDS','LIMIT_EXCEEDED','RECORD_LOCKED']){
  const f=fixture(),fetch=f.options.fetchImpl;
  f.options.fetchImpl=async(url,init)=>url.endsWith('/actions/send_mail')?
   (f.requests.push({url,init}),new Response(JSON.stringify({code,status:'error',message:'private provider reason',details:{email:'private@example.invalid'}}),
    {status:code==='NO_PERMISSION'?403:400,headers:{'content-type':'application/json'}})):fetch(url,init);
  const proof=await createReportCrmSender(f.options).sendSummary(f.request);
  assert.equal(proof.accepted,false);assert.equal(proof.rejected,true);assert.equal(proof.rejectionCode,code);
  assert.equal(proof.operationKey,f.request.operationKey);assert.equal(proof.documentSha256,sha(f.request.bytes));
  assert.doesNotMatch(JSON.stringify(proof),/private provider|private@example/);
  await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);
 }
 for(const mode of ['smtp','server','mixed','malformed']){
  const f=fixture(),fetch=f.options.fetchImpl;
  f.options.fetchImpl=async(url,init)=>url.endsWith('/actions/send_mail')?
   (f.requests.push({url,init}),new Response(mode==='malformed'?'broken':JSON.stringify(mode==='mixed'?{data:[{code:'NOT_ALLOWED',status:'error'},{code:'SUCCESS',status:'success'}]}:
    {code:mode==='smtp'?'CUSTOM_ERROR':'NOT_ALLOWED',status:'error'}),{status:mode==='server'?500:400,headers:{'content-type':'application/json'}})):fetch(url,init);
  await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request),e=>e.ambiguous===true);
  await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,2);
 }
});

test('current exact Contact optout, unsubscribe and known bounce hold before attachment/send',async()=>{
 for(const change of [f=>f.contact.Email_Opt_Out=true,f=>f.contact.Email_Opt_Out=null,
  f=>f.contact.Email='other@example.invalid',f=>f.contact.Unsubscribed_Mode='Manual',f=>f.contact.Unsubscribed_Time='2026-01-01T00:00:00Z',
  f=>f.history.Emails=[{to:[{email:f.request.snapshot.recipient.address}],status:[{type:'bounced'}]}]]){
  const f=fixture();change(f);await assert.rejects(createReportCrmSender(f.options).sendSummary(f.request));assert.equal(f.requests.filter(x=>x.init.method==='POST').length,0);
 }
 const f=fixture();f.history.info.more_records=true; // partial scan is not a comprehensive clear claim
 const proof=await createReportCrmSender(f.options).sendSummary(f.request);assert.equal(proof.accepted,true);
});

test('protected execution expiry after authorization or upload blocks the next provider effect and retains claims',async()=>{
 const {protectedDeliveryExecution}=require('../../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/report-bootstrap-binding');
 for(const stage of ['authorization','upload']){
  const f=fixture(),clock=f.options.now,at=clock(),q={mechanism:'unique_insert_successor_v1',status:'qualified',evidenceDigest:sha('storage'),expiresAt:at+60000};
  const b={verifiedAt:at-1000,expiresAt:at+60000,reporting:{enabled:false},delivery:{enabled:true,claimQualification:q,
   execution:{deliveryEnabled:true,autoDeliveryEnabled:false,projectionEnabled:false,qualification:{status:'qualified',evidenceDigest:sha('accepted execution'),verifiedAt:at-1000,expiresAt:at+100}}}};
  f.options.now=protectedDeliveryExecution(b,{role:'controller',now:clock}).assertActive;
  if(stage==='authorization'){const authorize=f.options.authorizationProvider;f.options.authorizationProvider=async()=>{const value=await authorize();f.advance(100);return value;};}
  else {const fetch=f.options.fetchImpl;f.options.fetchImpl=async(...args)=>{const result=await fetch(...args);if(args[1].method==='POST')f.advance(100);return result;};}
  const sender=createReportCrmSender(f.options);await assert.rejects(sender.sendSummary(f.request));
  assert.equal(f.requests.filter(x=>x.init.method==='POST').length,stage==='upload'?1:0);
  assert.equal(f.rows.size,stage==='upload'?1:0);const count=f.requests.length;
  await assert.rejects(sender.sendSummary(f.request));assert.equal(f.requests.length,count);
 }
});

test('simultaneous recipient and execution expiry leaves the last durable claim for review without replay',async()=>{
 const {protectedDeliveryExecution}=require('../../../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/report-bootstrap-binding');
 for(const endpoint of ['/files','/actions/send_mail']){
  const f=fixture(),clock=f.options.now,at=clock(),expiresAt=at+100;
  f.request.snapshot.recipient.expiresAt=expiresAt;
  const b={verifiedAt:at-1000,expiresAt,reporting:{enabled:false},delivery:{enabled:true,
   claimQualification:{mechanism:'unique_insert_successor_v1',status:'qualified',evidenceDigest:sha('storage'),expiresAt},
   execution:{deliveryEnabled:true,autoDeliveryEnabled:false,projectionEnabled:false,
    qualification:{status:'qualified',evidenceDigest:sha('accepted execution'),verifiedAt:at-1000,expiresAt}}}};
  f.options.now=protectedDeliveryExecution(b,{role:'controller',now:clock}).assertActive;
  const fetch=f.options.fetchImpl;
  f.options.fetchImpl=async(...args)=>{
   const response=await fetch(...args);
   if(args[0].endsWith(endpoint))f.advance(100);
   return response;
  };
  const sender=createReportCrmSender(f.options);
  await assert.rejects(sender.sendSummary(f.request),{code:'REPORT_CRM_EMAIL_HELD',ambiguous:true});
  assert.deepEqual([...f.rows.values()].map(r=>r.phase),
   endpoint==='/files'?['upload_started']:['upload_started','uploaded']);
  const count=f.requests.length;
  assert.equal(count,endpoint==='/files'?3:4);
  await assert.rejects(sender.sendSummary(f.request));
  await assert.rejects(sender.lookupAcceptance(f.request));
  assert.equal(f.requests.length,count);
 }
});
