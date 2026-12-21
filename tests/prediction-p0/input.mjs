// AIR-810: canonical model input and the legacy baseline B1 (ADR 0245 decisions 5 and 7, owner decision D-B = B1).
//
// STATUS: test oracle written from the accepted text. P3 delivers the canonical model-input adapter, the material field classification and the basis; P10 the baseline.
// The material classification below is the table of decision 7 and is verified against field semantics there; changing it needs an ADR amendment.
import {DAY,T0,contentHash} from './det.mjs';

export const MATERIAL_FIELDS=Object.freeze(['genres','year','runtime','synopsis','directors','actors','originalTitle']);
export const DISPLAY_ONLY_FIELDS=Object.freeze(['localizedTitle','poster','sourceUrls','searchAliases']);
export const PRIORITY_ONLY_FIELDS=Object.freeze(['availability','shows','lanes','watchlistMembership','epgPublication']);

export function classifyField(name){
 if(MATERIAL_FIELDS.includes(name))return 'material'; // including an owner-tier change of any of them
 if(DISPLAY_ONLY_FIELDS.includes(name))return 'display_only';
 if(PRIORITY_ONLY_FIELDS.includes(name))return 'priority_only';
 throw new Error('unclassified field: '+name); // a new field must be classified before it can reach the model input
}

// A canonical Film as the model input adapter reads it: film_metadata, film_metadata_field and film_person_credit by film.id. `changedAt` is the field's recorded change time.
export function canonicalFilm(filmId,overrides={}){
 const field=(value,changedAt=T0-400*DAY,tier='canonical')=>({value,changedAt,tier});
 return {
  filmId,
  fields:{
   genres:field(['Crime','Thriller']),year:field(2011),runtime:field(112),synopsis:field('A heist goes wrong.'),
   directors:field(['Director A']),actors:field(['Actor A','Actor B']),originalTitle:field('Original Title'),
   localizedTitle:field('Локализованное название'),poster:field('poster-1.jpg'),sourceUrls:field(['https://example.org/p0/1']),searchAliases:field(['alias one']),
  },
  availability:{shows:[],lanes:[],watchlistMembership:false,epgPublication:null},
  ...overrides,
 };
}
export const fieldDigest=(name,value)=>contentHash({name,value});

// The value digests of the material fields: the input basis a version records as `generated_with`.
export function materialDigests(film){
 return Object.fromEntries(MATERIAL_FIELDS.map(name=>[name,fieldDigest(name,film.fields[name].value)]));
}
// The comparison key of the basis: an indexed per-Film comparison of stored digests with current digests, no catalog scan.
export const basisDigestOf=film=>contentHash(materialDigests(film));
// The canonical model input of the contract (the existing `modelMetadata` shape without the presentation fields): independent of EPG, availability, lanes and membership.
export function modelInputOf(film){
 const f=film.fields;
 return {original:f.originalTitle.value,year:f.year.value,genres:f.genres.value,synopsis:f.synopsis.value,directors:f.directors.value,actors:f.actors.value,runtime:f.runtime.value};
}

export function applyEdit(film,edit){
 const next=structuredClone(film);
 for(const [name,value] of Object.entries(edit.fields||{})){
  classifyField(name);
  next.fields[name]={value,changedAt:edit.at??T0,tier:edit.tier??'canonical'};
 }
 if(edit.availability)next.availability={...next.availability,...edit.availability};
 return next;
}

// What an edit does to a committed version whose recorded basis digest is `basis`.
export function evaluateEdit(before,after,basis=basisDigestOf(before)){
 const touched=Object.keys(after.fields).filter(name=>JSON.stringify(after.fields[name].value)!==JSON.stringify(before.fields[name].value));
 const kinds=new Set(touched.map(classifyField));
 const availabilityChanged=JSON.stringify(after.availability)!==JSON.stringify(before.availability);
 return {
  materialChange:kinds.has('material'),
  basisChanged:basisDigestOf(after)!==basis,
  modelInputChanged:JSON.stringify(modelInputOf(after))!==JSON.stringify(modelInputOf(before)),
  createsWork:basisDigestOf(after)!==basis, // the Film becomes a refresh candidate by the indexed basis comparison
  invalidates:false, // no version is invalidated by an edit; staleness is read, never written by the edit
  priorityChanged:availabilityChanged,
 };
}

const sc=(id,adr,description,edit,expected)=>({id,adr,description,edit,expected});
export const inputEditCases=[
 sc('localized_title','§7 display-only','A localized display title is presentation: no work, no invalidation.',{fields:{localizedTitle:'Другое название'}},{materialChange:false,basisChanged:false,modelInputChanged:false,createsWork:false,invalidates:false}),
 sc('poster','§7 display-only','A poster change is presentation.',{fields:{poster:'poster-2.jpg'}},{materialChange:false,basisChanged:false,modelInputChanged:false,createsWork:false,invalidates:false}),
 sc('source_url','§7 display-only','A source URL is navigation.',{fields:{sourceUrls:['https://example.org/p0/2']}},{materialChange:false,basisChanged:false,modelInputChanged:false,createsWork:false,invalidates:false}),
 sc('search_alias','§7 display-only','A search alias is navigation.',{fields:{searchAliases:['alias two']}},{materialChange:false,basisChanged:false,modelInputChanged:false,createsWork:false,invalidates:false}),
 ...[['genres',['Drama']],['year',2012],['runtime',130],['synopsis','A different plot.'],['directors',['Director B']],['actors',['Actor C']],['originalTitle','Another Original Title']].map(([field,value])=>
  sc('material_'+field,'§7 material','A change of '+field+' is model input content: the next model input changes and the Film becomes a refresh candidate.',{fields:{[field]:value}},{materialChange:true,basisChanged:true,modelInputChanged:true,createsWork:true,invalidates:false})),
 sc('owner_tier_synopsis','§7 owner-tier','An owner-tier change of a material field is never display-only.',{fields:{synopsis:'Owner synopsis.'},tier:'owner'},{materialChange:true,basisChanged:true,modelInputChanged:true,createsWork:true,invalidates:false}),
 sc('owner_tier_poster','§7 owner-tier','An owner-tier change of a non-material field stays non-material.',{fields:{poster:'owner.jpg'},tier:'owner'},{materialChange:false,basisChanged:false,modelInputChanged:false,createsWork:false,invalidates:false}),
 sc('epg_publication','§7 proof obligations / §15 EPG update','An EPG publication changes priority and availability and no model input and no basis.',{availability:{shows:[{channelId:'c1',start:T0}],lanes:['hot'],epgPublication:'p-2026-12-05',watchlistMembership:true}},{materialChange:false,basisChanged:false,modelInputChanged:false,createsWork:false,invalidates:false,priorityChanged:true}),
 sc('canonical_update_without_epg','§7 proof obligations / §15 canonical metadata update with no EPG publication','A canonical metadata write with no EPG publication changes the next model input and selects the Film.',{fields:{synopsis:'Corrected synopsis.',year:2010}},{materialChange:true,basisChanged:true,modelInputChanged:true,createsWork:true,invalidates:false,priorityChanged:false}),
];

// ---- B1: the legacy baseline --------------------------------------------------------------------------------------------------------------------------------
// version: {role:'generated_with'|null, generatedAt, basisDigest, boundVersionId}. fieldHistory: authoritative change times of material fields (recorded `changedAt`).
// provenStaleness: known incompatibility (ADR 0035 verdict) or an authoritative record of a material change AFTER the version was generated.
export function provenStaleness({version,film,verdict}){
 if(verdict==='stale')return 'known_incompatibility';
 const generated=Date.parse(version.generatedAt)||0;
 for(const name of MATERIAL_FIELDS)if(film.fields[name].changedAt>generated&&generated>0)return 'material_change_after_generation:'+name;
 return null;
}
// The decision for one legacy current version at baseline time. Staleness is evaluated BEFORE the baseline is written and is never hidden by it.
export function baselineDecision({version,film,verdict='compatible',pointerNow,pointerRead,baselineAt=T0}){
 if(version.role==='generated_with')return {status:'generated',selected:false,baseline:{written:false,reason:'generated_with_present'}};
 const proven=provenStaleness({version,film,verdict});
 if(proven)return {status:'proven_stale',selected:true,proof:proven,hiddenByBaseline:false,baseline:{written:false,reason:'staleness_proven_before_baseline'}};
 if(pointerRead!==undefined&&pointerNow!==undefined&&pointerRead!==pointerNow)return {status:'basis_unknown',selected:false,baseline:{written:false,reason:'pointer_moved_compare_and_set'}};
 return {status:'observed_unproven_interval',selected:false,massRegeneration:false,
  baseline:{written:true,role:'observed_baseline',observedAt:baselineAt,digest:basisDigestOf(film),claimsGeneratedWith:false}};
}
// After a baseline, a later material change is detected exactly as against a generated_with basis.
export const laterChangeDetected=(baselineDigest,film)=>basisDigestOf(film)!==baselineDigest;

const legacyVersion=(over={})=>({role:null,generatedAt:new Date(T0-200*DAY).toISOString(),basisDigest:null,boundVersionId:'v-legacy',...over});
export const baselineCases=[
 {id:'unknown_interval',adr:'§7 B1 case 2',description:'No evidence of a change: the version keeps observed_unproven_interval; neither fresh-by-claim nor stale; the baseline is observed, never generated_with; nothing regenerated.',
  input:()=>({version:legacyVersion(),film:canonicalFilm('film:tmdb:1'),verdict:'compatible'}),
  expected:{status:'observed_unproven_interval',selected:false,massRegeneration:false,baseline:{written:true,role:'observed_baseline',claimsGeneratedWith:false}}},
 {id:'proven_change_after_generation',adr:'§7 B1 case 1',description:'A material field recorded as changed after the version was generated: proven staleness selects the Film for ordinary refresh; the baseline never hides it.',
  input:()=>({version:legacyVersion(),film:canonicalFilm('film:tmdb:2',{fields:{...canonicalFilm('x').fields,synopsis:{value:'Rewritten',changedAt:T0-10*DAY,tier:'canonical'}}}),verdict:'compatible'}),
  expected:{status:'proven_stale',selected:true,hiddenByBaseline:false,baseline:{written:false,reason:'staleness_proven_before_baseline'}}},
 {id:'known_incompatibility',adr:'§7 B1 case 1',description:'Known ADR 0035 incompatibility is evaluated before the baseline: selected, not hidden.',
  input:()=>({version:legacyVersion(),film:canonicalFilm('film:tmdb:3'),verdict:'stale'}),
  expected:{status:'proven_stale',selected:true,hiddenByBaseline:false}},
 {id:'generated_with_untouched',adr:'§7 the baseline never overwrites an actual generated_with basis',description:'A version with a real generated_with basis is never touched by the baseline.',
  input:()=>({version:legacyVersion({role:'generated_with',basisDigest:'real'}),film:canonicalFilm('film:tmdb:4'),verdict:'compatible'}),
  expected:{status:'generated',selected:false,baseline:{written:false,reason:'generated_with_present'}}},
 {id:'baseline_races_pointer_change',adr:'§7 compare-and-set against the current pointer (P10)',description:'The pointer moved between the read and the write: the baseline is not written for a version that is no longer current.',
  input:()=>({version:legacyVersion(),film:canonicalFilm('film:tmdb:5'),verdict:'compatible',pointerRead:'v-1',pointerNow:'v-2'}),
  expected:{status:'basis_unknown',selected:false,baseline:{written:false,reason:'pointer_moved_compare_and_set'}}},
];
