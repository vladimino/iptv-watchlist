// AIR-833 (node P3 of ADR 0245, sections 5, 7, 14). The canonical model-input adapter of Predictions and the material basis.
//
// DORMANT: nothing in the Worker imports this module. The runner, the batch manifest and the queue builders still read the legacy film objects; P5 (planner), P6 (runner) and P10 (baseline) consume the
// contract below. It reads D1 only, never R2, programme, admission payload, watchlist, ratings, EPG or a model, writes nothing, and calls no network. It never runs on a GET path.
//
// Identity and the retirement ledger come from the catalog identity seam (catalogFilmIdentityProofs: the predicates of catalogFilmIdentityBridge and catalogStartedFilm, in bulk), redirects from resolveRedirects, the
// effective display title from displayTitles and Person names from displayPersonNames (src/canonical-read-model.js: owner evidence, reviewed and automatic precedence, owner_conflict). Nothing here re-implements that
// policy. This module adds only the addressed facts those do not carry (synopsis, poster, per-field provenance rows), the paged credits and the material basis. It owns no metadata (AIR-769 / ADR 0244), assigns no basis
// role (`generated_with` is written by the version that was generated, `observed_baseline` by P10) and persists nothing.
//
// Two guarantees, kept apart. (1) The MATERIAL basis (`stable`): the Film revision token (canonical_revision, bumped in the same atomic batch as every canonical Film write), the typed identity read-set (claims,
// redirect, retirement ledger) and the authority marker are read at the start and again after the last read; any movement yields a typed `unknown` (`revision_moved`, `identity_moved`) with no basis, never eligible as
// `generated_with` or `observed_baseline`. (2) The BATCH INPUT (`inputCoherent`, `modelInputDigest`): additionally the revisions of the credited Persons and the owner-review marker generation, because resolved names and the
// title are display, not material. A stable material basis is therefore not by itself a coherent batch input; `assertBatchInput` is the guard for the second. Writers outside the canonical writers are not fenced.
import {sha256Hex,valueDigest,normalizeValue} from './film-metadata-provenance.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {database,failed,many,readAuthority,readSource} from './film-person-authority.js';
import {CANONICAL_READ_CHUNK,displayPersonNames,displayTitles,resolveRedirects} from './canonical-read-model.js';
import {catalogFilmIdentityProofs} from './canonical-catalog-reader.js';
import {TITLE_SOURCE_ORDER,titleSourceValueBound} from './title-source-carrier.js';
import {synopsisDifferenceIsLanguageOnly} from './prediction-synopsis-change.js';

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

// ---- the persisted basis: the versioned, lossless per-fact representation of the P1 persisted basis (P1 #1286, installed by migration 0064) ----------
// Every material fact has a STATE (present | missing | unknown) and a value column that is NULL exactly when the state is not `present`, so NULL never stands for "equal". The four metadata facts carry the SHA-256 of the canonical
// JSON of the STORED value (`valueDigest`, computed here, never in SQL) and its SOURCE: `field_row` when it is film_metadata_field.value_digest of a row that binds the stored value, `value` when no provenance row exists (the digest
// is then computed from the stored value and asserts no authoritative provenance). The original title is stored raw. The credits are the v1 signature of film_person_credit (role:recordId joined by '|' in (role, ordinal) order) in both Person modes; canonical mode uses the merged legacyCompatibleCredits form and does not claim it is the only persistable form. people_version is a diagnostic. `basis_version` is the contract version: a stored row of another version compares `unknown`, never equal.
export const BASIS_VERSION=1;
const SCALAR=Object.freeze(['year','runtime','synopsis','genres']);
export const BASIS_FIELDS=Object.freeze([...SCALAR,'originalTitle','credits']);
// the columns of P1 persisted basis that carry the basis (the rest of the row is ownership, role and timestamps, written by P2 and P10)
export const BASIS_COLUMNS=Object.freeze(['basis_version',...SCALAR.flatMap(n=>[n+'_state',n+'_digest',n+'_digest_source']),'original_title_state','original_title','credits_state','credits_signature','credits_people_version']);

// ---- field-by-field source mapping (ADR 0245 decision 5: "states per field which canonical source supplies it and what a missing field means") ---------------------------------------------
// state of a field in a record:  present | missing (read, empty; NOT proof that the fact does not exist) | partial (credits only: some credited people have no usable name) | unknown (not readable, in conflict or contradicted)
// proof of a basis field:        bound (a field row binds the stored value: digest source field_row) | unproven (a value is stored, no row binds it: digest source value; or original title with no value-bound titleSource) | missing | attested (original title with value-bound titleSource matching the stored title and, for tmdb, the trusted anchor) | signature (credits) | unknown
// `explicit_absent` (proven absence) is not produced: no canonical source records it today (gap G1), and the adapter never infers it from an empty value.
// originalTitle material basis stays raw text (BASIS_VERSION 1); attested/unproven/unknown proof is diagnostic only and never changes compareBasis or modelInputDigest by itself (AIR-933). A malformed/mismatched proof keeps material state present.
export const FIELD_SOURCES=Object.freeze({
 originalTitle:{shape:'original',material:true,source:'film.original_title',provenance:'film_dimension.identity.provenance_json.titleSource (value-bound diagnostic; not material)',basis:'original_title_state and the raw text (original_title)',missing:'NULL or blank',coverage:'material text on the film row; value-bound titleSource is diagnostic proof only (AIR-933 G2); legacy {source,at} is unproven'},
 year:{shape:'year',material:true,source:'film_metadata.year',provenance:'film_metadata_field(year)',basis:'year_state, year_digest (digest of the stored value) and year_digest_source (field_row when a row binds it, else value)',missing:'no film_metadata row or NULL',coverage:'bound when metadata provenance is enforced'},
 runtime:{shape:'runtime',material:true,source:'film_metadata.runtime',provenance:'film_metadata_field(runtime)',basis:'runtime_state/_digest/_digest_source, as year',missing:'no film_metadata row or NULL',coverage:'as year'},
 synopsis:{shape:'synopsis',material:true,source:'film_metadata.synopsis (addressed read)',provenance:'film_metadata_field(synopsis)',basis:'synopsis_state/_digest/_digest_source, as year',missing:'no film_metadata row, NULL or blank',coverage:'as year; the language of the synopsis is provenance, not basis'},
 genres:{shape:'genres',material:true,source:'film_metadata.genres_json',provenance:'film_metadata_field(genres)',basis:'genres_state/_digest/_digest_source, as year',missing:'no film_metadata row or an empty array',coverage:'as year'},
 directors:{shape:'directors',material:true,source:'Person mode legacy: film_person_credit (role director), paged by (role, ordinal); canonical: film_person_credit_record projected to one holder per role. Names are the resolved Person name of the current reader',provenance:null,basis:'credits_state and credits_signature: v1 role:recordId tokens of film_person_credit in both modes (legacyCompatibleCredits in canonical mode)',missing:'no director credit rows (identity) / no usable name (usable coverage)',coverage:'identity evidence and usable-name coverage are reported separately (gap G3: no credit change time)'},
 actors:{shape:'actors',material:true,source:'as directors, role actor',provenance:null,basis:'credits_signature, as directors',missing:'as directors',coverage:'as directors'},
 localizedTitle:{shape:'title',material:false,source:'effective localization of the canonical reader (owner evidence, reviewed, automatic), else the original title',provenance:null,basis:null,missing:'no usable localization and no original title; an owner conflict is `unknown` (title_conflict)',coverage:'presentation: never in the basis'},
 poster:{shape:null,material:false,source:'film_metadata.poster (addressed read)',provenance:'film_metadata_field(poster)',basis:null,missing:'not part of the model input shape',coverage:'presentation: not in the shape, never in the basis'},
 sourceUrls:{shape:'letterboxdUri,tmdbUri',material:false,source:'film_metadata.url (https://letterboxd.com/ only) and the typed TMDB external id of the canonical reader',provenance:'film_metadata_field(url)',basis:null,missing:'no URL / no trusted TMDB claim; a conflicting claim is `unknown` (external_id_conflict)',coverage:'navigation: never in the basis'},
 searchAliases:{shape:null,material:false,source:'not read',provenance:null,basis:null,missing:'not part of the model input shape',coverage:'never read, never in the basis'},
});
// Known gaps recorded for the Enrichment owner (AIR-769) and the cutover (X2). None is closed by inventing a permanent projection here.
export const KNOWN_GAPS=Object.freeze([
 {id:'G1',text:'No canonical source records proven absence of a metadata field or of credits; an empty value is reported as `missing`, never as `explicit_absent`.'},
 {id:'G2',text:'film.original_title has no film_metadata_field row: its material basis remains the raw text (no change time or tier). Catalog Enrichment core now attests a verified TMDB original_title through writeFilmFacts (source=tmdb, value-bound titleSource with field/value/trusted tmdb anchor; AIR-933). P3 reads titleSource as diagnostic proof (attested | unproven | missing | unknown) without changing basis_version or modelMetadata.original; legacy rank-only titleSource=tmdb stays unproven. film_dimension is expected storage: schema-absent or failed titleSource read is diagnostic unknown (provenance_unreadable), not unproven. X2 residual population of already-processed Films remains a separate observation under a later GO.'},
 {id:'G3',text:'Credits have no per-Film credit version or change time (film_metadata.people_version is a format stamp); the signature is computed from the credit rows of one canonical read.'},
 {id:'G4',text:'film_metadata_field covers year, runtime, synopsis, poster, url and genres only and exists only when migration 0049 is applied; without a row binding the stored value the digest is computed from the stored value (source `value`) and asserts no authoritative provenance.'},
 {id:'G5',text:'Display coherence. The material basis is fenced by the Film revision, the typed identity read-set and the marker. The display parts of a model input (resolved Person names and title) are fenced by the credited Persons\' revisions and the owner-review marker generation (`inputCoherent`); a writer outside the canonical writers is not fenced.'},
 {id:'G6',text:'Credit rows carry no source or completeness, but Catalog Enrichment persists the complete expected credits plan (catalog_enrichment_state chunk rows: expected_json digest, total and items, with epoch and superseded slots). This adapter does not consume that witness, so a cast bounded by a legacy path reads `present` like a complete one, and its later completion is a material credits change (AIR-897 X2). The AIR-817 production census is O2 with gaps, not pair-parity PASS; X2 does not add a second census or a P3 reader of the plan.'},
 {id:'G7',text:'The typed settlement of Catalog Enrichment (catalog_enrichment_state: complete, complete_with_gaps, not_applicable and their reasons) is not an input of this adapter, so a Film whose parts settled with nothing to store reads `missing`, the same as a Film never enriched (refines G1; AIR-897 X2). D6 delivered the Enrichment writer path; consuming settlement remains Enrichment/P5/P11, not a duplicate D6/D8b implementation.'},
]);

// AIR-897 X2: canonical source coverage of every legacy modelMetadata shape key. Population counts live in evidence, not here.
// Disposition is of the SOURCE contract (addressed canonical reader, typed missing/unknown, no whole-document fallback). A gap names the Enrichment card that already owns the remaining fact; this module must not invent it.
export const MODEL_METADATA_SHAPE=Object.freeze(['id','letterboxdUri','tmdbUri','title','original','year','genres','synopsis','directors','actors','runtime']);
export const WHOLE_DOCUMENT_FALLBACKS=Object.freeze(['programme.json','watchlist.json','admission payload']);
export const X2_NOT_CONSUMED=Object.freeze(['catalog_enrichment_state']);
const coverageRow=row=>Object.freeze(row);
const SCALAR_COVERAGE={material:true,writers:'Enrichment core (TMDB, Letterboxd) and canonical metadata writers (film_metadata + film_metadata_field); D6 is the delivered catch-up of that path',states:Object.freeze(['present','missing','unknown']),proof:'bound when a field row binds the stored value; else unproven (digest source value); unknown on provenance_mismatch',digest:'SHA-256 of the canonical JSON of the stored value',reader:'pass',disposition:'pass',enrichmentGap:null};
export const FIELD_COVERAGE=Object.freeze({
 id:coverageRow({shape:'id',material:false,source:'film.id via catalogFilmIdentityProofs and resolveRedirects',writers:'one-Film admission (ADR 0241)',states:['present','redirected','redirect_cycle','identity_conflict','retired'],proof:null,digest:null,reader:'pass',disposition:'pass',enrichmentGap:null}),
 title:coverageRow({shape:'title',material:false,source:'displayTitles (owner, reviewed, automatic), else the original title',writers:'localization sources, owner review',states:['present','original_fallback','missing','unknown'],proof:null,digest:null,reader:'pass',disposition:'pass',enrichmentGap:null}),
 original:coverageRow({shape:'original',material:true,source:'film.original_title; diagnostic titleSource on film_dimension.identity (AIR-933)',writers:'admission fill-only; ranked canonical Film writer; Enrichment core writeFilmFacts with value-bound titleSource (AIR-933)',states:['present','missing','unknown'],proof:'attested|unproven|missing|unknown (diagnostic; BASIS_VERSION 1; never compareBasis)',digest:null,reader:'pass',disposition:'gap',enrichmentGap:'G2 residual already-processed Films remain AIR-933, separately authorized re-arm; not a second P3 writer'}),
 year:coverageRow({shape:'year',source:'film_metadata.year + film_metadata_field(year)',...SCALAR_COVERAGE}),
 runtime:coverageRow({shape:'runtime',source:'film_metadata.runtime + film_metadata_field(runtime)',...SCALAR_COVERAGE}),
 synopsis:coverageRow({shape:'synopsis',source:'film_metadata.synopsis (addressed) + film_metadata_field(synopsis)',...SCALAR_COVERAGE}),
 genres:coverageRow({shape:'genres',source:'film_metadata.genres_json + film_metadata_field(genres); empty array is missing',...SCALAR_COVERAGE}),
 directors:coverageRow({shape:'directors',material:true,source:'Person mode legacy: film_person_credit role director, paged by (role, ordinal); canonical: film_person_credit_record projected to one holder per role. Names from displayPersonNames',writers:'Enrichment credits part (expected_json plan) and additive creditStatements; EPG peopleOf remains a producer path until AIR-817 retirement',states:['present','missing','unknown','partial'],proof:'signature of identity; usable-name coverage is separate',digest:'credits_signature v1 role:recordId',reader:'pass',disposition:'gap',enrichmentGap:'G6/G7: P3 does not consume the Enrichment completeness witness; AIR-817 O2 is with gaps, not pair-parity PASS. Do not duplicate D8b'}),
 actors:coverageRow({shape:'actors',material:true,source:'as directors, role actor',writers:'as directors. Legacy ten-actor parser/Discovery projection is an Enrichment/O2 boundary, not a P3 cap',states:['present','missing','unknown','partial'],proof:'signature of identity; usable-name coverage is separate',digest:'credits_signature v1 role:recordId',reader:'pass',disposition:'gap',enrichmentGap:'G6/G7: P3 does not consume the Enrichment completeness witness; AIR-817 O2 is with gaps, not pair-parity PASS. Do not duplicate D8b'}),
 letterboxdUri:coverageRow({shape:'letterboxdUri',material:false,source:'film_metadata.url (https://letterboxd.com/ only)',writers:'metadata writers',states:['present','missing'],proof:null,digest:null,reader:'pass',disposition:'pass',enrichmentGap:null}),
 tmdbUri:coverageRow({shape:'tmdbUri',material:false,source:'typed trusted TMDB claim of the identity seam',writers:'admission, external-id writers',states:['present','missing','unknown'],proof:null,digest:null,reader:'pass',disposition:'pass',enrichmentGap:null}),
});

export const FILM_CHUNK=50;               // films per canonical read: an engineering batch size inside CANONICAL_READ_MAX_IDS, never a limit
const text=value=>typeof value==='string'&&value.trim()!==''?value:null;
const uniq=list=>[...new Set(list)];
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);

// ---- pure builder -----------------------------------------------------------------------------------------------------------------------------------------------------------------------
// snapshot: {filmId, view:{originalTitle}|null, titleSource:{source,at}|null|'unreadable', metadata:{year,runtime,synopsis,poster,url,genres,peopleVersion}|null, fieldRows:{[field]:{valueDigest,tier,source,observedAt,updatedAt}}|null,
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
  // present: the digest is that of the stored value. A row that binds it is the source `field_row` (its value_digest, equal to the computed one); no row is the source `value` (computed here, no authoritative provenance claimed).
  return fields[name]=row?{state:'present',proof:'bound',value:stored,digest:row.valueDigest,digestSource:'field_row',source,tier:row.tier??null,observedAt:row.observedAt??null,updatedAt:row.updatedAt??null}:{state:'present',proof:'unproven',value:stored,digest:computed,digestSource:'value',computedDigest:computed,source};
 };
 for(const name of SCALAR)scalar(name);
 const original=text(snapshot.view.originalTitle);
 const titleSource=snapshot.titleSource;
 const originalSource=FIELD_SOURCES.originalTitle.source;
 // a series' title proof names the token `tv:<id>` (ADR 0328)
 const trustedTmdbId=snapshot.tmdb?.state==='present'?snapshot.tmdb.id:snapshot.tvToken??null;
 if(unreadable.has('originalTitle'))fields.originalTitle={state:'unknown',proof:'unknown',value:null,reason:'read_failed',source:originalSource};
 else if(original===null)fields.originalTitle={state:'missing',proof:'missing',value:null,reason:'empty',source:originalSource};
 else fields.originalTitle=classifyOriginalProof(snapshot.view.originalTitle,titleSource,trustedTmdbId,originalSource);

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
  original:{state:fields.originalTitle.state,reason:fields.originalTitle.reason??null,proof:fields.originalTitle.proof,...(fields.originalTitle.rankedSource?{rankedSource:fields.originalTitle.rankedSource}:{})},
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
  provenance:{...Object.fromEntries(SCALAR.map(n=>[n,fields[n].proof])),originalTitle:fields.originalTitle.proof},
  gaps:KNOWN_GAPS.map(g=>g.id),
 };
 const creditsState=!credits||unreadable.has('credits')?'unknown':signature===null?'missing':'present';
 const scalarColumns=Object.fromEntries(SCALAR.flatMap(n=>{const f=fields[n],has=f.state==='present';return [[n+'_state',f.state],[n+'_digest',has?f.digest:null],[n+'_digest_source',has?f.digestSource:null]];}));
 const basis={
  basis_version:BASIS_VERSION,...scalarColumns,
  original_title_state:fields.originalTitle.state,original_title:fields.originalTitle.state==='present'?fields.originalTitle.value:null,
  credits_state:creditsState,credits_signature:creditsState==='present'?signature:null,credits_people_version:Number.isInteger(metadata?.peopleVersion)?metadata.peopleVersion:null,
 };
 return {
  filmId,filmFound:true,state:'ready',reason:null,stable:true,metadataRowPresent:!!metadata,modelMetadata,fields,coverage,basis,
  // the batch-level input check (decision 7 level 1): everything the model is shown, display title included. It is NOT the committed-freshness key: that is the persisted basis.
  modelInputDigest:sha256Hex(canonicalJson(modelMetadata)),
 };
}
// The material part of the shape (what the model knows about the work, without presentation fields and without the id).
export const materialShapeOf=m=>({original:m.original,year:m.year,genres:m.genres,synopsis:m.synopsis,directors:m.directors,actors:m.actors,runtime:m.runtime});

// The columns P2 and P10 write: exactly the basis columns of P1 persisted basis (BASIS_COLUMNS), nothing derived. Only a stable, ready record has one.
export function persistedBasisOf(record){
 if(!record||record.state!=='ready'||record.stable!==true||!record.basis)return null;
 return Object.fromEntries(BASIS_COLUMNS.map(column=>[column,record.basis[column]??null]));
}
// The stored side: the basis columns of a P1 persisted basis row (either role), or null for a legacy version that has none.
export function basisFromRow(row){
 return row?Object.fromEntries(BASIS_COLUMNS.map(column=>[column,row[column]??null])):null;
}
// A record may be recorded as `generated_with` or `observed_baseline` only if its material read was coherent. P2 and P10 call this before they write.
export function assertCommittable(record){
 if(!record||record.state!=='ready'||record.stable!==true||!record.basis)throw failed('prediction_model_input_not_committable');
 return persistedBasisOf(record);
}
// The batch-level input check (`inputHash`, `filmInputHash`) is a different guarantee: it covers the display parts of the shape too (resolved Person names, the title), so it is usable only when those were coherent as well.
export function assertBatchInput(record){
 if(!record||record.state!=='ready'||record.inputCoherent!==true||!record.modelInputDigest)throw failed('prediction_model_input_not_coherent');
 return record.modelInputDigest;
}

// ---- comparison (pure; the indexed comparison of decision 7) -------------------------------------------------------------------------------------------------------------------------------
// stored: the basis columns of a P1 persisted basis row (any role; basisFromRow) or null (a legacy version without one). current: a record of buildModelInput / readModelInputs. Returns `same`, `changed` or `unknown`.
// Per fact, from the two states: a stored or current `unknown` is unknown; present against missing (either way) is a change; missing against missing is the same; present against present compares the digests of the STORED value
// (equal: same, different: changed), whatever the digest source: a value edited with no provenance row is detected, a value that lost its provenance row with the same value is the same. The original title compares as raw
// text, the credits by signature. A proven change stands even where another fact is unknown; a row of another basis_version is unknown. The role of the stored basis does not change the comparison.
export function compareBasis(stored,current){
 const all=()=>[...BASIS_FIELDS];
 if(!current||!current.basis||current.state!=='ready'||current.stable!==true)return {status:'unknown',changed:[],unknown:all(),reason:current&&current.state==='unknown'?current.reason:'current_unavailable'};
 if(!stored||typeof stored!=='object')return {status:'unknown',changed:[],unknown:all(),reason:'no_recorded_basis'};
 if(Number(stored.basis_version)!==BASIS_VERSION)return {status:'unknown',changed:[],unknown:all(),reason:'basis_version_differs'};
 const changed=[],unknown=[],b=current.basis;
 const fact=(name,state,value)=>{
  const was=stored[state],now=b[state];
  if(!['present','missing'].includes(was)||!['present','missing'].includes(now)){unknown.push(name);return;}
  if(was!==now){changed.push(name);return;}
  if(was==='present'){
   if(stored[value]===null||stored[value]===undefined){unknown.push(name);return;}
   if(stored[value]!==b[value])changed.push(name);
  }
 };
 for(const name of SCALAR)fact(name,name+'_state',name+'_digest');
 fact('originalTitle','original_title_state','original_title');
 fact('credits','credits_state','credits_signature');
 return {status:changed.length?'changed':unknown.length?'unknown':'same',changed,unknown,reason:null};
}

// Mode-aware comparison of a stored v1 basis against the current P3 record. Legacy mode keeps the raw string compare of compareBasis (exact for the legacy-compatible form). Canonical mode replaces only the credits fact with the holder-level proof of compareStoredCreditsBasis: identity regrouping is same, a proven add/remove/reorder is changed, an unproven witness is unknown. A proven change of any fact stands over an unknown credits proof. The origin mode of a stored token list is unknowable, so any stored list is compared this way.
export async function compareBasisProof(env,filmId,stored,current){
 let raw=compareBasis(stored,current);
 if(raw.changed.includes('synopsis')&&stored.synopsis_state==='present'&&current.basis.synopsis_state==='present'&&await synopsisDifferenceIsLanguageOnly(database(env),filmId,stored.synopsis_digest,current.basis.synopsis_digest)){
  const changed=raw.changed.filter(name=>name!=='synopsis');
  raw={...raw,changed,status:changed.length?'changed':raw.unknown.length?'unknown':'same'};
 }
 if(!current||!current.basis||current.state!=='ready'||current.stable!==true)return raw;
 if(!stored||typeof stored!=='object'||Number(stored.basis_version)!==BASIS_VERSION)return raw;
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const mode=await personMode(db);
 if(mode.mode!=='canonical')return raw;
 const credits=await compareStoredCreditsBasis(env,filmId,{state:stored.credits_state,signature:stored.credits_signature});
 const changed=raw.changed.filter(name=>name!=='credits'),unknownFacts=raw.unknown.filter(name=>name!=='credits');
 if(credits.status==='changed')changed.push('credits');
 else if(credits.status!=='same')unknownFacts.push('credits');
 return {status:changed.length?'changed':unknownFacts.length?'unknown':'same',changed,unknown:unknownFacts,reason:credits.status==='same'||credits.status==='changed'?null:(credits.reason||raw.reason),credits};
}

// ---- credits equivalence (AIR-764 G8) (Predictions <-> Canonical Person): the read-only equivalence of a STORED v1 credits basis against the CURRENT canonical effective credits. Pure: no database, no clock, no write.
//
// A persisted v1 credits_signature is `role:personId|...` in (role, ordinal) order. It was written under Person mode `legacy`, where personId is the id of a credit RECORD (film_person_credit.person_id =
// person_record.record_id): two records of one human are two tokens. The canonical reader serves ONE credit per current holder and role. The two are therefore never compared as strings. A stored token is
// mapped through the CURRENT membership and redirects to its holder, a repeated holder of the same role keeps its first place, and that holder sequence is compared with the current effective one:
//   same     every stored record resolves to a holder and the per-role holder sequences are equal. A merge, a redirect, a changed id or a duplicate record of one human in one role is identity regrouping, no refresh.
//   changed  every stored record resolves and a role gained, lost or re-ordered a holder: a real credit change, proved against the stored set and the current set.
//   unknown  anything that is not proven: the current side (a redirect that does not resolve, a torn read), the stored side (a basis that says unknown, a signature that is not a v1 legacy signature) or the
//            historical witness (a stored record with no current membership). Unknown is neither fresh nor stale, and is never replaced by a name match, by the current redirect alone or by an empty cast.
// Credits of one holder in both roles are two credits: roles never share a holder sequence.
// the order the v1 legacy signature is written in: roles lexically (actor, director), then ordinal (buildModelInput above)
export const CREDIT_ROLES=Object.freeze(['actor','director']);

// `director:person:a/1|actor:person:b/2` -> [{role,recordId}] in stored order, or null when the text is not a v1 legacy signature (a role block out of order, an empty token, an unknown role).
export function parseCreditsSignature(signature){
 if(typeof signature!=='string'||!signature)return null;
 const out=[];
 let lastRole=-1;
 for(const token of signature.split('|')){
  const at=token.indexOf(':');
  if(at<1)return null;
  const role=token.slice(0,at),recordId=token.slice(at+1);
  const rank=CREDIT_ROLES.indexOf(role);
  if(rank<0||!recordId||rank<lastRole)return null;
  lastRole=rank;
  out.push({role,recordId});
 }
 return out;
}

const unknown=(reason,extra={})=>({status:'unknown',reason,...extra});

// stored: {state:'present'|'missing'|'unknown', signature}. effective: [{role,personId,ordinal}] of the current canonical reader, or null when it is not proven.
// holderOfRecord: Map recordId -> current holder id (a string) for every stored record the caller could resolve; an absent key is an unresolved historical witness.
export function compareStoredCredits({stored,effective,holderOfRecord}){
 if(!Array.isArray(effective))return unknown('current_unproven');
 if(!stored||typeof stored!=='object')return unknown('no_recorded_basis');
 const current=Object.fromEntries(CREDIT_ROLES.map(role=>[role,effective.filter(c=>c.role===role).sort((a,b)=>a.ordinal-b.ordinal).map(c=>c.personId)]));
 if(stored.state==='missing')return effective.length===0?{status:'same',reason:null}:{status:'changed',reason:'credits_added',detail:{current}};
 if(stored.state!=='present')return unknown('stored_unknown');
 const tokens=parseCreditsSignature(stored.signature);
 if(!tokens)return unknown('stored_signature_unparseable');
 const missing=[...new Set(tokens.filter(t=>!(holderOfRecord instanceof Map)||typeof holderOfRecord.get(t.recordId)!=='string').map(t=>t.recordId))];
 if(missing.length)return unknown('historical_record_unresolved',{records:missing});
 const previous=Object.fromEntries(CREDIT_ROLES.map(role=>[role,[]]));
 for(const token of tokens){
  const holder=holderOfRecord.get(token.recordId);
  if(!previous[token.role].includes(holder))previous[token.role].push(holder);
 }
 const detail={};
 for(const role of CREDIT_ROLES){
  const was=previous[role],now=current[role];
  if(was.length===now.length&&was.every((holder,i)=>holder===now[i]))continue;
  const added=now.filter(holder=>!was.includes(holder)),removed=was.filter(holder=>!now.includes(holder));
  detail[role]={added,removed,reordered:!added.length&&!removed.length};
 }
 return Object.keys(detail).length?{status:'changed',reason:'credits_changed',detail}:{status:'same',reason:null};
}

// The read-only reader of that comparison for ONE Film in Person mode `canonical`: the current effective credits (the same paged read and projection the canonical model input uses), the current holder of
// every stored record (one indexed membership read, then the shared redirect resolution), pinned to one mode and generation and closed after the last read. Reads only; it persists nothing, rewrites no basis
// and is not part of a Film's model input. A Film that is not canonical is `not_applicable`: its stored signature is compared by compareBasis as before. A mode or generation that moved is the typed
// `person_reader_moved`; a Film or Person revision that moved is `unknown` (`revision_moved`).
const RECORD_HOLDER_SQL='SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))';
export async function compareStoredCreditsBasis(env,filmId,stored,{creditPage=CREDIT_PAGE}={}){
 if(typeof filmId!=='string'||!filmId.startsWith('film:'))throw failed('prediction_model_input_invalid_id');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const gate=await readAuthority(env);
 if(readSource(gate)!=='d1')throw failed('canonical_read_not_authoritative');
 const pinned=await personMode(db);
 if(pinned.mode!=='canonical')return {status:'not_applicable',reason:'person_mode_'+pinned.mode};
 // the Film must exist as an addressed, non-redirected canonical Film: an empty JOIN for an absent Film is not proof of an empty cast
 // the same addressed proofs as the chunk reader (no second identity engine): redirect chain, then the typed identity read-set (claims, retirement, redirect source), witnessed before and after
 const redirect=(await resolveRedirects(env,[filmId])).get(filmId);
 const revisionBefore=revisionMap(await many(db,REVISION_SQL,[JSON.stringify([filmId])])).get(filmId)??0;
 const filmRows=redirect.state==='direct'?await many(db,FILM_SQL,[JSON.stringify([filmId])]):[];
 const proofBefore=filmRows.length===1?(await catalogFilmIdentityProofs(env,[filmId])).get(filmId):null;
 const identityOk=proofBefore!==null&&proofBefore.state==='ok';
 if(!identityOk)filmRows.length=0;
 const raw=filmRows.length===1?await rawRecordCredits(db,filmId,creditPage):[];
 let effective=null,rawHolders=new Map(),unresolved=false;
 try{
  rawHolders=await currentHolders(db,raw.map(row=>row.holder));
  effective=filmRows.length===1?projectEffectiveCredits(raw,rawHolders):null;
 }catch(error){if(error.code!=='person_redirect_unresolvable')throw error;unresolved=true;}
 const recordIds=parseCreditsSignature(stored&&stored.state==='present'?stored.signature:null)?.map(token=>token.recordId)??[];
 const members=new Map();
 for(const batch of batches([...new Set(recordIds)]))for(const row of await many(db,RECORD_HOLDER_SQL,[JSON.stringify(batch)]))members.set(row.record_id,row.person_id);
 // the two observations (credit rows joined to membership, stored tokens read from membership) must AGREE where they overlap: a contradiction is a torn read, never a last-write-wins map
 const rawMembers=new Map(raw.map(row=>[row.recordId,row.holder]));
 let torn=false;
 for(const [recordId,holder] of members)if(rawMembers.has(recordId)&&rawMembers.get(recordId)!==holder)torn=true;
 let resolved=new Map();
 try{resolved=await currentHolders(db,[...members.values()]);}catch(error){if(error.code!=='person_redirect_unresolvable')throw error;unresolved=true;}
 const holderOfRecord=new Map();
 for(const [recordId,holder] of members)if(resolved.has(holder))holderOfRecord.set(recordId,resolved.get(holder));
 const witnessedPeople=[...new Set([...(effective||[]).map(c=>c.personId),...holderOfRecord.values(),...rawMembers.values(),...members.values()])];
 // opening person witness after the data it fences; a Person writer (merge, split) bumps the Person revision and the credited Films in the same batch, so a writer that lands later moves a closing revision
 // and one that landed before is caught by the cheap re-read of the membership and of the redirect path below. No second cast scan.
 const peopleBefore=await personRevisions(db,witnessedPeople);
 const allRecords=[...new Set([...rawMembers.keys(),...recordIds])];
 const again=new Map();
 for(const batch of batches(allRecords))for(const row of await many(db,RECORD_HOLDER_SQL,[JSON.stringify(batch)]))again.set(row.record_id,row.person_id);
 let moved=torn;
 for(const [recordId,holder] of [...rawMembers,...members])if(again.get(recordId)!==holder)moved=true;
 // the resolved redirect path is bound too: the same holders must resolve to the same current holders again
 let pathAfter=new Map();
 try{pathAfter=await currentHolders(db,[...new Set([...rawMembers.values(),...members.values()])]);}catch(error){if(error.code!=='person_redirect_unresolvable')throw error;if(!unresolved)moved=true;}
 for(const [from,to] of [...rawHolders,...resolved])if(pathAfter.size&&pathAfter.get(from)!==to)moved=true;
 const peopleAfter=await personRevisions(db,witnessedPeople);
 const proofAfter=identityOk?(await catalogFilmIdentityProofs(env,[filmId])).get(filmId):null;
 const revisionAfter=revisionMap(await many(db,REVISION_SQL,[JSON.stringify([filmId])])).get(filmId)??0;
 const closed=await personMode(db),end=await readAuthority(env);
 if(!samePersonMode(pinned,closed)||end.state!=='open'||end.generation!==gate.generation)throw failed('person_reader_moved');
 if(revisionBefore!==revisionAfter||witnessedPeople.some(id=>(peopleBefore.get(id)??0)!==(peopleAfter.get(id)??0)))return {status:'unknown',reason:'revision_moved'};
 if(identityOk&&JSON.stringify(proofBefore)!==JSON.stringify(proofAfter))return {status:'unknown',reason:'identity_moved'};
 if(moved)return {status:'unknown',reason:'membership_moved'};
 if(filmRows.length!==1)return {status:'unknown',reason:'film_unproven',detail:redirect.state!=='direct'?'redirect_'+redirect.state:proofBefore?proofBefore.state:'absent'};
 return compareStoredCredits({stored,effective,holderOfRecord});
}

// ---- reader (bounded, addressed, by film.id; D1 only) -----------------------------------------------------------------------------------------------------------------------------------
// Identity and the retirement ledger come from the catalog identity seam (catalogFilmIdentityProofs: the predicates of catalogFilmIdentityBridge and catalogStartedFilm, in bulk), redirects from resolveRedirects, the
// display title from displayTitles and Person names from displayPersonNames: the same responsibilities the canonical reader serves, none re-implemented. The addressed statements below read only what those do not carry.
const FILM_SQL='SELECT id,original_title FROM film WHERE id IN (SELECT value FROM json_each(?))';
// AIR-933: ranked title provenance is the existing identity carrier (ADR 0120 / 0220), read addressed with the Films; diagnostic only, never material basis.
const TITLE_SOURCE_SQL="SELECT film_id,provenance_json FROM film_dimension WHERE dimension='identity' AND film_id IN (SELECT value FROM json_each(?))";
const META_SQL='SELECT film_id,year,runtime,genres_json,url,synopsis,poster,people_version FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))';
const FIELD_SQL='SELECT film_id,field,tier,source,value_digest,observed_at,updated_at FROM film_metadata_field WHERE film_id IN (SELECT value FROM json_each(?))';
const REVISION_SQL="SELECT id,revision FROM canonical_revision WHERE kind='film' AND id IN (SELECT value FROM json_each(?))";
const PERSON_REVISION_SQL="SELECT id,revision FROM canonical_revision WHERE kind='person' AND id IN (SELECT value FROM json_each(?))";
const OWNER_MARKER_SQL='SELECT mode,generation,writes FROM owner_review_authority WHERE id=1';
// Credits are paged by (role, ordinal): the first page of every Film of the chunk in one statement, then keyset pages per Film while a page is full. No Film's cast is read in one statement and none is truncated.
const FIRST_CREDITS_SQL='SELECT film_id,role,ordinal,person_id FROM (SELECT film_id,role,ordinal,person_id,ROW_NUMBER() OVER (PARTITION BY film_id ORDER BY role,ordinal) AS rn FROM film_person_credit WHERE film_id IN (SELECT value FROM json_each(?))) WHERE rn<=? ORDER BY film_id,role,ordinal';
const NEXT_CREDITS_SQL='SELECT role,ordinal,person_id FROM film_person_credit WHERE film_id=? AND (role>? OR (role=? AND ordinal>?)) ORDER BY role,ordinal LIMIT ?';
// Canonical credits are the raw record rows, paged in (role, source ordinal, record, source). The effective credit is computed afterwards: source rank, then that order, one holder per role.
const NEXT_RECORD_CREDITS_SQL='SELECT c.role AS role,c.source AS source,c.source_ordinal AS source_ordinal,c.record_id AS record_id,r.person_id AS holder FROM film_person_credit_record c JOIN person_record r ON r.record_id=c.record_id WHERE c.film_id=? AND c.role=? AND (c.source_ordinal,c.record_id,c.source)>(?,?,?) ORDER BY c.source_ordinal,c.record_id,c.source LIMIT ?';
const PERSON_REDIRECT_SQL='SELECT from_id,to_person_id FROM person_redirect WHERE from_id IN (SELECT value FROM json_each(?))';
const PERSON_MODE_SQL='SELECT mode,generation FROM canonical_person_authority WHERE id=1';
export const CREDIT_PAGE=200;
export const READ_STATEMENTS=Object.freeze({film:FILM_SQL,titleSource:TITLE_SOURCE_SQL,metadata:META_SQL,fieldRows:FIELD_SQL,revision:REVISION_SQL,personRevision:PERSON_REVISION_SQL,ownerMarker:OWNER_MARKER_SQL,firstCredits:FIRST_CREDITS_SQL,nextCredits:NEXT_CREDITS_SQL,nextRecordCredits:NEXT_RECORD_CREDITS_SQL,personRedirect:PERSON_REDIRECT_SQL,personMode:PERSON_MODE_SQL});
function titleSourceOf(row){
 if(!row)return null;
 let provenance;
 try{provenance=row.provenance_json==null?null:JSON.parse(row.provenance_json);}catch{return 'unreadable';}
 if(provenance==null)return null;
 if(!plain(provenance))return 'unreadable';
 const ranked=provenance.titleSource;
 if(ranked===undefined||ranked===null)return null;
 if(!plain(ranked)||typeof ranked.source!=='string'||!ranked.source)return 'unreadable';
 return ranked;
}
// AIR-933: material state stays present whenever film.original_title is readable; proof is diagnostic only (attested | unproven | unknown).
function classifyOriginalProof(storedTitle,titleSource,trustedTmdbId,originalSource){
 const value=storedTitle;
 if(titleSource==='unreadable')return {state:'present',proof:'unknown',value,reason:'provenance_unreadable',source:originalSource};
 if(!plain(titleSource)||typeof titleSource.source!=='string'||!titleSource.source)return {state:'present',proof:'unproven',value,source:originalSource};
 const rankedSource={source:titleSource.source,at:typeof titleSource.at==='string'?titleSource.at:null};
 if(TITLE_SOURCE_ORDER.indexOf(titleSource.source)<0)return {state:'present',proof:'unknown',value,reason:'unrecognized_source',source:originalSource,rankedSource};
 if(titleSource.field!=='original_title'||typeof titleSource.value!=='string'||!titleSource.value.trim())return {state:'present',proof:'unproven',value,source:originalSource,rankedSource};
 if(titleSource.value!==value)return {state:'present',proof:'unknown',value,reason:'proof_value_mismatch',source:originalSource,rankedSource};
 if(titleSource.source==='tmdb'){
  if(!plain(titleSource.anchor)||titleSource.anchor.scheme!=='tmdb'||titleSource.anchor.value==null||titleSource.anchor.value==='')return {state:'present',proof:'unproven',value,source:originalSource,rankedSource};
  if(trustedTmdbId==null||String(titleSource.anchor.value)!==String(trustedTmdbId))return {state:'present',proof:'unknown',value,reason:'proof_anchor_mismatch',source:originalSource,rankedSource};
 }
 if(!titleSourceValueBound(titleSource,value,trustedTmdbId))return {state:'present',proof:'unproven',value,source:originalSource,rankedSource};
 return {state:'present',proof:'attested',value,source:originalSource,rankedSource};
}
const noTable=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));
// Failures of the shared authority (the marker, the owner-evidence table) fail the whole call closed; every other failure of a read is isolated to the Film it belongs to.
const GATE_ERRORS=new Set(['film_person_generation_moved','canonical_read_not_authoritative','film_person_held','film_person_unavailable','canonical_read_invalid','canonical_read_bounded','canonical_read_owner_unavailable','person_reader_unavailable','person_reader_moved']);
const PERSON_ID=/^person:[a-z_]+\/.+/;

const unknownRecord=(filmId,reason,error)=>({filmId,filmFound:true,state:'unknown',reason,stable:false,inputCoherent:false,modelMetadata:null,fields:{},coverage:null,basis:null,modelInputDigest:null,...(error?{error:error.code||String(error.message)}:{})});
const refusedRecord=(filmId,reason,extra={})=>({filmId,filmFound:true,state:'refused',reason,stable:true,inputCoherent:false,modelMetadata:null,fields:{},coverage:null,basis:null,modelInputDigest:null,...extra});
const revisionMap=rows=>new Map(rows.map(row=>[row.id,Number(row.revision)]));
const batches=(list,size=CANONICAL_READ_CHUNK)=>{const out=[];for(let at=0;at<list.length;at+=size)out.push(list.slice(at,at+size));return out;};

export async function personRevisions(db,personIds){
 const out=new Map();
 for(const batch of batches(personIds))for(const [id,revision] of revisionMap(await many(db,PERSON_REVISION_SQL,[JSON.stringify(batch)])))out.set(id,revision);
 return out;
}
async function ownerMarkerToken(db){
 try{const row=(await many(db,OWNER_MARKER_SQL,[]))[0];return row?row.mode+':'+row.generation+':'+row.writes:'none';}catch(error){if(noTable(error))return 'none';throw error;}
}
// The credits of ONE Film, complete: first page from the chunk statement, then keyset pages while a page is full.
async function creditsOf(db,id,first,page){
 const rows=first.map(row=>({personId:row.person_id,role:row.role,ordinal:Number(row.ordinal)}));
 while(rows.length&&rows.length%page===0){
  const last=rows.at(-1),more=await many(db,NEXT_CREDITS_SQL,[id,last.role,last.role,last.ordinal,page]);
  for(const row of more)rows.push({personId:row.person_id,role:row.role,ordinal:Number(row.ordinal)});
  if(more.length<page)break;
 }
 return rows;
}
// A missing marker table is not legacy. Legacy is only an explicit legacy row.
export async function personMode(db){
 let row;
 try{row=(await many(db,PERSON_MODE_SQL,[]))[0];}
 catch{throw failed('person_reader_unavailable');}
 if(!row||(row.mode!=='legacy'&&row.mode!=='canonical')||!Number.isInteger(Number(row.generation)))throw failed('person_reader_unavailable');
 return {mode:row.mode,generation:Number(row.generation)};
}
export function samePersonMode(before,after){
 return before.mode===after.mode&&before.generation===after.generation;
}
export async function rawRecordCredits(db,id,page){
 const take=row=>({role:row.role,source:row.source,sourceOrdinal:Number(row.source_ordinal),recordId:row.record_id,holder:row.holder});
 const rows=[];
 for(const role of ['actor','director']){
  let last=null;
  for(;;){
   const more=await many(db,NEXT_RECORD_CREDITS_SQL,[id,role,last?last.sourceOrdinal:-1,last?last.recordId:'',last?last.source:'',page]);
   for(const row of more)rows.push(take(row));
   if(more.length<page)break;
   last=take(more.at(-1));
  }
 }
 return rows;
}
const sourceRank=row=>row.source==='legacy'?0:1;
function compareRaw(a,b){
 if(a.role!==b.role)return a.role<b.role?-1:1;
 const rank=sourceRank(a)-sourceRank(b);
 if(rank)return rank;
 if(a.sourceOrdinal!==b.sourceOrdinal)return a.sourceOrdinal-b.sourceOrdinal;
 if(a.recordId!==b.recordId)return a.recordId<b.recordId?-1:1;
 if(a.source!==b.source)return a.source<b.source?-1:1;
 return 0;
}
// One indexed read of the holders, then further reads only for ids that actually redirect. The bound matches resolvePersonId (eight hops, then unproved).
export async function currentHolders(db,ids){
 const unique=[...new Set(ids)];
 const current=new Map(unique.map(id=>[id,id]));
 const seen=new Map(unique.map(id=>[id,new Set([id])]));
 let frontier=unique;
 for(let depth=0;depth<=8;depth++){
  if(!frontier.length)break;
  const rows=await many(db,PERSON_REDIRECT_SQL,[JSON.stringify(frontier)]);
  const hop=new Map();
  for(const row of rows){
   if(hop.has(row.from_id)&&hop.get(row.from_id)!==row.to_person_id)throw failed('person_redirect_unresolvable');
   hop.set(row.from_id,row.to_person_id);
  }
  const next=[];
  for(const start of unique){
   const at=current.get(start);
   if(!hop.has(at))continue;
   const to=hop.get(at);
   if(seen.get(start).has(to)||depth===8)throw failed('person_redirect_unresolvable');
   seen.get(start).add(to);
   current.set(start,to);
   next.push(to);
  }
  frontier=[...new Set(next)];
 }
 return current;
}
// One effective credit per holder and role. The same holder may keep a credit in both roles. Order is role, then decision 1.
export function projectEffectiveCredits(raw,holders){
 const ordered=raw.slice().sort(compareRaw);
 const seen=new Set();
 const ordinal={};
 const out=[];
 for(const row of ordered){
  const holder=holders.get(row.holder);
  if(!holder)throw failed('person_redirect_unresolvable');
  const key=row.role+'\0'+holder;
  if(seen.has(key))continue;
  seen.add(key);
  out.push({personId:holder,role:row.role,ordinal:ordinal[row.role]??0});
  ordinal[row.role]=(ordinal[row.role]??0)+1;
 }
 return out;
}
// The record-backed form of the canonical credits basis (AIR-764 G8): the SAME v1 token grammar (`role:recordId`, role lexical then effective order), where each token is the permanent record id of the record that WON its
// holder in decision 1 order (a legacy-source record outranks the others). A record id never changes meaning (0058), so a stored token stays a record identity across merge and split (cross-mode rollback compatibility is not proved) and compareStoredCreditsBasis
// maps it through current membership; no holder id is ever written as a v1 token. Not proved by a raw cross-mode compare: after a merge a legacy read differs from it as a string (a holder-level comparison through the surviving membership is a different route, not excluded here). See legacyCompatibleCredits. Pure; nothing here is persisted.
export function recordBackedCredits(raw,holders){
 const seen=new Set(),tokens=[];
 for(const row of raw.slice().sort(compareRaw)){
  const holder=holders.get(row.holder);
  if(!holder)throw failed('person_redirect_unresolvable');
  const key=row.role+'\0'+holder;
  if(seen.has(key))continue;
  seen.add(key);
  tokens.push(row.role+':'+row.recordId);
 }
 return tokens.length?{state:'present',signature:tokens.join('|')}:{state:'missing',signature:null};
}
// The legacy-compatible form of the canonical credits basis (AIR-764 G8): a persistable form whose raw string is proven byte-identical to what the actual legacy reader signs for the same Film, so an equal raw string across modes
// is exact and an unequal one is a real record-level change, exactly as in legacy mode today. It is NOT claimed to be the only persistable form (a holder-level cross-mode comparison through the membership that survives a rollback is
// a different route and is not excluded here). Its tokens are the rows of the table the legacy reader reads, `film_person_credit` (person_id = record id), in the legacy (role, ordinal) order and uncollapsed; the shadow
// `source` of a record is NOT the legacy table (a named-source shadow row can stand for a credit the legacy table also carries). It is an exact fingerprint of the model input only when the effective holders are exactly the
// holders of those rows; a credit the legacy table does not carry makes it `unknown` (`canonical_only_credits`) and a legacy row with no membership `unknown` (`legacy_record_unresolved`), never a signature that omits a credit the
// model saw. The winner-collapsed `recordBackedCredits` is not proved by a raw cross-mode compare. Pure. Canonical P3 persists this form; it is not claimed to be the only persistable form.
export function legacyCompatibleCredits(raw,holders,{legacyRows,holderOfRecord}){
 const effective=projectEffectiveCredits(raw,holders);
 const key=(role,holder)=>role+'\0'+holder;
 const legacyHolders=new Set();
 for(const row of legacyRows){
  const holder=holderOfRecord.get(row.recordId);
  if(!holder)return {state:'unknown',signature:null,reason:'legacy_record_unresolved'};
  legacyHolders.add(key(row.role,holder));
 }
 if(effective.length!==legacyHolders.size||effective.some(item=>!legacyHolders.has(key(item.role,item.personId))))return {state:'unknown',signature:null,reason:'canonical_only_credits'};
 return legacyRows.length?{state:'present',signature:legacyRows.map(row=>row.role+':'+row.recordId).join('|')}:{state:'missing',signature:null};
}
// Reads the inputs of the function above from D1 (bounded keyset pages, one cast): the shadow credit rows, the legacy table rows, and the membership of every record. Canonical mode only; a Person mode, generation or Film
// revision move during the read is never a verdict.
export async function readLegacyCompatibleCredits(env,filmId,{creditPage=CREDIT_PAGE}={}){
 if(typeof filmId!=='string'||!filmId.startsWith('film:'))throw failed('prediction_model_input_invalid_id');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const gate=await readAuthority(env);
 if(readSource(gate)!=='d1')throw failed('canonical_read_not_authoritative');
 const pinned=await personMode(db);
 if(pinned.mode!=='canonical')return {state:'unknown',signature:null,reason:'person_mode_'+pinned.mode};
 const revisionBefore=revisionMap(await many(db,REVISION_SQL,[JSON.stringify([filmId])])).get(filmId)??0;
 const raw=await rawRecordCredits(db,filmId,creditPage);
 const legacyRows=[];
 for(let last={role:'',ordinal:-1};;){
  const more=await many(db,NEXT_CREDITS_SQL,[filmId,last.role,last.role,last.ordinal,creditPage]);
  for(const row of more)legacyRows.push({role:row.role,ordinal:Number(row.ordinal),recordId:row.person_id});
  if(more.length<creditPage)break;
  last=legacyRows.at(-1);
 }
 const members=new Map();
 for(const batch of batches([...new Set(legacyRows.map(row=>row.recordId))]))for(const row of await many(db,RECORD_HOLDER_SQL,[JSON.stringify(batch)]))members.set(row.record_id,row.person_id);
 let result;
 try{
  const holders=await currentHolders(db,[...raw.map(row=>row.holder),...members.values()]);
  const holderOfRecord=new Map([...members].filter(([,holder])=>holders.has(holder)).map(([recordId,holder])=>[recordId,holders.get(holder)]));
  result=legacyCompatibleCredits(raw,holders,{legacyRows,holderOfRecord});
 }catch(error){if(error.code!=='person_redirect_unresolvable')throw error;result={state:'unknown',signature:null,reason:'current_unproven'};}
 const revisionAfter=revisionMap(await many(db,REVISION_SQL,[JSON.stringify([filmId])])).get(filmId)??0;
 const closed=await personMode(db),end=await readAuthority(env);
 if(!samePersonMode(pinned,closed)||end.state!=='open'||end.generation!==gate.generation)throw failed('person_reader_moved');
 if(revisionBefore!==revisionAfter)return {state:'unknown',signature:null,reason:'revision_moved'};
 return result;
}
// Names of ONE Film's Persons, in bounded batches. No cache crosses Films: a name is only ever used with the revision witness taken for the same Film before it was read.
async function namesOf(env,personIds){
 const out=new Map(),wanted=personIds.filter(id=>PERSON_ID.test(id));
 for(const batch of batches(wanted))for(const [id,name] of (await displayPersonNames(env,batch)).names)out.set(id,name);
 return out;
}
async function titlesOf(env,ids){
 const out=new Map();
 if(!ids.length)return out;
 try{for(const [id,title] of (await displayTitles(env,ids)).titles)out.set(id,title);return out;}
 catch(error){if(GATE_ERRORS.has(error.code))throw error;}
 // one Film's redirect ancestry (owner fan-in, an ambiguous chain) must not fail its neighbours: read the titles one Film at a time
 for(const id of ids){
  try{out.set(id,(await displayTitles(env,[id])).titles.get(id));}
  catch(error){if(GATE_ERRORS.has(error.code))throw error;out.set(id,{unavailable:error.code||'title_unavailable'});}
 }
 return out;
}

// Independent per-Film work runs together (with a coalescing binding its reads travel as one batch per step); every task settles before the first failure, in list order, is thrown.
export async function inOrder(list,work){
 const settled=await Promise.allSettled(list.map(async(item,at)=>work(item,at)));
 const bad=settled.find(one=>one.status==='rejected');
 if(bad)throw bad.reason;
 return settled.map(one=>one.value);
}
async function readChunk(env,db,chunk,{creditPage,pinned}){
 const gate=await readAuthority(env);
 if(readSource(gate)!=='d1')throw failed('canonical_read_not_authoritative');
 const modeBefore=await personMode(db);
 if(!samePersonMode(pinned,modeBefore))throw failed('person_reader_moved');
 const redirects=await resolveRedirects(env,chunk);
 const direct=chunk.filter(id=>redirects.get(id).state==='direct');
 // the opening witnesses come BEFORE the facts they fence: the revision token first (a writer that lands after it and before the Film row is read moves the closing token), then the typed identity read-set, then the owner-review marker
 const revisionBefore=direct.length?revisionMap(await many(db,REVISION_SQL,[JSON.stringify(direct)])):new Map();
 const films=direct.length?await many(db,FILM_SQL,[JSON.stringify(direct)]):[];
 const filmBy=new Map(films.map(row=>[row.id,row])),existing=direct.filter(id=>filmBy.has(id));
 const bind=JSON.stringify(existing);
 const proofBefore=await catalogFilmIdentityProofs(env,existing);
 const ready=existing.filter(id=>proofBefore.get(id).state==='ok'),readyBind=JSON.stringify(ready);
 const ownerBefore=await ownerMarkerToken(db);
 let provenanceSchema=true,titleSourceSchema=true,titleSourceReadFailed=false;
 const meta=ready.length?await many(db,META_SQL,[readyBind]):[];
 // AIR-933 P1.2a: titleSource is optional diagnostic only. film_dimension is expected storage: a missing table or any other failure of this read marks diagnostic unreadable (proof unknown), never an absent/unproven carrier, and never aborts the material Film read.
 const titleSourceRows=ready.length?await many(db,TITLE_SOURCE_SQL,[readyBind]).catch(error=>{
  if(noTable(error)){titleSourceSchema=false;titleSourceReadFailed=true;return [];}
  titleSourceReadFailed=true;return [];
 }):[];
 const fieldRows=ready.length?await many(db,FIELD_SQL,[readyBind]).catch(error=>{if(noTable(error)){provenanceSchema=false;return [];}throw error;}):[];
 const canonical=modeBefore.mode==='canonical';
 // Both modes read film_person_credit: legacy signs those rows; canonical uses them as the persistable legacy-compatible form.
 const firstCredits=ready.length?group(await many(db,FIRST_CREDITS_SQL,[readyBind,creditPage])):new Map();
 const titles=await titlesOf(env,ready);
 const metaBy=new Map(meta.map(row=>[row.film_id,row])),fieldBy=new Map(),titleSourceBy=new Map();
 if(titleSourceSchema&&!titleSourceReadFailed)for(const row of titleSourceRows)titleSourceBy.set(row.film_id,titleSourceOf(row));
 for(const row of fieldRows){if(!fieldBy.has(row.film_id))fieldBy.set(row.film_id,{});fieldBy.get(row.film_id)[row.field]={valueDigest:row.value_digest,tier:row.tier,source:row.source,observedAt:row.observed_at,updatedAt:row.updated_at};}
 // per Film: the complete credits, the resolved names, and the revisions of the credited Persons (display witness)
 const assembled=new Map(),failed1=new Map();
 await inOrder(ready,async id=>{
  try{
   const raw=canonical?await rawRecordCredits(db,id,creditPage):null;
   const holders=canonical?await currentHolders(db,raw.map(row=>row.holder)):null;
   const credits=canonical?projectEffectiveCredits(raw,holders):await creditsOf(db,id,firstCredits.get(id)||[],creditPage);
   let form=null;
   if(canonical){
    const legacyRows=(await creditsOf(db,id,firstCredits.get(id)||[],creditPage)).map(row=>({role:row.role,ordinal:row.ordinal,recordId:row.personId}));
    const members=new Map();
    for(const batch of batches([...new Set(legacyRows.map(row=>row.recordId))]))for(const row of await many(db,RECORD_HOLDER_SQL,[JSON.stringify(batch)]))members.set(row.record_id,row.person_id);
    const resolved=await currentHolders(db,[...members.values()]);
    const holderOfRecord=new Map([...members].filter(([,holder])=>resolved.has(holder)).map(([recordId,holder])=>[recordId,resolved.get(holder)]));
    form=legacyCompatibleCredits(raw,holders,{legacyRows,holderOfRecord});
   }
   const people=uniq(credits.map(c=>c.personId));
   // the Persons' revisions are read BEFORE their names: a name written after this read leaves the old revision against the new name and the closing comparison catches it
   const witnessed=await personRevisions(db,people);
   assembled.set(id,{credits,people,names:await namesOf(env,people),personRevisions:witnessed,form});
  }catch(error){if(GATE_ERRORS.has(error.code))throw error;failed1.set(id,error);}
 });
 // closing witnesses, after credits, names and the opening person revisions, before the per-Film display re-read
 const revisionAfter=existing.length?revisionMap(await many(db,REVISION_SQL,[bind])):new Map();
 const proofAfter=await catalogFilmIdentityProofs(env,existing);
 const ownerAfter=await ownerMarkerToken(db);
 const end=await readAuthority(env);
 if(end.state!=='open'||end.generation!==gate.generation)throw failed('film_person_generation_moved');
 const out=new Map();
 const closing=await inOrder(chunk,async id=>{
  const redirect=redirects.get(id);
  if(redirect.state==='cycle'||redirect.state==='too_deep')return refusedRecord(id,'redirect_'+redirect.state,{chain:redirect.chain});
  if(redirect.state==='redirected')return refusedRecord(id,'redirected',{to:redirect.id,chain:redirect.chain});
  if(!filmBy.has(id))return buildModelInput({filmId:id,view:null});
  const proof=proofBefore.get(id);
  if(proof.state!=='ok')return refusedRecord(id,proof.state==='conflict'?'identity_conflict':proof.state,{detail:proof.reason});
  if(failed1.has(id))return unknownRecord(id,'read_failed',failed1.get(id));
  // material coherence: the Film revision, the typed identity read-set and the marker did not move between the first and the last read
  const proofSame=JSON.stringify(proofBefore.get(id))===JSON.stringify(proofAfter.get(id));
  if((revisionBefore.get(id)??0)!==(revisionAfter.get(id)??0))return unknownRecord(id,'revision_moved');
  if(!proofSame)return unknownRecord(id,'identity_moved');
  const item=assembled.get(id),row=metaBy.get(id);
  let genres=[];try{genres=JSON.parse(row?.genres_json||'[]');}catch{}
  const title=titles.get(id);
  if(canonical&&item.form?.state==='unknown'){
   const modeAfter=await personMode(db);
   if(!samePersonMode(pinned,modeAfter))throw failed('person_reader_moved');
   return unknownRecord(id,item.form.reason||'canonical_only_credits');
  }
  const record=buildModelInput({
   filmId:id,view:{originalTitle:filmBy.get(id).original_title??null},
   // Schema-absent or failed diagnostic read -> 'unreadable' (proof unknown, material present). No identity row / empty carrier -> null (unproven).
   titleSource:titleSourceReadFailed?'unreadable':(titleSourceBy.has(id)?titleSourceBy.get(id):null),
   metadata:row?{year:row.year??null,runtime:row.runtime??null,genres,url:row.url??null,synopsis:row.synopsis,poster:row.poster,peopleVersion:row.people_version}:null,
   fieldRows:provenanceSchema?(fieldBy.get(id)||{}):null,
   credits:item.credits.map(credit=>{const name=item.names.get(credit.personId);return {personId:credit.personId,role:credit.role,ordinal:credit.ordinal,name:name?.value??null,nameReason:name?.tier==='owner_conflict'?'name_conflict':null};}),
   title:title?.unavailable?{value:null,state:'unknown',reason:title.unavailable}:title?.tier==='owner_conflict'?{value:null,state:'unknown',reason:'title_conflict'}:{value:title?.value??null,state:'ok'},
   tmdb:proof.tmdb?{state:'present',id:proof.tmdb}:{state:'missing',id:null},
   ...(!proof.tmdb&&proof.tmdbTv?{tvToken:'tv:'+proof.tmdbTv}:{}),
   unreadable:[],
  });
  // Canonical model names stay the effective holders; the persisted signature is the merged legacy-compatible form (not claimed to be the only persistable form).
  if(canonical){
   record.basis.credits_state=item.form.state;
   record.basis.credits_signature=item.form.state==='present'?item.form.signature:null;
  }
  const lateRevisions=await personRevisionsLater(db,item);
  const modeAfter=await personMode(db);
  if(!samePersonMode(pinned,modeAfter))throw failed('person_reader_moved');
  const displaySame=ownerBefore===ownerAfter&&lateRevisions;
  record.revision=revisionBefore.get(id)??0;record.generation=gate.generation;
  record.inputCoherent=displaySame;
  if(!displaySame){record.modelInputDigest=null;record.inputReason='display_moved';}
  return record;
 });
 chunk.forEach((id,at)=>out.set(id,closing[at]));
 const modeClose=await personMode(db);
 if(!samePersonMode(pinned,modeClose))throw failed('person_reader_moved');
 return out;
}
const group=rows=>{const out=new Map();for(const row of rows){if(!out.has(row.film_id))out.set(row.film_id,[]);out.get(row.film_id).push(row);}return out;};
// true when no credited Person's revision moved since the Film's names were read (a Person name change goes through the canonical Person writers, which bump the Person revision)
async function personRevisionsLater(db,item){
 const now=await personRevisions(db,item.people);
 for(const id of item.people)if((now.get(id)??0)!==(item.personRevisions.get(id)??0))return false;
 return true;
}

// Returns a Map filmId -> record for every id asked. `env` is the Worker environment ({DB}) the canonical reader takes. A key that is not a film.id is refused whole (`prediction_model_input_invalid_id`: admission resolves
// historical keys first). A failure of the shared authority (marker not open or moved, owner evidence unavailable) refuses the call with its typed code. A failure of a read that belongs to one Film is isolated to it: the
// failing Film becomes `unknown` (`read_failed`, with its error code, an honest incomplete result) and its neighbours are served unchanged; a failing chunk statement is retried Film by Film. There is no cap on credits
// and no truncation: a cast is read in pages. States: `ready` (stable: the material basis is coherent; inputCoherent: the batch input is too), `refused` (redirected, cycle, identity_conflict, retired), `unknown`
// (revision_moved, identity_moved, read_failed), `not_found`.
export async function readModelInputs(env,filmIds,options={}){
 const creditPage=options.creditPage===undefined?CREDIT_PAGE:options.creditPage;
 if(!Number.isInteger(creditPage)||creditPage<1||creditPage>1000)throw failed('prediction_model_input_invalid_option');
 const ids=uniq((filmIds||[]).map(String));
 for(const id of ids)if(!id.startsWith('film:'))throw failed('prediction_model_input_invalid_id');
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const pinned=await personMode(db);
 const out=new Map();
 await inOrder(batches(ids,FILM_CHUNK),async chunk=>{
  try{for(const [id,record] of await readChunk(env,db,chunk,{creditPage,pinned}))out.set(id,record);}
  catch(error){
   if(GATE_ERRORS.has(error.code))throw error;
   if(chunk.length===1){out.set(chunk[0],unknownRecord(chunk[0],'read_failed',error));return;}
   for(const id of chunk){
    try{for(const [key,record] of await readChunk(env,db,[id],{creditPage,pinned}))out.set(key,record);}
    catch(single){if(GATE_ERRORS.has(single.code))throw single;out.set(id,unknownRecord(id,'read_failed',single));}
   }
  }
 });
 const closed=await personMode(db);
 if(!samePersonMode(pinned,closed))throw failed('person_reader_moved');
 return new Map(ids.filter(id=>out.has(id)).map(id=>[id,out.get(id)]));
}
