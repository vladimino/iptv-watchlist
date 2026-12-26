// AIR-861: publication and Discovery always need the typed source reference columns of migration 0069 and the binding module. A test about Discovery mechanics on a partial chain (no canonical Film tables) uses
// this file: it adds the columns and installs a STAND-IN binding whose verdict is the fixture's own notion of a known Film (a sealed programme member with that TMDB id, or a current movie admission). Identity
// verdicts themselves are covered by tests/availability-binding*.mjs with the real module.
import {sqliteSync} from './sqlite-session.mjs';

export function addRefColumns(file){
 const run=text=>sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<26});
 const have=String(run("SELECT name FROM pragma_table_info('published_epg_show') UNION ALL SELECT 'stage:'||name FROM pragma_table_info('published_epg_stage_row');").stdout).split('\n');
 const statements=[];
 if(!have.some(name=>name.startsWith('stage:'))||!have.includes('film_id'))return;                              // a chain without the published EPG tables needs nothing
 for(const column of ['source_lid','source_tmdb','canonical_film_id'])if(!have.includes(column))statements.push('ALTER TABLE published_epg_show ADD COLUMN '+column+' TEXT;');
 for(const column of ['source_lid','source_tmdb'])if(!have.includes('stage:'+column))statements.push('ALTER TABLE published_epg_stage_row ADD COLUMN '+column+' TEXT;');
 if(statements.length){const result=run(statements.join('\n'));if(result.status!==0)throw new Error(result.stderr);}
}

// One round trip per resolve call (tests count them): the pinned run's sealed programme text and the current movie admissions of the asked TMDB ids.
async function knowledge(db,tuples){
 const wanted=JSON.stringify(tuples.map(tuple=>String(tuple.tmdb)));
 const rows=(await db.prepare("SELECT 'document' AS kind, d.ordinal AS n, d.payload_json AS a, NULL AS b FROM published_epg_document d JOIN published_epg_authority p ON p.programme_run_id=d.programme_run_id WHERE p.id=1 AND d.kind='programme' UNION ALL SELECT 'admission', 0, film_id, tmdb_id FROM discovery_admission WHERE media_kind='movie' AND state='current' AND tmdb_id IN (SELECT value FROM json_each(?)) ORDER BY kind, n").bind(wanted).all()).results;
 const text=rows.filter(row=>row.kind==='document').map(row=>row.a).join('');
 const films=text?JSON.parse(text).films||[]:[],admitted=new Set(rows.filter(row=>row.kind==='admission'&&row.a==='tmdb_'+row.b).map(row=>String(row.b)));
 // A member without a Letterboxd-grammar id has no `lid` in its tuple.
 return ({lid,tmdb})=>films.some(film=>(lid!=null?String(film.id)===lid:!/^([A-Za-z0-9]+|tmdb_\d+)$/.test(String(film.id)))&&String(film.tmdbId)===tmdb)||(lid==null&&admitted.has(tmdb));
}
export const standInBinding={
 ATTACH_STATEMENT_BYTES:90000,
 statementBytes:([sql,params])=>sql.length+params.join('').length,
 async resolveAttachments(source,tuples){
  const db=typeof source.prepare==='function'?source:source.DB,attached=[],unattached=[];
  const known=await knowledge(db,tuples);
  for(const tuple of tuples){
   if(known(tuple))attached.push({...tuple,survivor:'film:tmdb_'+tuple.tmdb});else unattached.push({...tuple,reason:'unresolved'});
  }
  return {attached,unattached,statements:0};
 },
 singlePlan:()=>'plan',
 singlePlanValiditySql:parameter=>'('+parameter+' IS NOT NULL)',
 buildPlans:items=>items.length?['plan']:[],
 buildPlansDetailed:()=>({plans:[],oversize:[]}),
 binderStatement:()=>null,
};
export function useStandInBinding(){globalThis.availabilityBindingApi=()=>standInBinding;}

// Opens the canonical Film authority and gives a Film its trusted TMDB claim, for tests that resolve with the REAL binder.
export function seedBindableFilm(file,id,tmdb){
 const result=sqliteSync(['-bail',file],{input:`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('${id}','tmdb','${tmdb}',1,0); INSERT INTO canonical_revision (kind, id, revision, updated_at) VALUES ('film','${id}',1,'2026-12-01T00:00:00.000Z');`,encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
}

// Settlement mechanics: the showing proof reads typed rows only; this stand-in binder confirms a row's TMDB reference for its canonical Film.
export const settleStubBinding={
 resolveAttachments:async(source,tuples)=>({attached:tuples.filter(t=>t.tmdb!=null).map(t=>({lid:t.lid??null,tmdb:t.tmdb,survivor:'film:tmdb_'+t.tmdb})),unattached:[]}),
 buildPlans:items=>items.length?[JSON.stringify({t:items.map(i=>[i.lid??null,i.tmdb??null,i.survivor])})]:[],
 singlePlanValiditySql:parameter=>'('+parameter+' IS NOT NULL)',
};
