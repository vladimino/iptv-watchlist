// AIR-881 (review of PR 1387, scope guard): the new DIAGNOSTIC classes of the step-failure log must not change a recovery verdict. `workflowStepRecoverable` is compared, for raw and wrapped errors, with a verbatim copy of
// the main@7504cc3 classification (class list, transient set, hard codes, probe). Wording that the new diagnostic classes name (including text that was never classified before, such as `string or blob too big`) keeps
// the verdict it had. No Cloudflare, TMDB or production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// ---- verbatim from src/discovery-workflow.js at 7504cc3 ----
const OLD_CLASSES=[['network_connection_lost',/network connection lost/i],['timeout',/time(d)? ?out/i],['subrequest_limit',/subrequest/i],['statement_limit',/too many (sql )?statements|statement limit|statements in a batch/i],['limit_exceeded',/too many|exceed|limit/i],['overloaded',/overload|too busy|temporar/i],['d1_reset',/reset|restart|code was updated/i],['sql_error',/no such (table|column)|syntax error|constraint/i],['memory',/memory/i],['d1_error',/d1_|d1 |database/i]];
const OLD_CODES=new Set(['discovery_unavailable','discovery_fence','discovery_lease','discovery_conflict','discovery_bounded','discovery_not_authoritative','discovery_incomplete']);
const OLD_TRANSIENT=new Set(['network_connection_lost','timeout','limit_exceeded','subrequest_limit','statement_limit','overloaded','d1_reset']);
const OLD_HARD=new Set(['discovery_fence','discovery_incomplete','discovery_not_authoritative','discovery_conflict','discovery_lease','discovery_bounded']);
const oldClass=error=>{let text='';try{text=String(typeof error==='string'?error:error?.message??'');}catch{}if(OLD_CODES.has(text))return 'code';for(const [name,pattern] of OLD_CLASSES)if(pattern.test(text))return name;return text?'unclassified':'none';};
const oldCode=error=>{let code='';try{code=error&&typeof error==='object'?String(error.code??''):'';}catch{}return OLD_CODES.has(code)?code:(code?'other':null);};
function oldRecoverable(error,hint){
 const probe=value=>{
  if(!value||typeof value!=='object')return null;
  const code=oldCode(value);
  if(code&&OLD_HARD.has(code))return false;
  if(code==='discovery_unavailable')return true;
  return OLD_TRANSIENT.has(oldClass(value))?true:null;
 };
 try{const own=probe(error),cause=probe(error?.cause);if(own===false||cause===false)return false;if(own===true||cause===true)return true;return hint===true;}catch{return false;}
}

const context=vm.createContext({console:{log(){},error(){},warn(){}},Date,Promise,Map,Set,JSON,WeakSet});
for(const file of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/continuation.js','src/discovery-workflow.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace(/export \{[^}]+\};/g,'').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
const recoverable=(error,hint)=>vm.runInContext('workflowStepRecoverable',context)(error,hint);

const MESSAGES=[
 // wording the NEW diagnostic classes name: never classified before, or classified as limit_exceeded before
 'D1_ERROR: string or blob too big','D1_ERROR: SQL statement is too long','statement too long','sql statement too large',
 'D1 DB: result too large','D1_ERROR: D1 DB is overloaded. Too many requests queued.','response too big to return','exceeded the maximum response size','response size exceeded',
 'too many API requests by single worker invocation','D1_ERROR: too many SQL variables at offset 12','too many parameters','Too many bound parameters',
 // wording the old classes already named
 'too many SQL statements in a batch','network connection lost','The operation timed out','subrequest limit','D1 DB reset because its code was updated','overloaded','memory limit exceeded',
 'no such table: x','constraint failed','D1_ERROR: boom','plain','',
];
const SHAPES=[
 text=>new Error(text),
 text=>Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable',cause:new Error(text)}),
 text=>Object.assign(new Error('wrapped'),{cause:new Error(text)}),
 text=>Object.assign(new Error(text),{code:'discovery_fence'}),
 text=>Object.assign(new Error('x'),{code:'discovery_lease',cause:new Error(text)}),
 text=>Object.assign(new Error('x'),{code:'other_code',cause:Object.assign(new Error(text),{code:'discovery_bounded'})}),
 text=>text,
];
let checked=0,named=0;
for(const text of MESSAGES)for(const make of SHAPES)for(const hint of [undefined,false,true]){
 const expected=oldRecoverable(make(text),hint),actual=recoverable(make(text),hint);
 assert.equal(actual,expected,`recovery verdict unchanged for ${JSON.stringify(text)} / ${make(text)?.constructor?.name} / hint ${hint}`);
 checked++;
}
// The diagnostic class names the new wording, and only the diagnostic class does.
const diag=vm.runInContext('workflowFailureDiagnosticClass',context),plain=vm.runInContext('workflowFailureClass',context);
for(const [text,expected] of [['D1_ERROR: string or blob too big','sql_size_limit'],['statement too long','sql_size_limit'],['D1 DB: result too large','result_size_limit'],['too many API requests by single worker invocation','api_request_limit'],['too many SQL variables','bind_limit'],['D1_ERROR: D1 DB is overloaded. Too many requests queued.','provider_overloaded'],['too busy, too many requests','provider_overloaded']]){
 assert.equal(diag(new Error(text)),expected,text);
 assert.equal(plain(new Error(text)),oldClass(new Error(text)),'recovery class unchanged: '+text);
 named++;
}
// The previously unclassified wording stays non-transient for recovery; classifying it did not make it recoverable.
for(const text of ['D1_ERROR: string or blob too big','statement too long','D1 DB: result too large'])assert.equal(recoverable(new Error(text),false),false,'still not recoverable: '+text);
// AIR-952: the failure log keeps a fixed-vocabulary fingerprint of the original wording (error and each cause), never its text, and it changes no recovery verdict.
const tokens=vm.runInContext('workflowFailureTokens',context);
{
 const wrapped=new Error('discovery_unavailable',{cause:new Error('D1_ERROR: Worker exceeded CPU time limit for SELECT secret_col FROM film WHERE id=tt0111161')});
 const fingerprint=tokens(wrapped);
 assert.equal(JSON.stringify(fingerprint[0]),'[]','wrapper wording has no token');
 assert.equal(JSON.stringify(fingerprint[1]),JSON.stringify(['cpu','database','exceeded']),'cause wording is named by tokens');
 assert.ok(!JSON.stringify(fingerprint).match(/secret_col|tt0111161|SELECT/),'no text, SQL or identifier reaches the fingerprint');
 assert.equal(JSON.stringify(tokens('too many requests')),'[["requests","too_many"]]');
 assert.equal(JSON.stringify(tokens(null)),'[]');
 assert.equal(recoverable(wrapped,false),oldRecoverable(wrapped,false),'tokens do not change the recovery verdict');
}
// AIR-952: the log contract for a wrapped failure: the outer typed code is kept (`code`), the cause is named `provider_overloaded`, and the recovery verdict equals the old one.
{
 const wrapped=Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable',cause:new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.')});
 assert.equal(diag(wrapped),'code','the typed wrapper code is preserved');
 assert.equal(diag(wrapped.cause),'provider_overloaded','the cause is named by the diagnostic class');
 assert.equal(plain(wrapped.cause),'limit_exceeded','the recovery class of the cause is unchanged');
 assert.equal(recoverable(wrapped,false),oldRecoverable(wrapped,false),'recovery verdict unchanged');
}
console.log(JSON.stringify({checked,named}));
console.log('discovery recovery classification parity ok');
