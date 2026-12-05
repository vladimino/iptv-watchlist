// AIR-833 (node P3 of ADR 0245, sections 5, 7, 14). The canonical model-input adapter of Predictions and the material basis.
//
// DORMANT: nothing in the Worker imports this module. The runner, the batch manifest and the queue builders still read the legacy film objects; P5 (planner), P6 (runner) and P10 (baseline)
// consume the contract below. It reads D1 only, never R2, programme, admission payload, watchlist, ratings, EPG or a model, writes nothing, and calls no network. It never runs on a GET path.
//
// What it owns: the mapping from canonical Film facts to the existing `modelMetadata` shape, the material classification of ADR 0245 decision 7, and a deterministic material basis built from
// the authoritative per-field digests. What it does not own: metadata (AIR-769 / ADR 0244 enrichment owns it), readiness (derived by that domain), roles of a basis (`generated_with` is written by
// the version that was generated, `observed_baseline` by P10; this module never assigns a role), a stored projection or any persisted state.
import {sha256Hex,valueDigest,normalizeValue} from './film-metadata-provenance.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {CREDIT_NAME_SQL,failed,many} from './film-person-authority.js';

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

// ---- field-by-field source mapping (ADR 0245 decision 5: "states per field which canonical source supplies it and what a missing field means") ---------------------------------------------
// state of a field in a record:
//   present  the owning row was read and holds a usable value
//   missing  the owning row was read (or the Film has no such row) and holds no value; this is NOT proof that the fact does not exist
//   unknown  the read of the owning fact could not be completed or its provenance contradicts the stored value; never fresh, never stale by itself
// `explicit_absent` (proven absence) is not produced: no canonical source records it today (gap G1), and the adapter never infers it from an empty value.
export const FIELD_SOURCES=Object.freeze({
 originalTitle:{shape:'original',material:true,table:'film',column:'original_title',provenance:null,digest:'value digest of the stored text',missing:'film.original_title is NULL or blank',coverage:'film row only; no provenance row, no recorded change time (gap G2)'},
 year:{shape:'year',material:true,table:'film_metadata',column:'year',provenance:'film_metadata_field(year)',digest:'film_metadata_field.value_digest, else the value digest of the stored value',missing:'no film_metadata row, or year NULL',coverage:'field row bound to the stored value when metadata provenance is enforced'},
 runtime:{shape:'runtime',material:true,table:'film_metadata',column:'runtime',provenance:'film_metadata_field(runtime)',digest:'film_metadata_field.value_digest, else the value digest of the stored value',missing:'no film_metadata row, or runtime NULL',coverage:'as year'},
 synopsis:{shape:'synopsis',material:true,table:'film_metadata',column:'synopsis',provenance:'film_metadata_field(synopsis)',digest:'film_metadata_field.value_digest, else the value digest of the stored value',missing:'no film_metadata row, or synopsis NULL or blank',coverage:'as year; the language of the synopsis is provenance, not part of the basis'},
 genres:{shape:'genres',material:true,table:'film_metadata',column:'genres_json',provenance:'film_metadata_field(genres)',digest:'film_metadata_field.value_digest, else the value digest of the stored array',missing:'no film_metadata row, or an empty array',coverage:'as year'},
 directors:{shape:'directors',material:true,table:'film_person_credit',column:'role=director ordered by ordinal; person_id',provenance:null,digest:'digest of the ordered person ids; the people version of film_metadata rides beside it',missing:'no director credit rows',coverage:'credit rows of the Film; names are display (effective localization), identity is person_id (gap G3: no recorded credit change time)'},
 actors:{shape:'actors',material:true,table:'film_person_credit',column:'role=actor ordered by ordinal; person_id',provenance:null,digest:'as directors',missing:'no actor credit rows',coverage:'as directors'},
 localizedTitle:{shape:'title',material:false,table:'film_dimension',column:'localization value (reviewed over provisional), else film.original_title',provenance:null,digest:null,missing:'no usable localization and no original title',coverage:'presentation: never in the basis'},
 poster:{shape:null,material:false,table:'film_metadata',column:'poster',provenance:'film_metadata_field(poster)',digest:null,missing:'not part of the model input shape',coverage:'presentation: not in the shape, never in the basis'},
 sourceUrls:{shape:'letterboxdUri,tmdbUri',material:false,table:'film_metadata.url, film_external_id',column:'url (https://letterboxd.com/ only); tmdb trusted non-conflicting claim',provenance:'film_metadata_field(url)',digest:null,missing:'no URL or no single trusted claim',coverage:'navigation: never in the basis'},
 searchAliases:{shape:null,material:false,table:'film_alias/localization sources',column:'-',provenance:null,digest:null,missing:'not part of the model input shape',coverage:'navigation: never read, never in the basis'},
});
// Known gaps recorded for the Enrichment owner (AIR-769) and the cutover (X2). None is closed by inventing a permanent projection here.
export const KNOWN_GAPS=Object.freeze([
 {id:'G1',text:'No canonical source records proven absence of a metadata field or of credits; an empty value is reported as `missing`, never as `explicit_absent`.'},
 {id:'G2',text:'film.original_title has no film_metadata_field row: its digest is the value digest of the stored text, and it has no recorded change time or tier.'},
 {id:'G3',text:'Credits have no per-Film credit version or change time beyond film_metadata.people_version (nullable); the credit digest is computed from the ordered person ids of one bounded indexed read.'},
 {id:'G4',text:'film_metadata_field covers year, runtime, synopsis, poster, url and genres only, and exists only when migration 0049 is applied; without a row the digest is computed from the stored value with the same digest contract.'},
]);

export const BASIS_VERSION=1;
export const FILM_CHUNK=50;               // films per statement: one json_each bind, bounded by the D1 parameter limit, never a stop condition
export const CREDIT_ROW_BUDGET=400;       // credit rows per film in one chunk read; above it the read is refused (typed), never truncated
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'&&value.trim()!==''?value:null;
const digestOfIds=ids=>sha256Hex(canonicalJson({credits:ids}));

// ---- pure builder ------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// snapshot: {filmId, film:{originalTitle}|null, metadata:{year,runtime,synopsis,poster,url,genres,peopleVersion}|null, fieldRows:{[field]:{valueDigest,tier,source,observedAt,updatedAt}}|null (null: provenance schema absent),
//            credits:{directors:[{personId,name}],actors:[...]}|null (null: not read), localizedTitle, tmdbId, unreadable:[field names whose read failed]}
export function buildModelInput(snapshot){
 const {filmId}=snapshot,unreadable=new Set(snapshot.unreadable||[]);
 if(!snapshot.film)return {filmId,filmFound:false,metadataRowPresent:false,modelMetadata:null,fields:{},coverage:{material:{total:MATERIAL_FIELDS.length,present:0,missing:[],unknown:[...MATERIAL_FIELDS]}},basis:null,materialInputDigest:null,modelInputDigest:null};
 const metadata=snapshot.metadata,rows=snapshot.fieldRows,fields={};
 const scalar=(name,field,value,rowField)=>{
  const row=rows&&rowField?rows[rowField]:null,source=FIELD_SOURCES[name];
  if(unreadable.has(name))return fields[name]={state:'unknown',value:null,digest:null,digestSource:null,reason:'read_failed',source:source.table+'.'+source.column};
  const stored=normalizeValue(field,value),digest=stored===null?null:valueDigest(stored);
  if(stored===null)return fields[name]={state:'missing',value:null,digest:null,digestSource:null,reason:metadata||name==='originalTitle'?'empty':'no_metadata_row',source:source.table+'.'+source.column};
  // The provenance row is bound to the stored value by value_digest. A row that does not equal the digest of the stored value contradicts it: the value is still what the model would read, but the evidence is unknown.
  if(row&&row.valueDigest!==digest)return fields[name]={state:'unknown',value:stored,digest,digestSource:'stored_value',reason:'provenance_mismatch',source:source.table+'.'+source.column,tier:row.tier??null,observedAt:row.observedAt??null,updatedAt:row.updatedAt??null};
  return fields[name]={state:'present',value:stored,digest,digestSource:row?'field_row':'stored_value',source:source.table+'.'+source.column,tier:row?.tier??null,observedAt:row?.observedAt??null,updatedAt:row?.updatedAt??null};
 };
 scalar('originalTitle','originalTitle',snapshot.film.originalTitle,null);
 scalar('year','year',metadata?.year,'year');
 scalar('runtime','runtime',metadata?.runtime,'runtime');
 scalar('synopsis','synopsis',metadata?.synopsis,'synopsis');
 scalar('genres','genres',metadata?.genres,'genres');
 for(const [name,role] of [['directors','directors'],['actors','actors']]){
  const source=FIELD_SOURCES[name],list=snapshot.credits?snapshot.credits[role]:null;
  if(!list||unreadable.has(name)){fields[name]={state:'unknown',value:null,digest:null,digestSource:null,reason:'read_failed',source:source.table};continue;}
  if(!list.length){fields[name]={state:'missing',value:[],digest:null,digestSource:null,reason:'empty',source:source.table};continue;}
  const names=list.map(credit=>text(credit.name)).filter(Boolean);
  fields[name]={state:'present',value:names,personIds:list.map(credit=>credit.personId),digest:digestOfIds(list.map(credit=>credit.personId)),digestSource:'credit_rows',source:source.table,namesMissing:list.length-names.length};
 }
 const title=text(snapshot.localizedTitle)??text(snapshot.film.originalTitle);
 const original=fields.originalTitle.value;
 const url=text(metadata?.url),uri=url&&url.startsWith('https://letterboxd.com/')?url:null;
 const modelMetadata={
  id:filmId,letterboxdUri:uri,tmdbUri:snapshot.tmdbId?'https://www.themoviedb.org/movie/'+snapshot.tmdbId:null,
  title,original,year:fields.year.value??null,genres:fields.genres.value??[],synopsis:fields.synopsis.value??null,
  directors:fields.directors.value??[],actors:fields.actors.value??[],runtime:fields.runtime.value??null,
 };
 const material=Object.fromEntries(MATERIAL_FIELDS.map(name=>[name,{digest:fields[name].digest,state:fields[name].state}]));
 const peopleVersion=Number.isInteger(metadata?.peopleVersion)?metadata.peopleVersion:null;
 // The basis carries no role: the writer of a version records `generated_with`, P10 `observed_baseline`. `digest` is the comparison key over the material field digests (not over display fields and not over peopleVersion).
 const basis={basisVersion:BASIS_VERSION,fields:material,credits:{peopleVersion},digest:sha256Hex(canonicalJson({basisVersion:BASIS_VERSION,fields:Object.fromEntries(MATERIAL_FIELDS.map(name=>[name,fields[name].digest]))}))};
 const present=MATERIAL_FIELDS.filter(name=>fields[name].state==='present');
 return {
  filmId,filmFound:true,metadataRowPresent:!!metadata,modelMetadata,fields,
  coverage:{material:{total:MATERIAL_FIELDS.length,present:present.length,missing:MATERIAL_FIELDS.filter(name=>fields[name].state==='missing'),unknown:MATERIAL_FIELDS.filter(name=>fields[name].state==='unknown')}},
  basis,
  // two digests with two roles (decision 7): the batch-level input check hashes everything the model is shown (it moves with a display title), committed freshness compares the material basis only
  materialInputDigest:sha256Hex(canonicalJson(materialShapeOf(modelMetadata))),
  modelInputDigest:sha256Hex(canonicalJson(modelMetadata)),
 };
}
// The material part of the shape (what the model knows about the work, without presentation fields and without the id).
export const materialShapeOf=m=>({original:m.original,year:m.year,genres:m.genres,synopsis:m.synopsis,directors:m.directors,actors:m.actors,runtime:m.runtime});

// ---- basis comparison (pure; the indexed comparison of decision 7) ------------------------------------------------------------------------------------------------------------------
// stored: a recorded basis ({basisVersion, fields:{name:{digest,state}}}) or null (a legacy version without one). Returns status `same`, `changed` or `unknown` and the changed and unknown field names.
// `unknown` is never fresh-by-claim and never stale-by-claim; it is what a selection predicate must keep as possibly needing work. A role (generated_with, observed_baseline) does not change the comparison.
export function compareBasis(stored,current){
 if(!current||!current.fields)return {status:'unknown',changed:[],unknown:[...MATERIAL_FIELDS],reason:'current_unavailable'};
 if(!stored||!plain(stored.fields))return {status:'unknown',changed:[],unknown:[...MATERIAL_FIELDS],reason:'no_recorded_basis'};
 if(stored.basisVersion!==current.basisVersion)return {status:'unknown',changed:[],unknown:[...MATERIAL_FIELDS],reason:'basis_version_differs'};
 const changed=[],unknown=[];
 for(const name of MATERIAL_FIELDS){
  const a=stored.fields[name],b=current.fields[name];
  if(!a||!b||a.state==='unknown'||b.state==='unknown'){unknown.push(name);continue;}
  if((a.digest??null)!==(b.digest??null))changed.push(name);
 }
 // a proven difference stands even where another field is unknown
 return {status:changed.length?'changed':unknown.length?'unknown':'same',changed,unknown,reason:null};
}

// ---- reader (bounded, indexed, by film.id; D1 only) ---------------------------------------------------------------------------------------------------------------------------------------
const FILM_SQL='SELECT f.id AS film_id,f.original_title AS original_title,m.film_id AS metadata_film,m.year AS year,m.runtime AS runtime,m.synopsis AS synopsis,m.poster AS poster,m.url AS url,m.genres_json AS genres_json,m.people_version AS people_version FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))';
const FIELD_SQL='SELECT film_id,field,tier,source,value_digest,observed_at,updated_at FROM film_metadata_field WHERE film_id IN (SELECT value FROM json_each(?))';
const CREDIT_SQL=`SELECT c.film_id AS film_id,c.role AS role,c.ordinal AS ordinal,c.person_id AS person_id,${CREDIT_NAME_SQL('c.person_id')} AS name FROM film_person_credit c WHERE c.film_id IN (SELECT value FROM json_each(?)) ORDER BY c.film_id,c.role,c.ordinal LIMIT ?`;
const TITLE_SQL="SELECT d.film_id AS film_id,d.value AS value FROM film_dimension d WHERE d.dimension='localization' AND d.status IN ('provisional','reviewed') AND d.value IS NOT NULL AND trim(d.value)<>'' AND d.film_id IN (SELECT value FROM json_each(?)) ORDER BY d.film_id,CASE d.status WHEN 'reviewed' THEN 0 ELSE 1 END";
const TMDB_SQL="SELECT film_id,value,trusted,conflicting FROM film_external_id WHERE scheme='tmdb' AND film_id IN (SELECT value FROM json_each(?))";
// The statements, for tests that prove which tables the adapter reads and that every one is an indexed read by film.id.
export const READ_STATEMENTS=Object.freeze({film:FILM_SQL,fieldRows:FIELD_SQL,credits:CREDIT_SQL,localizedTitle:TITLE_SQL,tmdb:TMDB_SQL});
const noTable=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));
const parse=value=>{if(value==null)return null;try{return JSON.parse(value);}catch{return undefined;}};

// Returns a Map filmId -> record of buildModelInput for every id asked. No fallback to a whole document: a Film that does not exist is `filmFound:false`, a read that fails is a typed refusal
// (`prediction_model_input_unavailable`) and never a partial answer; a credit read that exceeds its budget is refused whole (`prediction_model_input_too_large`), never truncated.
export async function readModelInputs(db,filmIds){
 const ids=[...new Set((filmIds||[]).map(String))];
 for(const id of ids)if(!id.startsWith('film:'))throw failed('prediction_model_input_invalid_id');
 const out=new Map();
 for(let at=0;at<ids.length;at+=FILM_CHUNK){
  const chunk=ids.slice(at,at+FILM_CHUNK),bind=JSON.stringify(chunk);
  let films,fieldRows,credits,titles,tmdb,provenanceSchema=true;
  try{
   films=await many(db,FILM_SQL,[bind]);
   fieldRows=await many(db,FIELD_SQL,[bind]).catch(error=>{if(noTable(error)){provenanceSchema=false;return [];}throw error;});
   credits=await many(db,CREDIT_SQL,[bind,chunk.length*CREDIT_ROW_BUDGET+1]);
   titles=await many(db,TITLE_SQL,[bind]);
   tmdb=await many(db,TMDB_SQL,[bind]);
  }catch(error){throw failed('prediction_model_input_unavailable',error);}
  if(credits.length>chunk.length*CREDIT_ROW_BUDGET)throw failed('prediction_model_input_too_large');
  const by=(rows,key=row=>row.film_id)=>{const map=new Map();for(const row of rows){const k=key(row);if(!map.has(k))map.set(k,[]);map.get(k).push(row);}return map;};
  const filmBy=new Map(films.map(row=>[row.film_id,row])),fieldBy=by(fieldRows),creditBy=by(credits),titleBy=by(titles),tmdbBy=by(tmdb);
  for(const id of chunk){
   const row=filmBy.get(id);
   if(!row){out.set(id,buildModelInput({filmId:id,film:null}));continue;}
   const unreadable=[];
   let genres=null;
   if(row.metadata_film){genres=parse(row.genres_json);if(genres===undefined){genres=null;unreadable.push('genres');}}
   const list=role=>(creditBy.get(id)||[]).filter(credit=>credit.role===role).map(credit=>({personId:credit.person_id,name:credit.name}));
   const claims=(tmdbBy.get(id)||[]),owned=claims.filter(claim=>Number(claim.trusted)===1&&Number(claim.conflicting)===0);
   const tmdbId=owned.length===1&&claims.length===1&&/^[1-9]\d{0,11}$/.test(String(owned[0].value))?String(owned[0].value):null;
   const rowsOf=provenanceSchema?Object.fromEntries((fieldBy.get(id)||[]).map(field=>[field.field,{valueDigest:field.value_digest,tier:field.tier,source:field.source,observedAt:field.observed_at,updatedAt:field.updated_at}])):null;
   out.set(id,buildModelInput({
    filmId:id,film:{originalTitle:row.original_title},
    metadata:row.metadata_film?{year:row.year,runtime:row.runtime,synopsis:row.synopsis,poster:row.poster,url:row.url,genres,peopleVersion:row.people_version}:null,
    fieldRows:rowsOf,credits:{directors:list('director'),actors:list('actor')},
    localizedTitle:(titleBy.get(id)||[])[0]?.value??null,tmdbId,unreadable,
   }));
  }
 }
 return out;
}
