// The display title of a Ratings change (ADR 0243 decisions 2, 9 and 10).
// A Letterboxd id or `tmdb_<n>` is resolved by the existing typed identity read. When that verdict is `found`, the title
// is the shared `displayTitles` answer for that same Film: the current owner evidence, then reviewed, then automatic,
// including when the stored localization projection is stale. An owner conflict elects no title and falls back to nothing.
// A Film with no tier, and an id that is absent, unverified, conflicting or retired, gets no title. A redirect is not
// labelled with the survivor's title: the year and the TMDB claim are the requested id's, so pairing them with the
// survivor would name two Films, and the title is withheld. A found verdict's year is the proven Film's own metadata
// row, addressed by film.id. Its movie id is emitted only when that verdict's one authorized movie is also the facts
// row's one current trusted movie. An empty, retired or ambiguous current set withholds the title and does not emit the
// earlier movie. A Film with no movie claim on either read still takes its title. A spelling-keyed
// metadata map is not that proof: it can overwrite one requested id with another Film. Nothing here admits a Film,
// writes a claim or emits a permalink. The metadata row's own title is not used. One gate covers identity, the exact
// film facts and every title chunk. Reads only.
import {catalogFilmFactsById,catalogReaderGate,catalogReaderStill} from './canonical-catalog-reader.js';
import {CANONICAL_READ_MAX_IDS,displayTitles} from './canonical-read-model.js';
import {createStatementBudget,IDENTITY_GATE_STATEMENTS,IDENTITY_MAX_ROUNDS,resolveFilmIdentityBatch} from './film-aggregate-resolver.js';

// Reasons the Ratings step already retries. `identity_moved` is the resolver's name for a generation that moved during the capture.
const REFUSAL={
 film_person_held:'film_person_held',
 film_person_unavailable:'film_person_unavailable',
 film_person_generation_moved:'film_person_generation_moved',
 canonical_read_unavailable:'canonical_read_unavailable',
 canonical_read_not_authoritative:'canonical_read_not_authoritative',
 identity_moved:'film_person_generation_moved',
 budget_exceeded:'canonical_read_unavailable',
};
const TMDB=/^[1-9]\d{0,11}$/;
const blank={title:null,titleTier:null,titleSource:null,titleConflict:null};

function refuse(reason){
 const code=REFUSAL[reason]||'canonical_read_unavailable';
 const error=new Error(code);
 error.code=code;
 throw error;
}
function titleOf(resolved){
 if(resolved?.tier==='owner_conflict')return {title:null,titleState:'title_conflict',titleTier:'owner_conflict',titleSource:null,titleConflict:(resolved.ownerConflict||[]).map(item=>({value:item.value}))};
 if(typeof resolved?.value==='string'&&resolved.value.trim())return {title:resolved.value.trim(),titleState:'resolved',titleTier:resolved.tier??null,titleSource:resolved.source??null,titleConflict:null};
 return {...blank,titleState:'title_missing'};
}

// What GET /api/events may show for a ratings film that stored no title. A confirmed Film whose canonical title is a
// conflict, missing, or withheld (a redirect whose stored year and movie claim still describe the source Film) keeps
// that emptiness: the rated-admission receipt is not a fallback title. An id the resolver did not confirm may still
// show the receipt title, which is the historical label of a verified admission and not a new link.
const CLOSED=new Set(['title_conflict','title_missing','withheld']);
export function ratingsPresentedTitle(label,receiptTitle){
 if(CLOSED.has(label?.titleState))return null;
 const own=typeof label?.title==='string'&&label.title.trim()?label.title.trim():null;
 if(own)return own;
 return typeof receiptTitle==='string'&&receiptTitle.trim()?receiptTitle.trim():null;
}

// Map of the requested id to {title, titleState, titleTier, titleSource, titleConflict, year, tmdb}.
// `titleState` is `resolved`, `title_conflict`, `title_missing` or `unresolved`. Callers that store an event copy
// `title`, `year` and `tmdb` only, so the stored shape is unchanged.
export async function ratingsFilmLabels(env,ids){
 const wanted=[...new Set((ids||[]).map(id=>String(id??'')).filter(Boolean))];
 const out=new Map();
 if(!wanted.length)return out;
 const gate=await catalogReaderGate(env);
 if(gate.mode!=='d1')refuse('canonical_read_not_authoritative');
 // The whole label is one generation. Each collaborator re-checks its own snapshot; a collaborator that completes
 // entirely on a later open generation would otherwise mix with the metadata captured above. An all-invalid identity
 // batch reports no generation and is not a move.
 const sameGeneration=generation=>{if(generation!=null&&generation!==gate.generation)refuse('film_person_generation_moved');};
 // Identity first. Year is read afterwards by the proven film.id only. A physical row that shares the requested
 // spelling, and a metadata map that copies one Film onto another id, cannot lend their year or movie claim.
 const identity=await resolveFilmIdentityBatch(env,wanted,{budget:createStatementBudget(IDENTITY_GATE_STATEMENTS+wanted.length*IDENTITY_MAX_ROUNDS)});
 sameGeneration(identity?.generation);
 const filmOf=new Map(),withheld=new Map(),filmIds=[];
 const oneMovie=list=>{const movies=(Array.isArray(list)?list:[]).map(value=>String(value)).filter(value=>TMDB.test(value));return movies.length===1?movies[0]:null;};
 const sameRow=(facts,filmId)=>{const row=filmId&&facts.get(filmId);return row&&row.filmId===filmId?row:null;};
 wanted.forEach((id,index)=>{
  const result=identity.results[index];
  if(!result)refuse('canonical_read_unavailable');
  if(result.verdict==='unavailable')refuse(result.reason);
  // A redirect's survivor title belongs to another Film. The year and movie claim below are the source Film's,
  // addressed by the film id the verdict names, so the survivor title is withheld. The stored id is unchanged.
  if(result.verdict==='redirected'&&typeof result.filmId==='string'){
   const source=Array.isArray(result.redirectedFrom)?result.redirectedFrom[0]:null;
   withheld.set(id,typeof source==='string'?source:null);
   if(typeof source==='string')filmIds.push(source);
  }else if(result.verdict==='found'&&typeof result.filmId==='string'){
   filmOf.set(id,{filmId:result.filmId,tmdb:oneMovie(result.authorized?.tmdb_movie)});
   filmIds.push(result.filmId);
  }
 });
 const facts=await catalogFilmFactsById(env,filmIds,gate);
 const films=[...new Set([...filmOf.values()].map(item=>item.filmId))],titles=new Map();
 for(let at=0;at<films.length;at+=CANONICAL_READ_MAX_IDS){
  const answer=await displayTitles(env,films.slice(at,at+CANONICAL_READ_MAX_IDS));
  sameGeneration(answer?.generation);
  if(!(answer?.titles instanceof Map))refuse('canonical_read_unavailable');
  for(const [id,value] of answer.titles)titles.set(id,value);
 }
 await catalogReaderStill(env,gate);
 for(const id of wanted){
  if(withheld.has(id)){
   const source=sameRow(facts,withheld.get(id));
   out.set(id,{...blank,titleState:'withheld',year:source?source.year:null,tmdb:source?oneMovie(source.tmdb):null});
   continue;
  }
  const proven=filmOf.get(id);
  if(!proven){out.set(id,{...blank,titleState:'unresolved',year:null,tmdb:null});continue;}
  const row=sameRow(facts,proven.filmId);
  // The movie id leaves this function only when both reads name that one movie. An empty, retired or ambiguous current
  // set is not equality, so the earlier movie and the new title are withheld. A Film with no movie on either read is
  // still named.
  const current=row?oneMovie(row.tmdb):null;
  const agreed=proven.tmdb!=null&&current===proven.tmdb;
  const lidOnly=proven.tmdb==null&&!!row&&row.tmdb.length===0;
  if(!row||!(agreed||lidOnly)){out.set(id,{...blank,titleState:'withheld',year:row?row.year:null,tmdb:null});continue;}
  out.set(id,{...titleOf(titles.get(proven.filmId)),year:row.year,tmdb:agreed?current:null});
 }
 return out;
}
