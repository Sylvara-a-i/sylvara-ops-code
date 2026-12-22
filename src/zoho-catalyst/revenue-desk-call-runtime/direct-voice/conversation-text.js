'use strict';

const { types } = require('node:util');
const { containsObviousSensitiveData } = require('../functions/revenue_desk_call_gateway/lib/analysis');

// Restricted fictional QA only. A readable excerpt is not proof of anonymity,
// consent, completeness or permission to retain or disclose a conversation.
const withheld = '[details withheld]';
const maxBytes = 24000;

// Preserve ordinary plumbing exchanges by vocabulary, not by trying to
// recognize every possible name, correction, address or contact format.
const plumbing = new Set(`
  plumbing plumber repair repairs service appointment callback help issue problem emergency urgent safe
  water hot cold pressure heater tank tankless pipe pipes supply valve shutoff line main pump sump
  drain drains drainage sewer sewage clog clogged blockage blocked backup backing overflow overflowing
  leak leaks leaking leaked leaky drip drips dripping running flooding flooded burst broken broke frozen
  sink faucet tap toilet flush shower tub bathtub disposal dishwasher washer hose spigot fixture fixtures
  kitchen bathroom basement upstairs downstairs floor wall ceiling cabinet garage yard
`.trim().split(/\s+/));
const common = new Set(`
  a an the this that these those there here it its it's that's there's they they're them
  i we you our your my us me is are was were do does did has have had can could would should
  can't don't won't isn't doesn't not no yes please thank thanks sorry and or but if so
  what what's how when where which why much long often any all very just still now again only
  from at on in into by off up down out through of to for with around under underneath near behind
  need needs want request schedule fix check describe tell see hear get getting happening happens
  turn turned stop stopped start started come coming go going work working call back send
  slowly fast slow bad small big little lot everywhere today yesterday tonight morning evening right away
`.trim().split(/\s+/));

function display(turns) {
  // A name or street fragment can also be a plumbing word. After a contact
  // prompt, require an explicit return to the repair before showing details.
  let contact = false;
  return turns.map(text => {
    const phrase = text.toLowerCase().replaceAll('’', "'");
    if (/\p{Nd}|@|\b(?:name|spell|spelling|address|street|zip|email|phone|number|mobile|correction|actually)\b/u.test(phrase)) contact = true;
    if (/^(?:yes|no|okay|ok|thank you|thanks|yes please|no thanks)[.!?]?$/.test(phrase)) return text;
    if (!/^[a-z ,.!?'-]+$/.test(phrase) || /[a-z]\.[a-z]/.test(phrase)) return withheld;
    const words = phrase.match(/[a-z]+(?:'[a-z]+)*/g) || [];
    if (words.length < 2 || !words.some(word => plumbing.has(word))
      || words.some(word => !plumbing.has(word) && !common.has(word))) return withheld;
    if (contact && !/\b(?:leaks?|leaking|dripping|clogged|blocked|burst|broken|flooding|overflowing|backing|repair|problem)\b/.test(phrase)) return withheld;
    contact = false;
    return text;
  });
}

const restricted = new Set(`
  payment payments card cards debit credit cvv cvc bank banking routing account ssn tax debt insurance legal
  pin code codes combination key alarm login credential credentials password passcode secret otp confidential
  passport license government birth medical health diagnosis patient medication prescription hospital doctor
  child children kid kids minor biometric voiceprint fingerprint religion ethnicity disability gender race
  coordinates latitude longitude
`.trim().split(/\s+/));
const restrictedPhrases = [
  'password', 'passcode', 'securitycode', 'verificationcode', 'accesscode', 'gatecode', 'doorcode',
  'lockbox', 'keypad', 'socialsecurity', 'bankaccount', 'routingnumber', 'creditcard', 'debitcard',
  'dateofbirth', 'driverslicense', 'governmentid', 'stateid', 'donotrecord', 'dontrecord', 'stoprecording',
];

// Check both sides together and each speaker in isolation. A brief interjection
// must not conceal a split access instruction, credential or card disclosure.
function prohibited(parts) {
  const speech = parts.join(' ').toLowerCase();
  const compact = speech.replace(/[^a-z]/g, '');
  if (restrictedPhrases.some(term => compact.includes(term))) return true;
  // A refusal can precede an immediate hangup. Only suppress this QA copy.
  // Text never supplies a consent decision or a call-control command.
  if (/(?:donot|dont|stop|no)(?:the)?(?:transcrib|transcript)/.test(compact)
    || /(?:donot|dont)want(?:a|this|tobe|thistobe)(?:transcrib|transcript)/.test(compact)
    || /(?:donot|dont|no|nolonger|refuse|withdraw|revoke)(?:give)?(?:my)?consent/.test(compact)) return true;
  for (const stream of [speech, parts.join('').toLowerCase()]) {
    if (stream.split(/[^a-z]+/).some(word => restricted.has(word))) return true;
  }
  const numbers = speech.replace(/\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, '0')
    .replace(/\p{Nd}/gu, '0').replace(/[\s.,()+/–—-]/g, '');
  return /(?:^|[^0])0{13,19}(?!0)/.test(numbers)
    || containsObviousSensitiveData([speech.replace(/\p{Nd}/gu, '#')]);
}

function minimizeConversation(rows) {
  if (types.isProxy(rows) || !Array.isArray(rows) || rows.length < 1 || rows.length > 256) return null;
  const turns = [], caller = [], assistant = [];
  let bytes = 0, normalizedBytes = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = Object.getOwnPropertyDescriptor(rows, i)?.value;
    if (!row || typeof row !== 'object' || types.isProxy(row) || Reflect.ownKeys(row).length !== 2) return null;
    const speaker = Object.getOwnPropertyDescriptor(row, 'speaker')?.value;
    const raw = Object.getOwnPropertyDescriptor(row, 'text')?.value;
    if ((speaker !== 'caller' && speaker !== 'assistant') || typeof raw !== 'string' || raw.length > maxBytes) return null;
    bytes += Buffer.byteLength(raw);
    if (bytes > maxBytes || /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\uFFFD]/u.test(raw)) return null;
    const text = raw.normalize('NFKC').trim().replace(/ +/g, ' ');
    normalizedBytes += Buffer.byteLength(text);
    if (!text || normalizedBytes > maxBytes || containsObviousSensitiveData([text])) return null;
    turns.push(text);
    (speaker === 'caller' ? caller : assistant).push(text);
  }
  if ([turns, caller, assistant].some(prohibited)) return null;
  // Replacing a short turn can expand it. A stored projection must still
  // fit the same bound when independently screened again on readback.
  const result = display(turns);
  if (result.reduce((total, text) => total + Buffer.byteLength(text), 0) > maxBytes) return null;
  return Object.freeze(result);
}

module.exports = { minimizeConversation };
