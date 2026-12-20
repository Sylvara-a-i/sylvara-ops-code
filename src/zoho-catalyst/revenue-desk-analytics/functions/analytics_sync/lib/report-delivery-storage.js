'use strict';
const crypto=require('node:crypto');
const {canonicalJson}=require('./facts');
const {createReportAttemptBudget,REPORT_ATTEMPT_MAXIMUMS}=require('./report-attempt-budget');
const {REPORT_SUCCESSOR_REVISION}=require('./report-successor-store');
const HASH=/^[a-f0-9]{64}$/;
const digest=x=>crypto.createHash('sha256').update(typeof x==='string'||Buffer.isBuffer(x)?x:canonicalJson(x)).digest('hex');
function held(){throw Object.assign(new Error('REPORT_DELIVERY_STORAGE_HELD'),{code:'REPORT_DELIVERY_STORAGE_HELD'});}
const ARCHIVE = 'telnyx-development-review-archive-v1';
const PICKUP = 'telnyx-development-owner-summary-v1';
const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).sort().join(',') === keys;

// Archive and owner pickup use independent signers and purposes. Neither
// reviewer receives expected identities, version metadata or a destination.
async function readSignedReview(purpose, stage, reader, key, budget, now) {
  budget.consume('source_read');
  const challenge = crypto.randomUUID();
  const started = now();
  const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(5000)]);
  let rejectRead;
  const interrupted = new Promise((_, reject) => { rejectRead = () => reject(new Error()); });
  signal.addEventListener('abort', rejectRead, { once: true });
  let receipt;
  try {
    signal.throwIfAborted();
    receipt = structuredClone(await Promise.race([interrupted, reader(Object.freeze({ stage, challenge }), signal)]));
    signal.throwIfAborted();
  } finally { signal.removeEventListener('abort', rejectRead); }
  budget.assertActive();
  if (!exact(receipt, 'facts,signature') || typeof receipt.signature !== 'string'
    || !/^[a-f0-9]{128}$/.test(receipt.signature)) held();
  const { facts } = receipt;
  if (!exact(facts, 'approval,challenge,observedAt,stage') || facts.challenge !== challenge || facts.stage !== stage
    || !Number.isSafeInteger(facts.observedAt) || facts.observedAt < started || facts.observedAt > now() || now() - started >= 5000
    || !crypto.verify(null, Buffer.from(purpose + '\0' + canonicalJson(facts)), key,
      Buffer.from(receipt.signature, 'hex'))) held();
  return facts;
}

// Cold, owner-only selection. Resolve the attempt from its original scope
// instead of accepting a file, role, URL or caller-selected report snapshot.
function createArchiveOwnerSummaryReader({ reportRunStore, workdrive, policy, ownerKey, readOwnerReview, verifySession, signal,
  now = Date.now, timeoutMs = 15000 } = {}) {
  const reviewed = structuredClone(policy ?? {});
  const { identity, projectId, ownerSha256, manifestSha256, ownerKeySha256,
    archiveKeySha256, workdriveContractDigest } = reviewed;
  const pin = value => typeof value === 'string' && HASH.test(value) && !/^0+$/.test(value);
  const day = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (reportRunStore?.storageRevision !== REPORT_SUCCESSOR_REVISION || typeof readOwnerReview !== 'function'
    || (verifySession !== undefined && typeof verifySession !== 'function')
    || !exact(reviewed, 'archiveKeySha256,identity,manifestSha256,ownerKeySha256,ownerSha256,projectId,workdriveContractDigest')
    || !exact(identity, 'clientId,configurationVersionId,deploymentId,environment,periodEnd,periodStart,sourceRevision')
    || typeof projectId !== 'string' || !Object.values(identity).every(value => typeof value === 'string')
    || identity.environment !== 'development' || !/^[a-f0-9]{40}$/.test(identity.sourceRevision)
    || !/^[1-9]\d{2,29}$/.test(projectId) || !/^telnyx_dev_v1_[A-Za-z0-9_-]{1,86}$/.test(identity.deploymentId)
    || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(identity.clientId)
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(identity.configurationVersionId)
    || !day(identity.periodStart) || !day(identity.periodEnd) || identity.periodEnd < identity.periodStart
    || ![ownerSha256, manifestSha256, ownerKeySha256, archiveKeySha256, workdriveContractDigest].every(pin)
    || !(ownerKey instanceof crypto.KeyObject) || ownerKey.type !== 'public' || ownerKey.asymmetricKeyType !== 'ed25519'
    || digest(ownerKey.export({ format: 'der', type: 'spki' })) !== ownerKeySha256
    || ownerKeySha256 === archiveKeySha256) held();
  const expected = { purpose: PICKUP, projectId, ownerSha256, role: 'summary', manifestSha256,
    identitySha256: digest(identity) };
  const attemptKey = digest(ARCHIVE + '\0report-attempt-v1\0' + canonicalJson(identity));
  async function approval(stage, budget) {
    const facts = await readSignedReview(PICKUP, stage, readOwnerReview, ownerKey, budget, now);
    if (!exact(facts.approval, 'destination,identitySha256,manifestSha256,ownerSha256,projectId,purpose,role')) held();
    const { destination, ...selection } = facts.approval;
    if (canonicalJson(selection) !== canonicalJson(expected) || destination?.clientId !== identity.clientId
      || destination.environment !== 'development' || destination.company !== 'Sylvara'
      || destination.externalSharing !== false || destination.ownerReviewRequired !== true
      || !Number.isSafeInteger(destination.verifiedAt) || !Number.isSafeInteger(destination.expiresAt)
      || destination.deploymentId !== identity.deploymentId || destination.verifiedAt > facts.observedAt
      || destination.contractQualificationDigest !== workdriveContractDigest) held();
    return destination;
  }
  const read = storedReader({ reportRunStore, workdrive, now, timeoutMs },
    { identity, attemptKey, manifestSha256, approval, verifySession });
  return Object.freeze(async function readOwnerSummary(...args) {
    if (args.length) held();
    return read({ signal });
  });
}

function checkArchiveBundle(bundle, identity) {
  const { identity: stored, manifest } = bundle.state;
  const { artifacts, sourceGenerationKey, rendererVersion, reviewSnapshotSha256, ...bound } = stored;
  if (bundle.storageRevision !== REPORT_SUCCESSOR_REVISION || canonicalJson(bound) !== canonicalJson(identity)
    || bundle.key !== digest(ARCHIVE + '\0report-pdf-pair-v1\0' + canonicalJson(stored))
    || rendererVersion !== 'free-test-pair-v1' || manifest.schemaVersion !== 1
    || manifest.reviewSnapshotSha256 !== reviewSnapshotSha256 || manifest.sourceGenerationKey !== sourceGenerationKey
    || sourceGenerationKey !== digest({ purpose: 'telnyx-private-pair-v1', summary: artifacts.summary.sourceGenerationKey,
      supporting: artifacts.supporting.sourceGenerationKey })
    || artifacts.summary.generationKey === artifacts.supporting.generationKey) held();
  for (const role of ['summary', 'supporting']) {
    const { generationKey, ...pdf } = artifacts[role];
    if (manifest.artifacts[role].generationKey !== generationKey
      || !pdf.rendererVersion.startsWith('free-test-packet-v1.' + role + '.pdf.')
      || generationKey !== digest('free-test-client-pdf-v2\0' + canonicalJson(pdf))) held();
  }
}
/** Read-only bridge from accepted ReportRuns to actual immutable WorkDrive bytes.
 * No filename discovery, rendering, upload, shared URL or missing-receipt recovery.
 * The caller has already authorized its exact Deal snapshot; this adapter also
 * fences every stored client/deployment, receipt, destination and actual byte.
 */
function createReportDeliveryStorageReader(options) { return storedReader(options); }
function storedReader({reportRunStore:runs,workdrive,readDestinationBinding,
 now=Date.now,timeoutMs=10000,artifactRole='summary'}={},archive=null){
 if(!['summary','supporting'].includes(artifactRole)||!runs||typeof runs.get!=='function'||!workdrive||!['getMetadata','listVersions','downloadVersion'].every(k=>typeof workdrive[k]==='function')
 ||(!archive&&typeof readDestinationBinding!=='function')||typeof now!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>15000)held();
 return async function readSummary({snapshot,signal}={}){
  // The destination can expire while WorkDrive awaits authorization. Its client
  // checks this same budget after authorization and before issuing each request.
  let binding;
  function accessClock(){
   const at=now();
   if(binding&&(at<binding.verifiedAt||at>=binding.expiresAt))held();
   return at;
  }
  // Four immutable successor reads plus two attempt reads for owner pickup.
  const budget=createReportAttemptBudget({signal,timeoutMs,now:accessClock,limits:{...REPORT_ATTEMPT_MAXIMUMS,
   analytics_read:0,source_read:archive?3:0,checkpoint_write:0,workdrive_read:6,workdrive_write:0,
   report_run_read:archive?12:8,report_run_write:0}});
  const options={signal:budget.signal,budget};
  const active=()=>budget.assertActive();
  try{
   active();
   let report=snapshot?.report,b=snapshot?.binding,attempt;
   if(archive){
    binding=await archive.approval('begin',budget);active();
    attempt=await runs.get(archive.attemptKey,options);active();
    b=archive.identity;
    if(attempt?.storageRevision!==REPORT_SUCCESSOR_REVISION||attempt.key!==archive.attemptKey
     ||attempt.state.kind!=='report_attempt_v1'||attempt.state.phase!=='verified'
     ||canonicalJson(attempt.state.identity)!==canonicalJson(b))held();
    report={generationKey:attempt.state.lastGenerationKey,manifestSha256:archive.manifestSha256};
   }
   if(!b||!report||!HASH.test(report.generationKey)||!HASH.test(report.manifestSha256)||(!archive&&!report[artifactRole]))held();
   const bundle=await runs.get(report.generationKey,options);active();
   const state=bundle?.state,m=state?.manifest;
   if(state?.kind!=='report_bundle_v1'||state.phase!=='accepted'||state.identity?.clientId!==b.clientId
    ||state.identity.deploymentId!==b.deploymentId||state.identity.periodStart!==b.periodStart||state.identity.periodEnd!==b.periodEnd
    ||state.manifestSha256!==report.manifestSha256
    ||digest(m)!==report.manifestSha256||m.initialDeliveryArtifact!=='summary'||m.supportingAvailability!=='private'
    ||Object.keys(m.artifacts||{}).sort().join(',')!=='summary,supporting')held();
   const ref=m.artifacts[artifactRole];
   if(archive){
    if(bundle.key!==report.generationKey)held();
    checkArchiveBundle(bundle,b);
   }
   const fields=['generationKey','documentSha256','privateReceiptKey'];
   if(!fields.every(k=>HASH.test(ref[k]||''))
    ||(!archive&&(report[artifactRole].role!==artifactRole||!fields.every(k=>ref[k]===report[artifactRole][k])))
    ||ref.privateReceiptKey!==digest(`workdrive-draft-v1\0${ref.generationKey}`))held();
   const draft=await runs.get(ref.privateReceiptKey,options);active();
   const d=draft?.state,i=d?.identity,r=d?.receipt;
   if(d?.kind!=='workdrive_draft_v1'||d.phase!=='verified'||i?.format!=='pdf'||i.generationKey!==ref.generationKey
    ||i.documentSha256!==ref.documentSha256||i.clientId!==b.clientId||i.deploymentId!==b.deploymentId
    ||i.periodStart!==b.periodStart||i.periodEnd!==b.periodEnd||!Number.isSafeInteger(i.byteLength)||i.byteLength<9||i.byteLength>2*1024*1024
    ||!r||r.status!==(archive?'telnyx_private_review_archive_only':'draft_generated_owner_review_required_delivery_not_authorized')
    ||r.documentSha256!==ref.documentSha256||r.parentId!==i.parentId||digest(r)!==ref.receiptSha256)held();
   if(archive){
    const pdf=state.identity.artifacts.summary;
    if(draft.storageRevision!==REPORT_SUCCESSOR_REVISION||draft.key!==ref.privateReceiptKey
     ||i.scope?.environment!=='development'||i.scope.sourceRevision!==b.sourceRevision
     ||i.filename!=='free-test-'+ref.generationKey+'.pdf'
     ||!Object.keys(pdf).every(k=>i[k]===pdf[k]))held();
   }else binding=structuredClone(await readDestinationBinding(i.scope,options));
   active();
   const validBinding=value=>value&&value.environment==='development'&&value.company==='Sylvara'
    &&value.externalSharing===false&&value.ownerReviewRequired===true&&Number.isSafeInteger(value.verifiedAt)
    &&Number.isSafeInteger(value.expiresAt)
    &&canonicalJson(value.scope)===canonicalJson(i.scope)
    &&['clientId','deploymentId','parentId','organizationId','teamFolderId','writerId','accessApprovalDigest','retentionApprovalDigest','contractQualificationDigest']
    .every(k=>value[k]===i[k]);
   if(i.scope?.configurationVersion!==state.identity.configurationVersionId||!validBinding(binding))held();
   const parent=await workdrive.getMetadata(binding.parentId,options);active();
   if(parent?.id!==binding.parentId||parent.isFolder!==true||parent.parentId!==binding.parentParentId
    ||parent.organizationId!==binding.organizationId||parent.teamFolderId!==binding.teamFolderId)held();
   const meta=await workdrive.getMetadata(r.resourceId,options);active();
   if(meta?.id!==r.resourceId||meta.isFolder!==false||meta.parentId!==binding.parentId
    ||meta.organizationId!==binding.organizationId||meta.teamFolderId!==binding.teamFolderId
    ||meta.sizeBytes!==i.byteLength||meta.name!==i.filename)held();
   const versions=await workdrive.listVersions(r.resourceId,options);active();
   const selected=Array.isArray(versions)?versions.filter(v=>v.resourceId===r.resourceId&&v.versionId===r.versionId
    &&v.versionNumber===r.versionNumber&&v.sizeBytes===i.byteLength):[];
   if(selected.length!==1)held();
   if(archive&&canonicalJson(await archive.approval('download',budget))!==canonicalJson(binding))held();
   active();
   const downloaded=await workdrive.downloadVersion(r.resourceId,{versionId:r.versionId,versionNumber:r.versionNumber},options);active();
   if(!Buffer.isBuffer(downloaded)||downloaded.length!==i.byteLength)held();
   // Hash a private copy before awaiting the final metadata and approval reads.
   const bytes=Buffer.from(downloaded);
   if(bytes.subarray(0,5).toString()!=='%PDF-'||digest(bytes)!==ref.documentSha256)held();
   const after=await workdrive.getMetadata(r.resourceId,options);active();
   const finalParent=await workdrive.getMetadata(binding.parentId,options);active();
   if(canonicalJson(parent)!==canonicalJson(finalParent))held();
   const freshBinding=archive?binding:await readDestinationBinding(i.scope,options);active();
   if(canonicalJson(meta)!==canonicalJson(after)||!validBinding(freshBinding)||canonicalJson(binding)!==canonicalJson(freshBinding))held();
   const finalDraft=await runs.get(ref.privateReceiptKey,options);active();
   const finalBundle=await runs.get(report.generationKey,options);active();
   if(canonicalJson(finalDraft)!==canonicalJson(draft)||canonicalJson(finalBundle)!==canonicalJson(bundle))held();
   if(archive){
    if(canonicalJson(await archive.approval('return',budget))!==canonicalJson(binding))held();
    active();
    // A rerun can claim this attempt while the owner approval is pending.
    const current=await runs.get(archive.attemptKey,options);active();
    if(canonicalJson(current)!==canonicalJson(attempt))held();
    // The authenticated response must recheck its user after the final
    // storage await, while the attempt and destination deadlines still apply.
    if(archive.verifySession){await archive.verifySession(budget.signal);active();}
   }
   active();
   return bytes;
  }catch{held();}finally{budget.close();}
 };
}
module.exports={createReportDeliveryStorageReader,createArchiveOwnerSummaryReader,readSignedReview,ARCHIVE,PICKUP};
