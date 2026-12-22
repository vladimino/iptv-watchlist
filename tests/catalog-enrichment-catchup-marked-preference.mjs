import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-814: temporary catch-up-scoped dueFilms preference. While the catch-up row is
// open and the marked residual (`check_anchors`) is greater than zero, marked Films
// are ordered ahead of older credits/localization of the same class. The preference
// turns off when the row closes or marked hits zero. Window, O-2a, leftover ticks
// and producer settle of empty TMDB / closed Letterboxd agreement are out of scope.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as D from '../src/catalog-enrichment-drain.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-catchup-pref-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-12-20T08:00:00.000Z';
const EARLY='2026-12-15T01:18:00.000Z';
const MID='2026-12-15T16:11:00.000Z';
const LATE='2026-12-16T10:00:00.000Z';
const NOW='2026-12-20T09:00:00.000Z';
let n=0;
function world(){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;`).status,0);
 return {file,env:{DB:d1Standin(file)}};
}
const film=(id)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);`;
const filmState=(id,{reason=null,due=EARLY}={})=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,retry_at,updated_at,plan_epoch) VALUES ('film:tmdb:${id}','film','*',0,'active',${reason===null?'NULL':`'${reason}'`},'live',0,'${due}',NULL,'${due}',0);`;
const partState=(id,{part='credits',source='tmdb',due=EARLY}={})=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,retry_at,updated_at) VALUES ('film:tmdb:${id}','${part}','${source}',0,'due',NULL,'live',0,'${due}',NULL,'${due}');`;
const openCatchup=file=>sqlite(file,`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,last_residual,next_at,closed_at,revision,updated_at) VALUES (1,'',1,'${T}','${T}',NULL,NULL,NULL,1,'${T}');`);
const closeCatchup=file=>sqlite(file,`UPDATE catalog_enrichment_catchup SET closed_at='${T}',last_residual=0,revision=revision+1,updated_at='${T}';`);
const seedCreditsAndMarked=(file,{credits=1,marked=2,creditsDue=EARLY,markedDue=MID,extra=''}={})=>sqlite(file,film(credits)+film(marked)+filmState(credits,{due:creditsDue})+partState(credits,{due:creditsDue})+filmState(marked,{reason:'check_anchors',due:markedDue})+extra+"DELETE FROM enrichment_signal;");
const ids=due=>[...due.live,...due.background].map(item=>item.filmId);

assert.equal(D.BUDGET.window,50,'the pick window is unchanged');

// ---- gate: absent / closed / zero marked / open+marked ----
{
 const none=world();
 seedCreditsAndMarked(none.file);
 assert.equal(await S.catchupMarkedPreference(none.env),false,'no catch-up row: preference off');
 const due=await D.dueFilms(none.env,{now:NOW,universal:true});
 assert.equal(due.preferMarked,false);
 assert.deepEqual(ids(due),['film:tmdb:1','film:tmdb:2'],'without catch-up, older credits stay first');

 const open=world();
 seedCreditsAndMarked(open.file);
 assert.equal(openCatchup(open.file).status,0);
 assert.equal(await S.catchupMarkedPreference(open.env),true,'open catch-up with a marked Film: preference on');
 const preferred=await D.dueFilms(open.env,{now:NOW,universal:true});
 assert.equal(preferred.preferMarked,true);
 assert.deepEqual(ids(preferred),['film:tmdb:2','film:tmdb:1'],'marked check_anchors is first while catch-up is open');
 assert.ok(preferred.live.length===2||preferred.background.length===2,'credits stay in the pick: work-conserving, not dropped');

 const scoped=await D.dueFilms(open.env,{now:NOW,universal:false});
 assert.equal(scoped.preferMarked,false,'the scoped pick never takes the catch-up preference');

 assert.equal(closeCatchup(open.file).status,0);
 assert.equal((await S.readCatchup(open.env)).state,'closed');
 assert.equal(await S.catchupMarkedPreference(open.env),false,'closed catch-up: preference off even if a marker remains');
 const afterClose=await D.dueFilms(open.env,{now:NOW,universal:true});
 assert.equal(afterClose.preferMarked,false);
 assert.deepEqual(ids(afterClose),['film:tmdb:1','film:tmdb:2'],'closed catch-up restores oldest-first');
}

// ---- open catch-up with marked residual already zero: oldest-first ----
{
 const w=world();
 sqlite(w.file,film(1)+filmState(1)+partState(1)+"DELETE FROM enrichment_signal;");
 assert.equal(openCatchup(w.file).status,0);
 assert.equal((await S.catchupResidual(w.env)).marked,0);
 assert.equal(await S.catchupMarkedPreference(w.env),false);
 const due=await D.dueFilms(w.env,{now:NOW,universal:true});
 assert.equal(due.preferMarked,false);
 assert.deepEqual(ids(due),['film:tmdb:1']);
}

// ---- open catch-up with a 15-minute pause still prefers marked ----
{
 const w=world();
 seedCreditsAndMarked(w.file);
 assert.equal(openCatchup(w.file).status,0);
 assert.equal(sqlite(w.file,`UPDATE catalog_enrichment_catchup SET next_at='2026-12-20T10:00:00.000Z',revision=revision+1,updated_at='${T}';`).status,0);
 assert.equal(await S.catchupMarkedPreference(w.env),true,'a paused open pass is still open');
 assert.deepEqual(ids(await D.dueFilms(w.env,{now:NOW,universal:true})),['film:tmdb:2','film:tmdb:1']);
}

// ---- two marked Films: oldest marked first, then credits ----
{
 const w=world();
 sqlite(w.file,film(1)+film(2)+film(3)+filmState(1)+partState(1)+filmState(2,{reason:'check_anchors',due:MID})+filmState(3,{reason:'check_anchors',due:LATE})+"DELETE FROM enrichment_signal;");
 assert.equal(openCatchup(w.file).status,0);
 assert.deepEqual(ids(await D.dueFilms(w.env,{now:NOW,universal:true})),['film:tmdb:2','film:tmdb:3','film:tmdb:1'],'oldest marked, then later marked, then older credits');
}

// ---- localization is the same as credits: marked wins while the preference is on ----
{
 const w=world();
 sqlite(w.file,film(1)+film(2)+filmState(1)+partState(1,{part:'localization',source:'wikidata'})+filmState(2,{reason:'check_anchors',due:MID})+"DELETE FROM enrichment_signal;");
 assert.equal(openCatchup(w.file).status,0);
 assert.deepEqual(ids(await D.dueFilms(w.env,{now:NOW,universal:true})),['film:tmdb:2','film:tmdb:1']);
}

// ---- a redirected marked Film is not residual and does not keep the preference on ----
{
 const w=world();
 sqlite(w.file,film(1)+film(2)+filmState(1)+partState(1)+filmState(2,{reason:'check_anchors',due:MID})+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:2','film:tmdb:1','${T}');`+"DELETE FROM enrichment_signal;");
 assert.equal(openCatchup(w.file).status,0);
 assert.equal((await S.catchupResidual(w.env)).marked,0);
 assert.equal(await S.catchupMarkedPreference(w.env),false);
 const due=await D.dueFilms(w.env,{now:NOW,universal:true});
 assert.equal(due.preferMarked,false);
 assert.equal(ids(due)[0],'film:tmdb:1','a redirected marker is not residual: oldest-first credits stay first');
}

// ---- O-2a addressed selection is unchanged: occurrence core stays in addressed, not a substitute for marked preference ----
{
 const w=world();
 sqlite(w.file,film(1)+film(2)+film(300)+filmState(1)+partState(1)+filmState(2,{reason:'check_anchors',due:MID})+filmState(300,{due:LATE})+partState(300,{part:'core',due:LATE})+"DELETE FROM enrichment_signal;");
 assert.equal(openCatchup(w.file).status,0);
 const occurrences={state:'present',complete:true,films:new Set(['film:tmdb:300']),ordered:[{filmId:'film:tmdb:300',dueAt:LATE}]};
 const due=await D.dueFilms(w.env,{now:NOW,universal:true,occurrences});
 assert.deepEqual(due.addressed.map(item=>item.filmId),['film:tmdb:300'],'addressed O-2a is still by film_id, independent of the marked preference');
 assert.equal(due.preferMarked,true);
 assert.equal(ids(due)[0],'film:tmdb:2','the ordinary live head is still the marked Film, not the older credits');
}

// ---- unreadable catch-up never flips the pick to marked-first ----
{
 const w=world();
 seedCreditsAndMarked(w.file);
 assert.equal(openCatchup(w.file).status,0);
 const broken={DB:{prepare(){throw new Error('D1 unavailable');}}};
 assert.equal(await S.catchupMarkedPreference(broken),false);
}
