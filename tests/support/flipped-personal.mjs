// The flipped Personal world (AIR-1039): Stage A/B recorded open and the facts, rating history and Diary held in the relational rows, the only place the readers look. Test-only SQL.
import crypto from 'node:crypto';
import {d1Standin} from '../d1-standin.mjs';
import * as PersonalStageB from '../../src/personal-stage-b-route.js';

const AT='2026-11-25T10:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
export const observationId=name=>crypto.createHash('sha256').update(String(name)).digest('hex');
export const stageSql=(stage,state='open',generation=1,flip=1)=>`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES (${q(stage)},${q(state)},${generation},${flip===null?'NULL':flip},${q(AT)}) ON CONFLICT(stage) DO UPDATE SET state=excluded.state,generation=excluded.generation,flip_generation=excluded.flip_generation;`;
export const FLIPPED_SQL=stageSql('A')+stageSql('B');
// The rating of one Film: `history` events {kind,at,value,id,previous?} and, unless `current` is false, the fact row that holds the last applied event.
export function ratingSql(filmId,history,{origin=filmId,current=true,source='owner'}={}){
 const rows=history.map((e,i)=>`INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) VALUES (${q(origin+'|'+e.kind+'|'+e.id+'|'+i)},${q(origin)},${q(filmId)},${q(e.kind)},0,${q(e.at)},${q(e.value)},${q(e.at)},${q(source)},NULL,${q(observationId(e.id))},${e.previous?1:0},${q(e.previous?.value)},${q(e.previous?.at)},${q(e.previous?source:null)},${q(e.previous?observationId(e.previous.id):null)});`);
 const last=history.at(-1);
 if(current&&last)rows.push(`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,rev,updated_at) VALUES (${q(filmId)},'rating',${q(last.value)},${q(last.at)},${q(source)},NULL,'tmdb:5',${q(observationId(last.id))},1,${q(last.at)}) ON CONFLICT(film_id,kind) DO UPDATE SET value=excluded.value,observed_at=excluded.observed_at,observation_id=excluded.observation_id,rev=rev+1;`);
 return rows.join('');
}
// The Diary of the Stage B rows, written by the real writer. Needs the ratings authority d1/open and Stage B open on `file`.
export async function putDiary(file,{history=null,state=null}){
 const env={DB:d1Standin(file)};
 for(const [key,value] of [['letterboxd/diary/history.json',history],['letterboxd/diary/state.json',state]]){
  if(value==null)continue;
  const out=await PersonalStageB.putOwned(env,key,(await PersonalStageB.readOwned(env,key)).etag,value);
  if(!out.saved)throw new Error('diary fixture refused: '+key);
 }
}
export const diaryState=(over={})=>({schemaVersion:2,coverage:{newestWatchedDate:'2026-09-28',oldestWatchedDate:'2026-09-01',reachedEnd:true},resumePage:null,lastAttemptAt:AT,lastSuccessAt:AT,lastFailureAt:null,lastOutcome:'complete',stopReason:null,counts:{pages:1,rows:1},writer:{runId:'run-fixture',step:'diary'},...over});
