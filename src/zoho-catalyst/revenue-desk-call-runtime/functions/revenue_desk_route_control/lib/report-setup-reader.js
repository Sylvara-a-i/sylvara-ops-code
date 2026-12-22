'use strict';
const crypto=require('node:crypto');
const {isDeepStrictEqual:same}=require('node:util');
const {validateConfigurationVersionRow}=require('revenue_desk_call_gateway/lib/configuration-version');
const {deterministicIdempotencyKey}=require('./journey-core-service');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
function held(){throw Object.assign(new Error('REPORT_SETUP_SELECTION_HELD'),{code:'REPORT_SETUP_SELECTION_HELD'});}
function createReportSetupReader({config,store,crm,core,sourceReader,conversionReader,staging,qualifyRecipient,expiresAt,now=Date.now}={}){
 if(!config||!store||!crm||!core||!sourceReader||!conversionReader||typeof staging?.assertApprovalSource!=='function'||typeof crm.getReportRequestEvidence!=='function'||typeof qualifyRecipient!=='function'
  ||!Number.isSafeInteger(expiresAt)||expiresAt<=now())held();
 return async function readSetup({dealId,actor,signal}={}){
  const active=()=>{if(signal?.aborted)held();};active();
  if(actor?.kind!=='internal_controller'||actor.identity!==config.operatorIdHash)held();
  const records=await crm.getReportRecords(dealId,{signal});active();const d=records.deal,t=records.contact;
  if(!d||!t||d.id!==dealId||d.Contact_Name?.id!==t.id||d.Account_Name?.id!==t.Account_Name?.id
   ||!/^form2cfgv1:[1-9][0-9]{0,29}:[a-f0-9]{40}$/.test(d.Configuration_Version||''))held();
  const deployment=await store.unique(config.tables.DEPLOYMENT_TABLE,'DEPLOYMENT_ID',d.Deployment_Record_ID);active();
  if(!deployment||deployment.DEPLOYMENT_ID!==d.Deployment_Record_ID||deployment.SOURCE_ENVIRONMENT!==config.environment
   ||deployment.SOURCE_REVISION!==config.sourceRevision)held();
  const row=await store.unique(config.tables.CONFIGURATION_VERSION_TABLE,'CONFIGURATION_VERSION_ID',deployment.ACTIVE_CONFIGURATION_VERSION_ID);active();
  const version=validateConfigurationVersionRow(row,{expectedDeploymentId:deployment.DEPLOYMENT_ID,
   expectedEnvironment:config.environment,expectedSourceRevision:config.sourceRevision});
  if(version.configurationVersion!==d.Configuration_Version||version.engagementType!=='free_test')held();
  // Existing core reader validates consent, exact Form2 evidence/HMAC and the
  // non-revoked independent approval. It expressly accepts staged inactive
  // setup; no loadDeployment/activation/call/report-completion prerequisite.
  const command={dealId,journeyId:d.Intake_Submission_ID,configurationVersionId:d.Configuration_Version,
   idempotencyKey:deterministicIdempotencyKey('approve',dealId,d.Intake_Submission_ID,d.Configuration_Version)};
  const approved=await core.readStagingSource(command,{expectedDeploymentId:deployment.DEPLOYMENT_ID});active();
  if(!approved.priorApproval||approved.priorApproval.configurationVersionId!==d.Configuration_Version)held();
  const staged=await staging.assertApprovalSource({dealId,journeyId:d.Intake_Submission_ID,
   deploymentId:deployment.DEPLOYMENT_ID,configurationVersionId:version.configurationVersionId},{deployment,deal:approved.deal});active();
  if(staged?.configurationStaged!==true||staged.priorCoreApproval?.configurationVersionId!==d.Configuration_Version)held();
  let lineage=await sourceReader.findAssistedLineage(d.Intake_Submission_ID);active();
  if(lineage===null)lineage=await crm.getPublicOriginalLead(d.Intake_Submission_ID);active();
  const native=await conversionReader.readConversion(lineage?.originalLeadId);active();
  if(!native||native.originalLeadId!==lineage?.originalLeadId)held();
  return readRecipient({records,native,actor,signal,active,crm,qualifyRecipient,now,expiresAt,
   clientId:deployment.CLIENT_ID,configurationVersionId:version.configurationVersionId,
   configurationSourceDigest:sha(row.CONFIGURATION_JSON)});
 };
}

// Both setup paths use the original request and the current Contact. Approval
// of office alerts or Form 2 alone never selects a report recipient.
async function readRecipient({records,native,actor,signal,active,crm,qualifyRecipient,now,expiresAt,
 clientId,configurationVersionId,configurationSourceDigest,selection,verifyOrigin}){
  const {deal:d,contact:t}=records;
  const dealId=d.id;
  if(native.journeyId!==d.Intake_Submission_ID
   ||native.dealId!==dealId||native.accountId!==d.Account_Name.id||native.contactId!==t.id)held();
  const request=structuredClone(await crm.getReportRequestEvidence(native.originalLeadId,{signal}));active();
  if(selection&&request?.Submission_Channel!=='CRM Assisted')held();
  const preflight=qualifyRecipient({request,contact:t,native,now:now()});
  // The Lead and Contact can both change to the same new address. Only the
  // consent retained with the signed setup can identify the original one.
  if(selection&&preflight.consentEvidenceDigest!==selection.originalConsentDigest)held();
  const checkRequest=async()=>{
   active();const fresh=await crm.getReportRequestEvidence(native.originalLeadId,{signal});active();
   if(JSON.stringify(fresh)!==JSON.stringify(request))held();
  };
  const checkRecords=async()=>{
   active();const fresh=await crm.getReportRecords(dealId,{signal});active();
   if(JSON.stringify(fresh)!==JSON.stringify(records))held();
  };
  if(verifyOrigin)await Promise.all([checkRequest(),checkRecords(),verifyOrigin()]);
  else{await checkRequest();await checkRecords();}
  const relationship=Object.fromEntries(['originalLeadId','journeyId','accountId','contactId','dealId','convertedAt'].map(k=>[k,native[k]]));
  const canonical=x=>JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))));
  return {authorizedActor:actor.identity,identity:{clientId,deploymentId:d.Deployment_Record_ID,
   dealId,accountId:native.accountId,contactId:native.contactId,configurationVersion:d.Configuration_Version,
   configurationVersionId,originalLeadId:native.originalLeadId,intakeSubmissionId:native.journeyId,
   ...selection},
   nativeRelationshipEvidenceSha256:sha(canonical(relationship)),configurationSourceDigest,
   recipientEmail:t.Email,crmEmailOptOut:t.Email_Opt_Out,
   // Provider suppression remains pending. Exact request consent and current
   // known opt-out/unsubscribe contradictions are independently bound.
   suppression:{...preflight,expiresAt}};
}

/** Private input to the existing recipient writer. The Scheduled Telnyx
 * receipt has its own immutable predecessor and cannot substitute for a
 * legacy configuration-stage receipt. No public controller calls this path.
 */
function createTelnyxReportSetupReader({config,store,crm,originReader,qualifyRecipient,
 telnyxTerminal,expiresAt,now=Date.now,...extra}={}){
 if(Object.keys(extra).length||!telnyxTerminal?.recipient||!config||!Object.isFrozen(config))held();
 const {createRuntimeService}=require('revenue_desk_call_gateway/lib/runtime-service');
 const {readRecipientSetup}=createRuntimeService({config,store,telnyxTerminal,now});
 return createScheduledReportSetupReader({config,crm,originReader,qualifyRecipient,readRecipientSetup,expiresAt,now});
}

// A private, provider-specific reader verifies the inactive route, setup,
// approval and signatures around the CRM reads. No web input selects it.
function createScheduledReportSetupReader({config,crm,originReader,qualifyRecipient,readRecipientSetup,
 expiresAt,now=Date.now,...extra}={}){
 if(Object.keys(extra).length||!config||!Object.isFrozen(config)||config.environment!=='development'
  ||!/^operator_[a-f0-9]{64}$/.test(config.operatorIdHash||'')||typeof readRecipientSetup!=='function'
  ||typeof crm?.getReportRecords!=='function'||typeof crm.getReportRequestEvidence!=='function'
  ||!Object.isFrozen(originReader)||typeof originReader?.read!=='function'||!/^[a-f0-9]{64}$/.test(originReader.claimRef)
  ||typeof qualifyRecipient!=='function'||typeof now!=='function'||!Number.isSafeInteger(expiresAt)||expiresAt<=now())held();
 return async function readSetup({dealId,actor,signal,...unexpected}={}){
  const close=new AbortController();
  try{
   if(Object.keys(unexpected).length||(signal!==undefined&&!(signal instanceof AbortSignal))
    ||typeof dealId!=='string'||!/^[1-9][0-9]{9,29}$/.test(dealId))held();
   // Match the existing writer's maximum attempt. A clock adjustment must
   // never extend this read beyond the private controller's budget.
   const started=now(),wall=performance.now()+15000;
   if(!Number.isSafeInteger(started)||started<0)held();
   let end=expiresAt,last=started;
   let current=AbortSignal.any([close.signal,AbortSignal.timeout(15000),...(signal?[signal]:[])]);
   const active=()=>{
    const at=now();
    if(current.aborted||actor?.kind!=='internal_controller'||actor.identity!==config.operatorIdHash
     ||!Number.isSafeInteger(at)||at<last||at>=end||at-started>=15000||performance.now()>=wall)held();
    last=at;
   };
   active();
   let attempted=false,selected;
   async function readSelection(approval,signal){
    if(attempted||!(signal instanceof AbortSignal)||!Number.isSafeInteger(approval.expiresAt))held();
    attempted=true;
    current=AbortSignal.any([current,signal]);
    signal=current;
    end=Math.min(end,approval.expiresAt);
    active();
    if(approval.dealId!==dealId||approval.recipientExpiresAt>expiresAt||approval.claimRef!==originReader.claimRef
     ||!/^form2cfgv1:[1-9][0-9]{0,29}:[a-f0-9]{40}$/.test(approval.configurationVersion))held();
    const guard=Object.freeze({signal,assertActive:active});
    const getOrigin=async()=>{active();const native=structuredClone(await originReader.read(guard));active();return native;};
    const getRecords=async()=>{active();return structuredClone(await crm.getReportRecords(dealId,{signal}));};
    const [records,native]=await Promise.all([getRecords(),getOrigin()]);
    active();
    const {deal,contact}=records;
    if(!deal||!contact||deal.id!==dealId||deal.Contact_Name?.id!==contact.id||deal.Account_Name?.id!==contact.Account_Name?.id
     ||deal.Intake_Submission_ID!==approval.journeyId||deal.Deployment_Record_ID!==approval.deploymentId
     ||deal.Configuration_Version!==approval.configurationVersion||deal.Test_Status!=='Scheduled'
     ||native?.journeyId!==approval.journeyId)held();
    const {approvalReceiptRef,claimRef,latestStartAt,reportWindowMs,recipientExpiresAt,originalConsentDigest}=approval;
    const proof=await readRecipient({records,native,actor,signal,active,crm,qualifyRecipient,now,
     selection:{approvalReceiptRef,claimRef,latestStartAt,reportWindowMs,recipientExpiresAt,originalConsentDigest},
     verifyOrigin:async()=>{if(!same(native,await getOrigin()))held();},expiresAt:recipientExpiresAt,
     clientId:approval.clientId,configurationVersionId:approval.configurationVersionId,
     configurationSourceDigest:approval.configurationSourceDigest});
    active();
    if(proof.crmEmailOptOut!==false||proof.suppression.status!=='provider_enforcement_pending'
     ||![proof.suppression.evidenceDigest,proof.suppression.consentEvidenceDigest].every(k=>/^[a-f0-9]{64}$/.test(k)))held();
    selected=structuredClone(proof);
    return proof;
   }
   const proof=await readRecipientSetup({signal:current,assertActive:active,readSelection});
   active();
   // A provider adapter may attest to its own route and signatures only.
   // It cannot invent a CRM decision or substitute the selected address.
   if(!selected||!same(selected,proof))held();
   return selected;
  }catch{held();}finally{close.abort();}
 };
}
module.exports={createReportSetupReader,createScheduledReportSetupReader,createTelnyxReportSetupReader};
