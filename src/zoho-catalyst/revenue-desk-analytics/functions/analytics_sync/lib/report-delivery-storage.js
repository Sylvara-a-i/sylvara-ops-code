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
const PUBLICATION = 'telnyx-development-publish-summary-v1';
const PUBLISHED_PICKUP = 'telnyx-development-published-summary-pickup-v1';
// Two parent, file and version reads around the single immutable download.
const VERSION_READS = 7;
const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).sort().join(',') === keys;

// Separate role keys and WorkDrive files can still contain the same PDF.
// Recheck older manifests before selecting either document for private use.
function distinctReportDocuments(artifacts) {
  if (!exact(artifacts, 'summary,supporting')) return false;
  const summary = artifacts.summary?.documentSha256;
  const supporting = artifacts.supporting?.documentSha256;
  return typeof summary === 'string' && HASH.test(summary)
    && typeof supporting === 'string' && HASH.test(supporting) && summary !== supporting;
}

// Bind the issuing identities and original archive grant as well as the
// selected hashes. A new signer cannot adopt a previously issued edition.
function publicationDigest(selection, output, policy, signer, archiveDestination) {
  return digest({ ...selection, ...output, projectId: policy.projectId, archiveKeySha256: policy.archiveKeySha256,
    ownerKeySha256: policy.ownerKeySha256, publicationKeySha256: digest(signer.export({ type: 'spki', format: 'der' })),
    archiveDestinationSha256: digest(archiveDestination) });
}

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
function createArchiveOwnerSummaryReader({ reportRunStore, workdrive, policy, ownerKey, readOwnerReview, verifySession, signal, publication,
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
  let published, originalDestination;
  if (publication !== undefined) {
    const { key, keySha256, read, output } = publication;
    if (typeof verifySession !== 'function' || typeof read !== 'function' || read === readOwnerReview
      || !(key instanceof crypto.KeyObject) || key.type !== 'public' || key.asymmetricKeyType !== 'ed25519'
      || digest(key.export({ format: 'der', type: 'spki' })) !== keySha256
      || [ownerKeySha256, archiveKeySha256].includes(keySha256)
      || !exact(output, 'documentSha256,generationKey,receiptSha256,status')
      || output.status !== 'internal_qa_summary_verified_not_for_delivery'
      || ![output.generationKey, output.documentSha256, output.receiptSha256].every(pin)) held();
    published = { key, read, output: structuredClone(output), recipientSha256: ownerSha256,
      proof: selection => publicationDigest(selection, published.output, reviewed, key, originalDestination),
      attemptKey: digest(PUBLICATION + '\0report-attempt-v1\0' + canonicalJson(identity)) };
  }
  async function approval(stage, budget) {
    // An upload approval covers neither this later session nor the output.
    // Verify the completed publication first, then reauthenticate the owner.
    const release = published && await readSignedReview(PUBLISHED_PICKUP, stage, published.read, published.key, budget, now);
    const facts = await readSignedReview(PICKUP, stage, readOwnerReview, ownerKey, budget, now);
    if (!exact(facts.approval, 'destination,identitySha256,manifestSha256,ownerSha256,projectId,purpose,role')) held();
    const { destination, ...selection } = facts.approval;
    if (canonicalJson(selection) !== canonicalJson(expected) || destination?.clientId !== identity.clientId
      || destination.environment !== 'development' || destination.company !== 'Sylvara'
      || destination.externalSharing !== false || destination.ownerReviewRequired !== true
      || !Number.isSafeInteger(destination.verifiedAt) || !Number.isSafeInteger(destination.expiresAt)
      || destination.deploymentId !== identity.deploymentId || destination.verifiedAt > facts.observedAt
      || destination.contractQualificationDigest !== workdriveContractDigest) held();
    if (!published) return destination;
    const { destination: target, output, ...selected } = release.approval;
    if (canonicalJson(output) !== canonicalJson(published.output)
      || canonicalJson(selected) !== canonicalJson({ purpose: PUBLISHED_PICKUP, projectId, role: 'summary',
        identitySha256: expected.identitySha256, manifestSha256, recipientSha256: ownerSha256 })
      || (originalDestination && canonicalJson(originalDestination) !== canonicalJson(destination))
      || target.clientId !== identity.clientId || target.deploymentId !== identity.deploymentId
      || target.parentId === destination.parentId || target.organizationId !== destination.organizationId
      || target.contractQualificationDigest !== workdriveContractDigest
      || !Number.isSafeInteger(target.verifiedAt) || target.verifiedAt > release.observedAt
      || !Number.isSafeInteger(target.expiresAt) || target.expiresAt > destination.expiresAt) held();
    originalDestination = destination;
    return target;
  }
  const read = storedReader({ reportRunStore, workdrive, now, timeoutMs },
    { identity, attemptKey, manifestSha256, approval, verifySession, published });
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

// Publication has a single PDF and a separate attempt. It has no ordinary
// delivery bundle. The original archive still owns the reviewed pair.
function publishedSummaryReference(archive, attempt, bundle) {
  const { published: { attemptKey, output, recipientSha256 }, identity, manifestSha256 } = archive;
  const { artifacts } = bundle.state.manifest;
  const selection = { recipientSha256, manifestSha256, reviewedSummarySha256: artifacts.summary.documentSha256,
    summarySourceKey: bundle.state.identity.artifacts.summary.sourceGenerationKey };
  if (attempt?.storageRevision !== REPORT_SUCCESSOR_REVISION || attempt.key !== attemptKey
    || attempt.state.kind !== 'report_attempt_v1' || attempt.state.phase !== 'verified'
    || canonicalJson(attempt.state.identity) !== canonicalJson(identity)
    || attempt.state.lastGenerationKey !== output.generationKey
    || attempt.state.publicationSha256 !== archive.published.proof(selection)
    || Object.values(artifacts).some(item => item.documentSha256 === output.documentSha256
      || item.generationKey === output.generationKey)) held();
  return { ...output, privateReceiptKey: digest('workdrive-draft-v1\0' + output.generationKey) };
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
  // Each successor read costs two queries. Publication repeats both
  // attempt reads and both approvals, with no extra WorkDrive requests.
  const published=archive?.published;
  const budget=createReportAttemptBudget({signal,timeoutMs,now:accessClock,limits:{...REPORT_ATTEMPT_MAXIMUMS,
   analytics_read:0,source_read:published?6:archive?3:0,checkpoint_write:0,workdrive_read:VERSION_READS,workdrive_write:0,
   report_run_read:published?16:archive?12:8,report_run_write:0}});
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
    ||!distinctReportDocuments(m.artifacts))held();
   let ref=m.artifacts[artifactRole],publicationAttempt;
   if(archive){
    if(bundle.key!==report.generationKey)held();
    checkArchiveBundle(bundle,b);
    if(published){
     publicationAttempt=await runs.get(published.attemptKey,options);active();
     ref=publishedSummaryReference(archive,publicationAttempt,bundle);
    }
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
    ||!r||r.status!==(published?'telnyx_internal_qa_summary_only':archive?'telnyx_private_review_archive_only':'draft_generated_owner_review_required_delivery_not_authorized')
    ||r.documentSha256!==ref.documentSha256||r.parentId!==i.parentId||digest(r)!==ref.receiptSha256)held();
   if(archive){
    const pdf=state.identity.artifacts.summary;
    if(draft.storageRevision!==REPORT_SUCCESSOR_REVISION||draft.key!==ref.privateReceiptKey
     ||i.scope?.environment!=='development'||i.scope.sourceRevision!==b.sourceRevision
     ||i.filename!=='free-test-'+ref.generationKey+'.pdf')held();
    if(published){
     const { sourceGenerationKey, rendererVersion, rendererQualificationDigest }=i;
     if(!HASH.test(sourceGenerationKey)||!HASH.test(rendererQualificationDigest)
      ||rendererQualificationDigest!==pdf.rendererQualificationDigest
      ||rendererVersion!==pdf.rendererVersion.replace('free-test-packet-v1.summary.', 'free-test-qa-summary-v1.')
      ||i.parentParentId!==binding.parentParentId
      ||digest('free-test-client-pdf-v2\0'+canonicalJson({sourceGenerationKey,rendererVersion,rendererQualificationDigest}))!==ref.generationKey)held();
    }else if(!Object.keys(pdf).every(k=>i[k]===pdf[k]))held();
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
   async function verifyVersion(){
    const versions=await workdrive.listVersions(r.resourceId,options);active();
    // A conflicting row can claim either selector. Compare text for collisions
    // without rounding large IDs or removing decimal zeros from version numbers.
    const candidates=Array.isArray(versions)?versions.filter(v=>String(v.versionId)===String(r.versionId)
     ||String(v.versionNumber)===String(r.versionNumber)):[];
    const [selected]=candidates;
    if(candidates.length!==1||selected.resourceId!==r.resourceId||selected.versionId!==r.versionId
     ||selected.versionNumber!==r.versionNumber||selected.sizeBytes!==i.byteLength)held();
   }
   await verifyVersion();active();
   if(archive&&canonicalJson(await archive.approval('download',budget))!==canonicalJson(binding))held();
   active();
   const downloaded=await workdrive.downloadVersion(r.resourceId,{versionId:r.versionId,versionNumber:r.versionNumber},options);active();
   if(!Buffer.isBuffer(downloaded)||downloaded.length!==i.byteLength)held();
   // Hash a private copy before awaiting the final metadata and approval reads.
   const bytes=Buffer.from(downloaded);
   if(bytes.subarray(0,5).toString()!=='%PDF-'||digest(bytes)!==ref.documentSha256)held();
   const after=await workdrive.getMetadata(r.resourceId,options);active();
   if(canonicalJson(meta)!==canonicalJson(after))held();
   const finalParent=await workdrive.getMetadata(binding.parentId,options);active();
   if(canonicalJson(parent)!==canonicalJson(finalParent))held();
   // WorkDrive downloads by number. Identical bytes cannot establish that
   // the number still names the approved immutable version.
   await verifyVersion();active();
   const freshBinding=archive?binding:await readDestinationBinding(i.scope,options);active();
   if(!validBinding(freshBinding)||canonicalJson(binding)!==canonicalJson(freshBinding))held();
   const finalDraft=await runs.get(ref.privateReceiptKey,options);active();
   const finalBundle=await runs.get(report.generationKey,options);active();
   if(canonicalJson(finalDraft)!==canonicalJson(draft)||canonicalJson(finalBundle)!==canonicalJson(bundle))held();
   if(archive){
    if(canonicalJson(await archive.approval('return',budget))!==canonicalJson(binding))held();
    active();
    // A rerun can claim this attempt while the owner approval is pending.
    const current=await runs.get(archive.attemptKey,options);active();
    if(canonicalJson(current)!==canonicalJson(attempt))held();
    if(published){
     const latest=await runs.get(published.attemptKey,options);active();
     if(canonicalJson(latest)!==canonicalJson(publicationAttempt))held();
    }
    // The authenticated response must recheck its user after the final
    // storage await, while the attempt and destination deadlines still apply.
    if(archive.verifySession){await archive.verifySession(budget.signal);active();}
   }
   active();
   return bytes;
  }catch{held();}finally{budget.close();}
 };
}
module.exports={createReportDeliveryStorageReader,createArchiveOwnerSummaryReader,readSignedReview,publicationDigest,distinctReportDocuments,
 ARCHIVE,PICKUP,PUBLICATION,VERSION_READS};
