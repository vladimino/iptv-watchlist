// The display title of a Ratings change (ADR 0243 decisions 2, 9 and 10).
// A Letterboxd id or `tmdb_<n>` is resolved by the existing typed identity read. When that verdict is `found`, the title
// is the shared `displayTitles` answer for that same Film: the current owner evidence, then reviewed, then automatic,
// including when the stored localization projection is stale. An owner conflict elects no title and falls back to nothing.
// A Film with no tier, and an id that is absent, unverified, conflicting or retired, gets no title. A redirect is not
// labelled with the survivor's title: the year and the TMDB claim are the requested id's, so pairing them with the
// survivor would name two Films, and the title is withheld. Nothing here admits a Film, writes a claim or emits a
// permalink. The metadata row's own title is not used. One gate covers metadata, identity and every title chunk.
// Reads only.
import {catalogMetadataFromD1,catalogReaderGate,catalogReaderStill} from './canonical-catalog-reader.js';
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
 const meta=await catalogMetadataFromD1(env,wanted,gate);
 // One identity capture for the whole request. The budget is the resolver's own ceiling (one gate, then a full round-set
 // per id in the worst split). Ids that share a capture spend one statement per round, not one per id.
 const identity=await resolveFilmIdentityBatch(env,wanted,{budget:createStatementBudget(IDENTITY_GATE_STATEMENTS+wanted.length*IDENTITY_MAX_ROUNDS)});
 sameGeneration(identity?.generation);
 const filmOf=new Map(),withheld=new Set();
 wanted.forEach((id,index)=>{
  const result=identity.results[index];
  if(!result)refuse('canonical_read_unavailable');
  if(result.verdict==='unavailable')refuse(result.reason);
  // A redirect's survivor title belongs to another Film. The year and movie claim below are the requested id's, so
  // the survivor title is withheld rather than paired with them. The stored id is unchanged and no permalink is added.
  if(result.verdict==='redirected'&&typeof result.filmId==='string')withheld.add(id);
  else if(result.verdict==='found'&&typeof result.filmId==='string')filmOf.set(id,result.filmId);
 });
 const films=[...new Set(filmOf.values())],titles=new Map();
 for(let at=0;at<films.length;at+=CANONICAL_READ_MAX_IDS){
  const answer=await displayTitles(env,films.slice(at,at+CANONICAL_READ_MAX_IDS));
  sameGeneration(answer?.generation);
  if(!(answer?.titles instanceof Map))refuse('canonical_read_unavailable');
  for(const [id,value] of answer.titles)titles.set(id,value);
 }
 await catalogReaderStill(env,gate);
 for(const id of wanted){
  const film=meta[id]&&typeof meta[id]==='object'?meta[id]:null;
  const year=film&&Number.isInteger(film.year)?film.year:null;
  const tmdb=film&&film.tmdbId!=null&&TMDB.test(String(film.tmdbId))?String(film.tmdbId):null;
  const named=withheld.has(id)?{...blank,titleState:'withheld'}:filmOf.has(id)?titleOf(titles.get(filmOf.get(id))):{...blank,titleState:'unresolved'};
  out.set(id,{...named,year,tmdb});
 }
 return out;
}
