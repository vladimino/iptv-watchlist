// AIR-721: the repaired producer connected to the REAL Events path. A committed Discovery admission with an explicit TMDB `ru` proof is admitted by the actual producer (projection-aware localization),
// and the real GET /api/events route (publication reader, real catalog reader, real canonical resolver) then names Wolf Man «Вульфмен» in Started and Watchlist events for both id spellings, while Verity and every
// stored fact stay as they were. Offline: sqlite D1 stand-in, no production read. A read writes nothing and the stored event bytes are unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {run,film,seed,route,by,AT} from './event-film-titles-lib.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {admitDiscoveryFilms} from '../src/canonical-discovery-admission-producer.js';
const policyContext=vm.createContext({console});
vm.runInContext(fs.readFileSync('src/domain/resolution-acceptance.js','utf8'),policyContext);
globalThis.policyExcludedPresentedFilm=policyContext.policyExcludedPresentedFilm;

const proof={source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен',originalTitle:'Wolf Man',observedAt:'2026-12-09T10:00:00.000Z'};
const entry={id:'tmdb_710295',tmdbId:710295,canonicalIdentity:'tmdb:710295',title:'Вульфмен',original:'Wolf Man',year:2025,titleSource:proof};
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
const file=migrated();
run(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-25T10:00:00.000Z' WHERE id=1;"+BASELINE);
run(file,film('film:tmdb:710295',[['tmdb','710295'],['letterboxd','qzSI']])+film('film:tmdb:1002',[['tmdb','1002']],['provisional','Тайный дневник Верити'])+"UPDATE film SET original_title='Wolf Man' WHERE id='film:tmdb:710295';");
run(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('tmdb_710295','710295','movie','tmdb:710295',NULL,NULL,5,'current','"+JSON.stringify(entry).replaceAll("'","''")+"');");
const events=[
 {id:'wst',type:'started',at:AT,outcome:'committed',status:'success',film:{id:'qzSI',tmdb:'710295',title:'Wolf Man',year:2025}},
 {id:'wst2',type:'started',at:AT,outcome:'committed',status:'success',film:{id:'tmdb_710295',tmdb:'710295',title:'Wolf Man',year:2025}},
 {id:'wwl',type:'watchlist',at:AT,outcome:'committed',status:'success',total:2,added:[{id:'tmdb_710295',title:'Wolf Man',year:2025,rating:3.5},{id:'tmdb_1002',title:'Verity',year:2026}],removed:[]},
];
const records=seed(file,events),bytes=JSON.stringify([...records]);
const titles=async()=>{const r=route(file,records),out=await r.get();assert.equal(out.status,200);assert.deepEqual(r.writes,[],'a read writes nothing');return out.body;};

const before=await titles();
assert.equal(by(before,'wst').film.title,'Wolf Man','before the fix reaches the Film: the stored text');
assert.deepEqual(by(before,'wwl').added.map(f=>f.title),['Wolf Man','Тайный дневник Верити'],'Verity already resolves; Wolf Man has no localization');

const done=await admitDiscoveryFilms({DB:d1Standin(file)},{films:{tmdb_710295:entry},written:['tmdb_710295'],now:()=>AT,sweepLimit:0,localizationLimit:0});
assert.equal(done.failed,0);assert.equal(done.localized,1);

const after=await titles();
assert.equal(by(after,'wst').film.title,'Вульфмен','the Started event of the letterboxd spelling');
assert.equal(by(after,'wst2').film.title,'Вульфмен','the Started event of the tmdb spelling');
const wl=by(after,'wwl').added;
assert.deepEqual(wl.map(f=>f.title),['Вульфмен','Тайный дневник Верити'],'Watchlist: Wolf Man named, Verity unchanged');
assert.deepEqual(wl[0],{...by(before,'wwl').added[0],title:'Вульфмен'},'link, year and every stored fact are kept; only the title changed');
assert.deepEqual(by(after,'wst').film,{...by(before,'wst').film,title:'Вульфмен'},'only the title changed');
assert.deepEqual(after.events.map(e=>e.id),before.events.map(e=>e.id),'order is unchanged');
assert.equal(JSON.stringify([...records]),bytes,'the stored event payload bytes are unchanged');

// P1.5a: the REAL renderer and the REAL toast code over the responses of the real route, before and after the producer wrote the title: the same links, the same ids, the same order, the same response metadata, no new toast, no new journal card.
{
 const {uiHarness}=await import('./event-film-titles-ui-lib.mjs');
 const ui=uiHarness();
 const hrefs=ui.hrefs;
 for(const id of ['wst','wst2','wwl']){
  const old=ui.card(by(before,id)),now=ui.card(by(after,id));
  assert.notEqual(now,old,id+': the visible title changed');
  assert.deepEqual(hrefs(now),hrefs(old),id+': every link is the same');
  assert.ok(now.includes('Вульфмен')&&!now.includes('Wolf Man'),id+': the card names the current title only');
 }
 assert.ok(ui.card(by(after,'wwl')).includes('Тайный дневник Верити'),'Verity is rendered as before');
 const meta=body=>JSON.stringify(Object.fromEntries(Object.entries(body).filter(([key])=>key!=='events')));
 assert.equal(meta(after),meta(before),'the response metadata (cursor, watermark, paging) is unchanged');
 // the toast: the first read only records ids; the response with the current title is NOT announced and creates no journal card
 assert.equal(await ui.refresh(before),true);assert.equal(ui.region.children.length,0);
 assert.equal(await ui.refresh(after),true);
 assert.equal(ui.region.children.length,0,'a title-only refresh creates no toast');assert.equal(ui.ctx.api.toastQueue.length,0);
 assert.deepEqual([...ui.ctx.loadedEvents.keys()].sort(),after.events.map(e=>e.id).sort(),'the journal holds the same events, by the same ids');
 assert.equal(ui.toastDetail(by(after,'wst')),'Вульфмен (2025)','the toast line shows the current title');
 assert.equal(ui.toastDetail(by(before,'wst')),'Wolf Man (2025)');
}

// The bundled Worker (the production path) carries the writer the producer imports, ahead of the producer itself (build.mjs segment order).
if(fs.existsSync('dist/server/index.js')){
 const bundle=fs.readFileSync('dist/server/index.js','utf8');
 const at=text=>{const i=bundle.indexOf(text);assert.ok(i>=0,text);return i;};
 assert.ok(at('const {applyFilmLocalizationProjection,filmLocalizationProjectionOperation}=CanonicalMetadataSync;')>at('const CanonicalMetadataSync='),'the bundled producer binds the projection-aware writer after its module');
 assert.ok(at('const CanonicalMetadataSync=')<at('const CanonicalDiscoveryAdmission='),'the writer module is bundled before the Discovery admission producer');
 assert.ok(bundle.includes('const {readProjectionInputs}=FilmLocalizationProjection;'));
}
console.log('discovery-title-source-events: ok');
