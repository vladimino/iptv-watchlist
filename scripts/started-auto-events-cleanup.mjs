// The ONE-OFF removal of the `unstarted` Events that the AUTOMATIC clear of finished «Начал просмотр» marks wrote on 24 Dec 2026, before the clear stopped writing Events.
// Dry run unless --apply --confirm apply. Never run by a deploy or a schedule; a production run is a separate owner operation approval.
//   node scripts/started-auto-events-cleanup.mjs [--include <eventId>]...                          lists the Events, writes nothing
//   node scripts/started-auto-events-cleanup.mjs [--include <eventId>]... --apply --confirm apply  deletes them in ONE D1 batch
// No stored field tells an automatic removal from a press: the cohort is the live `unstarted` Events published inside the pinned window of the one-off backfill, exactly EXPECTED of them.
// --include adds an Event of the same day by id (a later hourly-tick removal, named by the owner). Every other `unstarted` Event of the day is reported and kept.
// The Events schema refuses DELETE: the three `no_delete` guards are dropped and restored byte for byte inside the same batch (the AIR-928 pattern, src/events-per-tick-retirement.js).
// The mark witness that names a removed Event is cleared in that batch, so nothing republishes it. Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN.
import {pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';

export const FROM='2026-12-24T09:24:00.000Z',TO='2026-12-24T09:36:00.000Z',DAY='2026-12-24',EXPECTED=73;
export const GUARDS=Object.freeze(['event_ref_no_delete','event_legacy_key_no_delete','event_record_no_delete']);
const IDS='(SELECT value FROM json_each(?))';
const WITNESS_ID="json_extract(last_event_json,'$.id')";

async function read(adapter,include){
 const rows=await adapter.all("SELECT * FROM event_record WHERE type='unstarted' AND origin='live' AND published_at>=? AND published_at<=? ORDER BY seq",[DAY+'T00:00:00.000Z',DAY+'T23:59:59.999Z']);
 const cohort=rows.filter(row=>row.published_at>=FROM&&row.published_at<TO||include.includes(row.id));
 const json=JSON.stringify(cohort.map(row=>row.id));
 const refs=await adapter.all('SELECT * FROM event_ref WHERE event_id IN '+IDS+' ORDER BY event_id,ord',[json]);
 const keys=await adapter.all('SELECT * FROM event_legacy_key WHERE event_id IN '+IDS+' ORDER BY event_id',[json]);
 const marks=await adapter.all('SELECT id,started,'+WITNESS_ID+' AS event_id FROM started_mark WHERE '+WITNESS_ID+' IN '+IDS,[json]);
 return {rows,cohort,refs,keys,marks,json};
}

// The one atomic batch. A false premise or postcondition aborts it whole through the existing `event_assert` sink.
export function cleanupStatements({json,cohort,refs,keys,marks,guards}){
 const must=(condition,params)=>({sql:"INSERT INTO event_assert (ok, code) SELECT ("+condition+"), 'incomplete'",params});
 const changed=count=>must('changes() = ?',[count]);
 const guardIs=name=>must("(SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?) = ?",[name,guards[name]]);
 return [
  {sql:"INSERT INTO event_authority_assert (ok) SELECT ((SELECT count(*) FROM event_authority WHERE id = 1 AND mode = 'd1') = 1)",params:[]},
  must("(SELECT count(*) FROM event_record WHERE id IN "+IDS+" AND type = 'unstarted' AND origin = 'live') = ?",[json,cohort.length]),
  ...['event_source','event_import_manifest','event_stage'].map(table=>must('(SELECT count(*) FROM '+table+' WHERE event_id IN '+IDS+') = 0',[json])),
  ...GUARDS.map(guardIs),
  ...GUARDS.map(name=>({sql:'DROP TRIGGER '+name,params:[]})),
  {sql:'DELETE FROM event_ref WHERE event_id IN '+IDS,params:[json]},changed(refs.length),
  {sql:'DELETE FROM event_legacy_key WHERE event_id IN '+IDS,params:[json]},changed(keys.length),
  {sql:'DELETE FROM event_record WHERE id IN '+IDS,params:[json]},changed(cohort.length),
  {sql:'UPDATE started_mark SET last_event_json = NULL, rev = rev + 1 WHERE started = 0 AND '+WITNESS_ID+' IN '+IDS,params:[json]},changed(marks.length),
  ...GUARDS.map(name=>({sql:guards[name],params:[]})),
  ...GUARDS.map(guardIs),
  must('(SELECT count(*) FROM started_mark WHERE '+WITNESS_ID+' IN '+IDS+') = 0',[json]),
 ];
}

// `adapter` answers all(sql,params), run(sql,params) and transaction(fn).
export async function cleanup(adapter,{apply=false,include=[]}={}){
 const state=await read(adapter,include),{rows,cohort,refs,keys,marks,json}=state;
 const ids=new Set(cohort.map(row=>row.id));
 const film=new Map(refs.map(ref=>[ref.event_id,ref]));
 const report={apply,
  counts:{events:cohort.length,refs:refs.length,legacyKeys:keys.length,markWitnesses:marks.length},
  events:cohort.map(row=>({seq:row.seq,id:row.id,publishedAt:row.published_at,film:film.get(row.id)?.source_ref??null,title:film.get(row.id)?.title??null})),
  keptUnstartedOfTheDay:rows.filter(row=>!ids.has(row.id)).map(row=>({seq:row.seq,id:row.id,publishedAt:row.published_at}))};
 if(!apply||!cohort.length)return report;
 const missing=include.filter(id=>!ids.has(id));
 if(missing.length||cohort.length!==EXPECTED+include.length)throw new Error('cohort_not_expected: '+cohort.length+' Events, expected '+(EXPECTED+include.length));
 if(marks.some(mark=>mark.started))throw new Error('witness_of_a_started_mark');
 const stored=await adapter.all("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN "+IDS,[JSON.stringify(GUARDS)]);
 const guards=Object.fromEntries(stored.map(row=>[row.name,row.sql]));
 if(GUARDS.some(name=>!guards[name]))throw new Error('guard_missing');
 // The removed rows as they were, printed with the report: the only row-level copy.
 report.removed={event_record:cohort,event_ref:refs,event_legacy_key:keys};
 await adapter.transaction(async()=>{for(const statement of cleanupStatements({json,cohort,refs,keys,marks,guards}))await adapter.run(statement.sql,statement.params);});
 const after=await read(adapter,include);
 report.remaining=after.cohort.length;
 return report;
}

export function parseArgs(argv){
 const include=[];let i=0;
 for(;argv[i]==='--include'&&/^[a-zA-Z0-9_.:-]{1,120}$/.test(argv[i+1]||'');i+=2)include.push(argv[i+1]);
 const rest=argv.slice(i).join(' ');
 if(rest!==''&&rest!=='--apply --confirm apply')throw new Error('usage');
 return {apply:rest!=='',include};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID,retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 console.log(JSON.stringify(await cleanup(adapter,options),null,1));
}
