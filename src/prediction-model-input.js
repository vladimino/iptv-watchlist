// AIR-833 (node P3 of ADR 0245, sections 5, 7, 14). The canonical model-input adapter of Predictions and the material basis.
//
// DORMANT: nothing in the Worker imports this module. The runner, the batch manifest and the queue builders still read the legacy film objects; P5 (planner), P6 (runner) and P10 (baseline) consume the
// contract below. It reads D1 only, never R2, programme, admission payload, watchlist, ratings, EPG or a model, writes nothing, and calls no network. It never runs on a GET path.
//
// Identity, redirects, the effective display title, the typed external ids and the resolved Person names come from the canonical reader (`readFilms` of src/canonical-read-model.js: owner evidence with its
// authority proof, reviewed and automatic precedence, redirect and conflict outcomes); nothing here re-implements that policy. This module adds only the addressed facts that reader does not carry (synopsis,
// poster, per-field provenance rows) and the material basis. It owns no metadata (AIR-769 / ADR 0244), assigns no basis role (`generated_with` is written by the version that was generated, `observed_baseline`
// by P10) and persists nothing.
//
// Coherence. The reads are separate statements, so a coherent record is proven, not assumed: the film revision token (canonical_revision, bumped in the same atomic batch as every canonical Film write) is read
// before the canonical read and after the last addressed read, and the authority marker is checked once more. A record is `stable` only if the token is equal at all three points. A moved token yields a typed
// `unknown` record (`revision_moved`) with no basis, never eligible as `generated_with` or `observed_baseline`; the caller retries. The token fences writers that bump canonical_revision, which every canonical
// Film writer does by contract; it is not a claim about a writer outside that contract, and names of credited Persons (display, not material) have their own Person revision which is not part of it.
import {sha256Hex,valueDigest,normalizeValue} from './film-metadata-provenance.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {database,failed,many,readAuthority} from './film-person-authority.js';
import {readFilms} from './canonical-read-model.js';

// ---- classification (ADR 0245 decision 7, verbatim; changing it needs an amendment) ------------------------------------------------------------------------------------------------------
export const MATERIAL_FIELDS=Object.freeze(['genres','year','runtime','synopsis','directors','actors','originalTitle']);
export const DISPLAY_ONLY_FIELDS=Object.freeze(['localizedTitle','poster','sourceUrls','searchAliases']);
export const PRIORITY_ONLY_FIELDS=Object.freeze(['availability','shows','lanes','watchlistMembership','epgPublication']);
export function classifyField(name){
 if(MATERIAL_FIELDS.includes(name))return 'material'; // including an owner-tier change of any of them
 if(DISPLAY_ONLY_FIELDS.includes(name))return 'display_only';
 if(PRIORITY_ONLY_FIELDS.includes(name))return 'priority_only';
 throw new Error('unclassified model input field: '+name); // a new field must be classified before it can reach the model input
}

// ---- the persisted basis: one lossless representation, the columns of film_prediction_basis (P1, migration 0062) ------------------------------------------------------------------------------
// `prediction_basis/v1`. year, runtime, synopsis and genres are the film_metadata_field.value_digest of the Film (SHA-256 of the canonical JSON text of the stored value) and are NULL when no field row
// binds the stored value; original_title is the raw text; credits_signature is `role:person_id` joined by '|' in (role, ordinal) order, exactly the SQL expression of P1. NULL means "no recorded fact": it is
// ambiguous between absent and unknown by itself, so a NULL is only ever compared as written in `compareBasis` below, never read as "equal" by default. No SHA is computed in SQL.
export const PERSISTED_BASIS_CONTRACT='prediction_basis/v1';
const COLUMN_OF=Object.freeze({year:'yearDigest',runtime:'runtimeDigest',synopsis:'synopsisDigest',genres:'genresDigest'});
const SCALAR=Object.freeze(['year','runtime','synopsis','genres']);
export const BASIS_FIELDS=Object.freeze([...SCALAR,'originalTitle','credits']);

// ---- field-by-field source mapping (ADR 0245 decision 5: "states per field which canonical source supplies it and what a missing field means") ---------------------------------------------
// state of a field in a record:  present | missing (read, empty; NOT proof that the fact does not exist) | partial (credits only: some credited people have no usable name) | unknown (not readable, in conflict or contradicted)
// proof of a basis field:        bound (a field row binds the stored value) | unproven (a value is stored and no field row binds it) | missing | raw (original title, compared as text) | signature (credits) | unknown
// `explicit_absent` (proven absence) is not produced: no canonical source records it today (gap G1), and the adapter never infers it from an empty value.
export const FIELD_SOURCES=Object.freeze({
 originalTitle:{shape:'original',material:true,source:'film.original_title via readFilms',provenance:null,basis:'raw text (original_title)',missing:'NULL or blank',coverage:'film row only; no provenance row or change time (gap G2)'},
 year:{shape:'year',material:true,source:'film_metadata.year via readFilms',provenance:'film_metadata_field(year)',basis:'year_digest = field row value_digest when bound, else NULL (unproven)',missing:'no film_metadata row or NULL',coverage:'bound when metadata provenance is enforced'},
 runtime:{shape:'runtime',material:true,source:'film_metadata.runtime via readFilms',provenance:'film_metadata_field(runtime)',basis:'runtime_digest, as year',missing:'no film_metadata row or NULL',coverage:'as year'},
 synopsis:{shape:'synopsis',material:true,source:'film_metadata.synopsis (addressed read)',provenance:'film_metadata_field(synopsis)',basis:'synopsis_digest, as year',missing:'no film_metadata row, NULL or blank',coverage:'as year; the language of the synopsis is provenance, not basis'},
 genres:{shape:'genres',material:true,source:'film_metadata.genres_json via readFilms',provenance:'film_metadata_field(genres)',basis:'genres_digest, as year',missing:'no film_metadata row or an empty array',coverage:'as year'},
 directors:{shape:'directors',material:true,source:'film_person_credit (role director) via readFilms; names are the resolved canonical Person name',provenance:null,basis:'credits_signature over all credit rows (identity is person_id)',missing:'no director credit rows (identity) / no usable name (usable coverage)',coverage:'identity evidence and usable-name coverage are reported separately (gap G3: no credit change time)'},
 actors:{shape:'actors',material:true,source:'film_person_credit (role actor) via readFilms',provenance:null,basis:'credits_signature, as directors',missing:'as directors',coverage:'as directors'},
 localizedTitle:{shape:'title',material:false,source:'effective localization of readFilms (owner evidence, reviewed, automatic), else the original title',provenance:null,basis:null,missing:'no usable localization and no original title; an owner conflict is `unknown` (title_conflict)',coverage:'presentation: never in the basis'},
 poster:{shape:null,material:false,source:'film_metadata.poster (addressed read)',provenance:'film_metadata_field(poster)',basis:null,missing:'not part of the model input shape',coverage:'presentation: not in the shape, never in the basis'},
 sourceUrls:{shape:'letterboxdUri,tmdbUri',material:false,source:'film_metadata.url (https://letterboxd.com/ only) and the typed TMDB external id of readFilms',provenance:'film_metadata_field(url)',basis:null,missing:'no URL / no trusted TMDB claim; a conflicting claim is `unknown` (external_id_conflict)',coverage:'navigation: never in the basis'},
 searchAliases:{shape:null,material:false,source:'not read',provenance:null,basis:null,missing:'not part of the model input shape',coverage:'never read, never in the basis'},
});
// Known gaps recorded for the Enrichment owner (AIR-769) and the cutover (X2). None is closed by inventing a permanent projection here.
export const KNOWN_GAPS=Object.freeze([
 {id:'G1',text:'No canonical source records proven absence of a metadata field or of credits; an empty value is reported as `missing`, never as `explicit_absent`.'},
 {id:'G2',text:'film.original_title has no film_metadata_field row: its basis is the raw text, and it has no recorded change time or tier.'},
 {id:'G3',text:'Credits have no per-Film credit version or change time (film_metadata.people_version is a format stamp); the signature is computed from the credit rows of one canonical read.'},
 {id:'G4',text:'film_metadata_field covers year, runtime, synopsis, poster, url and genres only and exists only when migration 0049 is applied; without a row binding the stored value the field is `unproven`, its digest NULL, and a comparison against it is `unknown`, never `same`.'},
 {id:'G5',text:'The persisted representation follows P1 (#1286) as written. Two points need P1 to confirm or amend: NULL does not distinguish absent from unknown (compareBasis never reads NULL as equal to a present value), and the contract has no version column (PERSISTED_BASIS_CONTRACT names it).'},
]);

export const FILM_CHUNK=50;               // films per canonical read: an engineering batch size inside CANONICAL_READ_MAX_IDS, never a limit
const text=value=>typeof value==='string'&&value.trim()!==''?value:null;
const uniq=list=>[...new Set(list)];

// ---- pure builder -----------------------------------------------------------------------------------------------------------------------------------------------------------------------
// snapshot: {filmId, view:{originalTitle}|null, metadata:{year,runtime,synopsis,poster,url,genres,peopleVersion}|null, fieldRows:{[field]:{valueDigest,tier,source,observedAt,updatedAt}}|null,
//            credits:[{personId,role,ordinal,name,nameReason}]|null (null: not readable), title:{value,state,reason}, tmdb:{state:'present'|'missing'|'conflict',id}, unreadable:[names]}
export function buildModelInput(snapshot){
 const {filmId}=snapshot,unreadable=new Set(snapshot.unreadable||[]);
 if(!snapshot.view)return {filmId,filmFound:false,state:'not_found',reason:'film_not_found',stable:true,modelMetadata:null,fields:{},coverage:null,basis:null,modelInputDigest:null};
 const metadata=snapshot.metadata,rows=snapshot.fieldRows,fields={};
 const scalar=name=>{
  const raw=name==='synopsis'?metadata?.synopsis:metadata?.[name],row=rows?rows[name]:null,source=FIELD_SOURCES[name].source;
  if(unreadable.has(name))return fields[name]={state:'unknown',proof:'unknown',value:null,digest:null,reason:'read_failed',source};
  const stored=normalizeValue(name,raw);
  if(row&&stored===null)return fields[name]={state:'unknown',proof:'unknown',value:null,digest:null,reason:'provenance_mismatch',source};
  if(stored===null)return fields[name]={state:'missing',proof:'missing',value:null,digest:null,reason:metadata?'empty':'no_metadata_row',source};
  const computed=valueDigest(stored);
  if(row&&row.valueDigest!==computed)return fields[name]={state:'unknown',proof:'unknown',value:stored,digest:null,computedDigest:computed,reason:'provenance_mismatch',source,tier:row.tier??null};
  // a bound row: the digest is the persisted one; no row: the value is present and unproven (digest NULL, the computed digest is a diagnostic only)
  return fields[name]=row?{state:'present',proof:'bound',value:stored,digest:row.valueDigest,source,tier:row.tier??null,observedAt:row.observedAt??null,updatedAt:row.updatedAt??null}:{state:'present',proof:'unproven',value:stored,digest:null,computedDigest:computed,source};
 };
 for(const name of SCALAR)scalar(name);
 const original=text(snapshot.view.originalTitle);
 fields.originalTitle=unreadable.has('originalTitle')?{state:'unknown',proof:'unknown',value:null,reason:'read_failed',source:FIELD_SOURCES.originalTitle.source}:original===null?{state:'missing',proof:'missing',value:null,reason:'empty',source:FIELD_SOURCES.originalTitle.source}:{state:'present',proof:'raw',value:snapshot.view.originalTitle,source:FIELD_SOURCES.originalTitle.source};

 // credits: identity evidence (what the basis fingerprints) and usable-name coverage (what the model can be given) are two different facts
 const credits=snapshot.credits,named={directors:[],actors:[]},unnamed={directors:0,actors:0},conflicts={directors:0,actors:0};
 let signature=null;
 const identity={directors:0,actors:0};
 if(credits&&!unreadable.has('credits')){
  const ordered=[...credits].sort((a,b)=>(a.role<b.role?-1:a.role>b.role?1:0)||a.ordinal-b.ordinal);
  signature=ordered.length?ordered.map(c=>c.role+':'+c.personId).join('|'):null;
  for(const c of [...credits].sort((a,b)=>a.ordinal-b.ordinal)){
   const key=c.role==='director'?'directors':'actors';
   identity[key]++;
   const name=text(c.name);
   if(name)named[key].push(name);else{unnamed[key]++;if(c.nameReason==='name_conflict')conflicts[key]++;}
  }
 }
 const creditsField=(key)=>{
  const source=FIELD_SOURCES[key].source;
  if(!credits||unreadable.has('credits'))return fields[key]={state:'unknown',proof:'unknown',value:[],reason:'read_failed',source,identityCount:null,usable:null};
  const usable={named:named[key].length,unnamed:unnamed[key],nameConflicts:conflicts[key]};
  const state=identity[key]===0?'missing':'present';
  return fields[key]={state,proof:identity[key]===0?'missing':'signature',value:named[key],reason:identity[key]===0?'no_credits':null,source,identityCount:identity[key],usable};
 };
 creditsField('directors');creditsField('actors');

 const tmdbUri=snapshot.tmdb.state==='present'?'https://www.themoviedb.org/movie/'+snapshot.tmdb.id:null;
 const url=text(metadata?.url),letterboxdUri=url&&url.startsWith('https://letterboxd.com/')?url:null;
 const title=snapshot.title.state==='unknown'?null:(text(snapshot.title.value)??original);
 const modelMetadata={
  id:filmId,letterboxdUri,tmdbUri,title,original:original?snapshot.view.originalTitle:null,
  year:fields.year.value??null,genres:fields.genres.value??[],synopsis:fields.synopsis.value??null,
  directors:fields.directors.value,actors:fields.actors.value,runtime:fields.runtime.value??null,
 };

 // usable coverage of EVERY field of the shape (X2 reads this; it is not production coverage by itself): typed state and the reason
 const usableOf=key=>{
  const f=fields[key];
  if(f.state==='unknown')return {state:'unknown',reason:f.reason};
  if(f.identityCount===0)return {state:'missing',reason:'no_credits'};
  if(f.usable.named===0)return {state:'missing',reason:f.usable.nameConflicts?'name_conflict':'no_usable_name'};
  if(f.usable.unnamed>0)return {state:'partial',reason:f.usable.nameConflicts?'name_conflict':'some_names_unusable',named:f.usable.named,unnamed:f.usable.unnamed};
  return {state:'present',reason:null};
 };
 const model={
  id:{state:'present',reason:null},
  title:snapshot.title.state==='unknown'?{state:'unknown',reason:snapshot.title.reason}:title?{state:'present',reason:snapshot.title.value?null:'original_fallback'}:{state:'missing',reason:'no_title'},
  original:{state:fields.originalTitle.state,reason:fields.originalTitle.reason??null},
  year:{state:fields.year.state,reason:fields.year.reason??null},genres:{state:fields.genres.state,reason:fields.genres.reason??null},
  synopsis:{state:fields.synopsis.state,reason:fields.synopsis.reason??null},runtime:{state:fields.runtime.state,reason:fields.runtime.reason??null},
  directors:usableOf('directors'),actors:usableOf('actors'),
  letterboxdUri:letterboxdUri?{state:'present',reason:null}:{state:'missing',reason:url?'url_not_letterboxd':'no_url'},
  tmdbUri:snapshot.tmdb.state==='present'?{state:'present',reason:null}:snapshot.tmdb.state==='conflict'?{state:'unknown',reason:'external_id_conflict'}:{state:'missing',reason:'no_tmdb_claim'},
 };
 const coverage={
  material:{total:MATERIAL_FIELDS.length,present:MATERIAL_FIELDS.filter(n=>fields[n].state==='present').length,missing:MATERIAL_FIELDS.filter(n=>fields[n].state==='missing'),unknown:MATERIAL_FIELDS.filter(n=>fields[n].state==='unknown')},
  identity:{directors:identity.directors,actors:identity.actors,peopleVersion:Number.isInteger(metadata?.peopleVersion)?metadata.peopleVersion:null},
  model,
  provenance:Object.fromEntries(SCALAR.map(n=>[n,fields[n].proof])),
  gaps:KNOWN_GAPS.map(g=>g.id),
 };
 const basis={
  contract:PERSISTED_BASIS_CONTRACT,
  yearDigest:fields.year.digest??null,runtimeDigest:fields.runtime.digest??null,synopsisDigest:fields.synopsis.digest??null,genresDigest:fields.genres.digest??null,
  originalTitle:fields.originalTitle.state==='present'?fields.originalTitle.value:null,creditsSignature:signature,
  // how each persisted column was obtained; never persisted, it is what keeps NULL from being read as equal
  proof:{year:fields.year.proof,runtime:fields.runtime.proof,synopsis:fields.synopsis.proof,genres:fields.genres.proof,originalTitle:fields.originalTitle.proof,credits:!credits||unreadable.has('credits')?'unknown':signature===null?'missing':'signature'},
 };
 return {
  filmId,filmFound:true,state:'ready',reason:null,stable:true,metadataRowPresent:!!metadata,modelMetadata,fields,coverage,basis,
  // the batch-level input check (decision 7 level 1): everything the model is shown, display title included. It is NOT the committed-freshness key: that is the persisted basis.
  modelInputDigest:sha256Hex(canonicalJson(modelMetadata)),
 };
}
// The material part of the shape (what the model knows about the work, without presentation fields and without the id).
export const materialShapeOf=m=>({original:m.original,year:m.year,genres:m.genres,synopsis:m.synopsis,directors:m.directors,actors:m.actors,runtime:m.runtime});

// The columns P2 and P10 write: exactly film_prediction_basis, nothing derived. Only a stable, ready record has one.
export function persistedBasisOf(record){
 if(!record||record.state!=='ready'||record.stable!==true||!record.basis)return null;
 const {yearDigest,runtimeDigest,synopsisDigest,genresDigest,originalTitle,creditsSignature}=record.basis;
 return {contract:PERSISTED_BASIS_CONTRACT,yearDigest,runtimeDigest,synopsisDigest,genresDigest,originalTitle,creditsSignature};
}
// A record may be recorded as `generated_with` or `observed_baseline` only if its read was coherent. P2 and P10 call this before they write.
export function assertCommittable(record){
 if(!record||record.state!=='ready'||record.stable!==true||!record.basis)throw failed('prediction_model_input_not_committable');
 return persistedBasisOf(record);
}

// ---- comparison (pure; the indexed comparison of decision 7) -------------------------------------------------------------------------------------------------------------------------------
// stored: the persisted columns of a basis (any role) or null (a legacy version without one). current: a record of buildModelInput / readModelInputs. Returns status `same`, `changed` or `unknown`.
// Per field, the explicit table (a NULL is never read as "equal" unless the current side proves the fact is absent):
//   current unknown                         -> unknown
//   current present, no bound row (unproven)-> unknown   (nothing proves the value equals the one generated with)
//   current missing  & stored NULL          -> same;  current missing & stored value -> changed
//   current bound    & stored NULL          -> unknown (the stored basis recorded no proof);  both digests -> same / changed
//   original title: both NULL same; otherwise raw text equal same, different changed
//   credits: both signatures equal same, different changed; current missing & stored NULL same; current present & stored NULL unknown
// `unknown` is never fresh-by-claim and never stale-by-claim: a selection predicate keeps it as possibly needing work. A proven change stands even where another field is unknown. The role of the stored basis
// does not change the comparison, so a later change is detected against an `observed_baseline` exactly as against `generated_with`.
export function compareBasis(stored,current){
 const all=()=>[...BASIS_FIELDS];
 if(!current||!current.basis||current.state!=='ready'||current.stable!==true)return {status:'unknown',changed:[],unknown:all(),reason:current&&current.state==='unknown'?current.reason:'current_unavailable'};
 if(!stored||typeof stored!=='object'||(stored.contract!==undefined&&stored.contract!==PERSISTED_BASIS_CONTRACT))return {status:'unknown',changed:[],unknown:all(),reason:stored?'basis_contract_differs':'no_recorded_basis'};
 const changed=[],unknown=[],b=current.basis;
 const same=(a,c)=>(a??null)===(c??null);
 for(const name of SCALAR){
  const proof=b.proof[name],column=COLUMN_OF[name],was=stored[column]??null,now=b[column]??null;
  if(proof==='unknown'||proof==='unproven')unknown.push(name);
  else if(proof==='missing'){if(was===null)continue;changed.push(name);}
  else if(was===null)unknown.push(name);
  else if(!same(was,now))changed.push(name);
 }
 if(b.proof.originalTitle==='unknown')unknown.push('originalTitle');
 else if(!same(stored.originalTitle,b.originalTitle))changed.push('originalTitle');
 if(b.proof.credits==='unknown')unknown.push('credits');
 else if(b.proof.credits==='missing'){if((stored.creditsSignature??null)!==null)changed.push('credits');}
 else if((stored.creditsSignature??null)===null)unknown.push('credits');
 else if(!same(stored.creditsSignature,b.creditsSignature))changed.push('credits');
 return {status:changed.length?'changed':unknown.length?'unknown':'same',changed,unknown,reason:null};
}

// ---- reader (bounded, indexed, by film.id; D1 only) ---------------------------------------------------------------------------------------------------------------------------------------
const META_SQL='SELECT film_id,synopsis,poster,people_version FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
const FIELD_SQL='SELECT film_id,field,tier,source,value_digest,observed_at,updated_at FROM film_metadata_field WHERE film_id IN (SELECT value FROM json_each(?))';
const REVISION_SQL="SELECT id,revision FROM canonical_revision WHERE kind='film' AND id IN (SELECT value FROM json_each(?))";
// The addressed statements of this module, for tests that prove which tables it reads and that every one is an indexed read by film.id. The canonical facts come from readFilms.
export const READ_STATEMENTS=Object.freeze({metadata:META_SQL,fieldRows:FIELD_SQL,revision:REVISION_SQL});
const noTable=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));
const GATE_ERRORS=new Set(['film_person_generation_moved','canonical_read_not_authoritative','film_person_held','film_person_unavailable','canonical_read_invalid','canonical_read_bounded','canonical_read_owner_unavailable','canonical_read_owner_fanin']);

const unknownRecord=(filmId,reason,error)=>({filmId,filmFound:true,state:'unknown',reason,stable:false,modelMetadata:null,fields:{},coverage:null,basis:null,modelInputDigest:null,...(error?{error:error.code||String(error.message)}:{})});
const refusedRecord=(filmId,reason,extra={})=>({filmId,filmFound:true,state:'refused',reason,stable:true,modelMetadata:null,fields:{},coverage:null,basis:null,modelInputDigest:null,...extra});

async function readChunk(env,db,chunk){
 const bind=JSON.stringify(chunk),revisionOf=rows=>new Map(rows.map(row=>[row.id,Number(row.revision)]));
 const before=revisionOf(await many(db,REVISION_SQL,[bind]));
 const canonical=await readFilms(env,chunk);
 const direct=chunk.filter(id=>{const item=canonical.items.get(id);return item&&!item.state&&!item.redirect;});
 const dbind=JSON.stringify(direct);
 let provenanceSchema=true;
 const meta=direct.length?await many(db,META_SQL,[dbind]):[];
 const fieldRows=direct.length?await many(db,FIELD_SQL,[dbind]).catch(error=>{if(noTable(error)){provenanceSchema=false;return [];}throw error;}):[];
 const after=revisionOf(await many(db,REVISION_SQL,[bind]));
 // the marker again, after the last addressed read: the canonical read checked it before ours
 const gate=await readAuthority(env);
 if(gate.state!=='open'||gate.generation!==canonical.generation)throw failed('film_person_generation_moved');
 const metaBy=new Map(meta.map(row=>[row.film_id,row])),fieldBy=new Map();
 for(const row of fieldRows){if(!fieldBy.has(row.film_id))fieldBy.set(row.film_id,{});fieldBy.get(row.film_id)[row.field]={valueDigest:row.value_digest,tier:row.tier,source:row.source,observedAt:row.observed_at,updatedAt:row.updated_at};}
 const out=new Map();
 for(const id of chunk){
  const item=canonical.items.get(id);
  if(!item){out.set(id,buildModelInput({filmId:id,view:null}));continue;}
  if(item.state){out.set(id,refusedRecord(id,'redirect_'+item.state,{chain:item.chain}));continue;}
  if(item.redirect){out.set(id,refusedRecord(id,'redirected',{to:item.redirect.to,chain:item.redirect.chain}));continue;}
  if(item.externalIds.some(claim=>claim.conflicting&&['tmdb','letterboxd'].includes(claim.scheme))){out.set(id,refusedRecord(id,'identity_conflict'));continue;}
  const token=[before.get(id)??0,item.revision,after.get(id)??0];
  if(token[0]!==token[1]||token[1]!==token[2]){out.set(id,unknownRecord(id,'revision_moved'));continue;}
  const row=metaBy.get(id),tmdbClaims=item.externalIds.filter(claim=>claim.scheme==='tmdb'&&claim.trusted&&!claim.conflicting);
  const title=item.title;
  const record=buildModelInput({
   filmId:id,view:{originalTitle:item.originalTitle},
   metadata:item.metadata?{year:item.metadata.year,runtime:item.metadata.runtime,genres:item.metadata.genres,url:item.metadata.url,synopsis:row?row.synopsis:null,poster:row?row.poster:null,peopleVersion:row?row.people_version:null}:null,
   fieldRows:provenanceSchema?(fieldBy.get(id)||{}):null,
   credits:item.credits.map(credit=>({personId:credit.personId,role:credit.role,ordinal:credit.ordinal,name:credit.name?.value??null,nameReason:credit.name?.tier==='owner_conflict'?'name_conflict':null})),
   title:title?.tier==='owner_conflict'?{value:null,state:'unknown',reason:'title_conflict'}:{value:title?.value??null,state:'ok'},
   tmdb:tmdbClaims.length===1&&/^[1-9]\d{0,11}$/.test(tmdbClaims[0].value)?{state:'present',id:tmdbClaims[0].value}:{state:'missing',id:null},
   unreadable:[],
  });
  record.revision=token[1];record.generation=canonical.generation;
  out.set(id,record);
 }
 return out;
}

// Returns a Map filmId -> record for every id asked. `env` is the Worker environment ({DB}) the canonical reader takes. A key that is not a film.id is refused whole
// (`prediction_model_input_invalid_id`: admission resolves historical keys first). A gate-level failure (marker not open or moved, owner evidence unavailable) refuses the call with its typed code. A read that fails
// for one Film is isolated: the chunk is read again Film by Film, the failing Film becomes `unknown` (`read_failed`, with its error code) and its neighbours are unaffected. There is no cap on credits, no truncation and no fallback to a
// whole document. States of a record: `ready`, `refused` (redirected, redirect cycle, conflicting identity), `unknown` (revision moved, read failed), `not_found`.
export async function readModelInputs(env,filmIds){
 const ids=uniq((filmIds||[]).map(String));
 for(const id of ids)if(!id.startsWith('film:'))throw failed('prediction_model_input_invalid_id');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const out=new Map();
 for(let at=0;at<ids.length;at+=FILM_CHUNK){
  const chunk=ids.slice(at,at+FILM_CHUNK);
  try{for(const [id,record] of await readChunk(env,db,chunk))out.set(id,record);}
  catch(error){
   if(GATE_ERRORS.has(error.code))throw error;
   if(chunk.length===1){out.set(chunk[0],unknownRecord(chunk[0],'read_failed',error));continue;}
   for(const id of chunk){
    try{for(const [key,record] of await readChunk(env,db,[id]))out.set(key,record);}
    catch(single){if(GATE_ERRORS.has(single.code))throw single;out.set(id,unknownRecord(id,'read_failed',single));}
   }
  }
 }
 return out;
}
