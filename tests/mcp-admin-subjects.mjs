// AIR-1090: the Film and Person actions of admin_preview / admin_execute on /mcp/site. Built production bundle, real schema (every migration), the signed Access JWT of the site audience. For every action:
// preview writes nothing; confirm issues one exact scope; run goes through the writer of the browser route and answers a receipt and a readback; a stale, forged or expired-never-run confirmation changes nothing;
// a lost reply is replayed. Parity: the browser route run on an identical database leaves the same stored facts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {loadBundle,Probe,TEAM,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {file as filmFile,root,sqlite,T} from './support/admin-canonical-fixture.mjs';
import {ownerWorld,TA,LA,IMDB,TD,S,rows,rev,exec} from './support/person-owner-fixture.mjs';
import {seedPerson} from './support/person-search-fixture.mjs';

const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.jwt();
const access={MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const tool=async(env,name,args)=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
 const body=await response.json();assert.ok(body?.result,JSON.stringify(body));
 return {error:body.result.isError===true,data:body.result.structuredContent??null,text:body.result.content?.[0]?.text};
};
const preview=(env,args)=>tool(env,'admin_preview',args);
let keys=0;const idem=()=>'mcp-subject-'+String(++keys).padStart(10,'0');
const confirm=(env,action,args,idempotencyKey=idem())=>tool(env,'admin_execute',{action,step:'confirm',idempotencyKey,...args});
const run=(env,action,confirmation)=>tool(env,'admin_execute',{action,step:'run',confirmation});
const ok=result=>{assert.equal(result.error,false,JSON.stringify(result.data??result.text));return result.data;};
const browser=async(env,route,body,action)=>{
 const response=await bundle.worker.fetch(new Request(SITE+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:SITE,'X-IPTV-Admin-Action':action,'Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify(body)}),env,{waitUntil(){}});
 const answer=await response.json();assert.equal(response.status,200,JSON.stringify(answer));return answer;
};
// A copy of one database, for the browser side of a parity check.
const twin=file=>{const copy=path.join(root,'twin-'+(++keys)+'.sqlite');fs.copyFileSync(file,copy);return {DB:d1Standin(copy),BUCKET:new MemoryBucket(),...access,file:copy};};
const RealDate=Date;
const later=async work=>{const now=RealDate.now()+11*60000;globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}};try{return await work();}finally{globalThis.Date=RealDate;}};
// Every user table and the object store: a refusal and a preview change none of them.
const image=env=>JSON.stringify([rows(env.file,"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(({name})=>[name,rows(env.file,'SELECT * FROM "'+name+'"')]),[...env.BUCKET.objects].map(([key,value])=>[key,value.text])]);
const unchanged=async(env,work)=>{const before=image(env),result=await work();assert.equal(image(env),before,'nothing may be written: '+JSON.stringify(result.data??result.text));return result;};
const refused=async(env,work,refusal)=>{const result=await unchanged(env,work);assert.equal(result.error,true,JSON.stringify(result));assert.equal(result.data?.refusal,refusal,JSON.stringify(result.data));};

// ---- film_title_review ----
sqlite(filmFile,`INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('film:m1','title','Схватка','{"source":"programme"}');UPDATE film_metadata_provenance_control SET mode='enforce',revision=revision+1,updated_at='${T}',updated_by='test' WHERE id=1;`);
const film={DB:d1Standin(filmFile),BUCKET:new MemoryBucket(),...access,file:filmFile};
const titleTwin=twin(filmFile);
const FILM='film:m1';
const shown=ok(await unchanged(film,()=>preview(film,{action:'film_title_review',canonicalFilmId:FILM}))).titleReview;
const titleArgs={canonicalFilmId:FILM,titleValue:'Схватка',titleMode:'alias',titleVersion:shown.version};
await refused(film,()=>confirm(film,'film_title_review',{...titleArgs,titleVersion:'stale'}),'version_conflict');
await refused(film,()=>confirm(film,'film_title_review',{...titleArgs,titleValue:'Нет такого'}),'unknown_alias');
await refused(film,()=>confirm(film,'film_title_review',{...titleArgs,canonicalFilmId:'film:missing'}),'missing_film');
const idle=ok(await confirm(film,'film_title_review',titleArgs)).confirmation;
await refused(film,()=>run(film,'film_title_review',{...idle,expiresAt:'2099-01-01T00:00:00.000Z'}),'confirmation_mismatch');
await later(()=>refused(film,()=>run(film,'film_title_review',idle),'confirmation_expired'));
const titled=ok(await confirm(film,'film_title_review',titleArgs)).confirmation;
const done=ok(await run(film,'film_title_review',titled));
assert.equal(done.changed,true);assert.equal(done.readback.titleReview.preferred.value,'Схватка');
assert.equal(ok(await unchanged(film,()=>run(film,'film_title_review',titled))).idempotent,true);
await later(async()=>assert.equal(ok(await unchanged(film,()=>run(film,'film_title_review',titled))).idempotent,true));
// The stale confirmation of the same version cannot overwrite; expired and never run it stays refused although the target state holds.
await later(()=>refused(film,()=>run(film,'film_title_review',idle),'confirmation_expired'));
await refused(film,()=>run(film,'film_title_review',idle),'version_conflict');
// Parity: the browser route with the same command stores the same review.
await browser(titleTwin,'/api/admin/films/heatlid/title-review',{filmId:'film:heatlid',requestId:titled.idempotencyKey,mode:'alias',value:'Схватка',expectedVersion:shown.version},'film_title_review');
const titleFacts=env=>rows(env.file,"SELECT * FROM owner_review_entry").map(row=>JSON.stringify(row).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g,'t').replace(/title-review:1:[0-9a-f]+/g,'v'));
assert.deepEqual(titleFacts(film),titleFacts(titleTwin));

// ---- film_metadata ----
const metaTwin=twin(filmFile);
const view=ok(await unchanged(film,()=>preview(film,{action:'film_metadata',canonicalFilmId:FILM})));
const setArgs={canonicalFilmId:FILM,metaOperation:'set',metaField:'year',metaValue:'1995',expectedRevision:view.revision};
await refused(film,()=>confirm(film,'film_metadata',{...setArgs,expectedRevision:view.revision+7}),'stale_revision');
await refused(film,()=>confirm(film,'film_metadata',{...setArgs,metaValue:'not json'}),'invalid_value');
await refused(film,()=>confirm(film,'film_metadata',{...setArgs,metaField:'nope'}),'invalid_field');
const metaIdle=ok(await confirm(film,'film_metadata',setArgs)).confirmation;
await later(()=>refused(film,()=>run(film,'film_metadata',metaIdle),'confirmation_expired'));
const meta=ok(await confirm(film,'film_metadata',setArgs)).confirmation;
const written=ok(await run(film,'film_metadata',meta));
assert.equal(written.outcome,'applied');assert.equal(written.readback.fields.year.value,1995);assert.equal(written.readback.fields.year.locked,true);
assert.equal(ok(await unchanged(film,()=>run(film,'film_metadata',meta))).outcome,'already_applied');
await later(async()=>assert.equal(ok(await unchanged(film,()=>run(film,'film_metadata',meta))).outcome,'already_applied'));
await refused(film,()=>run(film,'film_metadata',metaIdle),'stale_revision');
await later(()=>refused(film,()=>run(film,'film_metadata',metaIdle),'confirmation_expired'));
await browser(metaTwin,'/api/admin/films/'+encodeURIComponent(FILM)+'/metadata',{action:'set',field:'year',value:1995,expectedRevision:view.revision,requestId:meta.idempotencyKey},'film_metadata_owner');
const metaFacts=env=>[rows(env.file,"SELECT film_id,action,command_digest,outcome,applied_revision FROM film_metadata_owner_command"),rows(env.file,"SELECT year FROM film_metadata WHERE film_id='"+FILM+"'")];
assert.deepEqual(metaFacts(film),metaFacts(metaTwin));

// ---- person owner command, merge, undo ----
const personFile=await ownerWorld({index:true});
const person={DB:d1Standin(personFile),BUCKET:new MemoryBucket(),...access,file:personFile};
const preferArgs={personId:TA,ownerOperation:'prefer',revision:rev(personFile,TA),ownerValue:'Клинт Иствуд'};
await refused(person,()=>preview(person,{action:'person_owner_command',...preferArgs}),'scope_off');
exec(personFile,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}')`);
const personTwin=twin(personFile);
const planned=ok(await unchanged(person,()=>preview(person,{action:'person_owner_command',...preferArgs}))).preview;
await refused(person,()=>confirm(person,'person_owner_command',{...preferArgs,revision:preferArgs.revision+1}),'person_owner_decision_stale');
const personIdle=ok(await confirm(person,'person_owner_command',preferArgs)).confirmation;
assert.equal(personIdle.pin,planned.digest);
await later(()=>refused(person,()=>run(person,'person_owner_command',personIdle),'confirmation_expired'));
const prefer=ok(await confirm(person,'person_owner_command',preferArgs)).confirmation;
const preferred=ok(await run(person,'person_owner_command',prefer));
assert.equal(preferred.result.state,'applied',JSON.stringify(preferred));assert.deepEqual(preferred.readback.ledger,[]);
assert.equal(ok(await unchanged(person,()=>run(person,'person_owner_command',prefer))).result.state,'replayed');
await later(async()=>assert.equal(ok(await unchanged(person,()=>run(person,'person_owner_command',prefer))).result.state,'replayed'));
// The same effect, produced by another confirmation, is no proof for one that never ran.
await later(()=>refused(person,()=>run(person,'person_owner_command',personIdle),'confirmation_expired'));
const route=id=>'/api/admin/people/'+encodeURIComponent(id)+'/name-review';
const preferInput={action:'prefer',personId:TA,revision:preferArgs.revision,value:'Клинт Иствуд'};
await browser(personTwin,route(TA),{personId:TA,ownerConfirm:{input:preferInput,digest:planned.digest}},'person_name_review');
const nameFacts=env=>rows(env.file,"SELECT person_id,value,authority FROM person_dimension WHERE dimension='localization' ORDER BY person_id,value");
assert.deepEqual(nameFacts(person),nameFacts(personTwin));

// A transient storage failure of the writer batch leaves an unproven outcome: it is refused, leaves no execution mark, and after the expiry the confirmation never reaches the writer.
{
 const flaky=twin(personFile),prepare=flaky.DB.prepare.bind(flaky.DB),batch=flaky.DB.batch.bind(flaky.DB),sqls=new WeakMap();
 const tag=(statement,sql)=>{sqls.set(statement,sql);const bind=statement.bind?.bind(statement);if(bind)statement.bind=(...values)=>tag(bind(...values),sql);return statement;};
 let broke=0;
 flaky.DB.prepare=sql=>tag(prepare(sql),sql);
 flaky.DB.batch=async list=>{if(!broke&&list.some(statement=>/UPDATE person_record_external_id/.test(sqls.get(statement)||''))){broke++;throw new Error('D1_ERROR: Network connection lost');}return batch(list);};
 const issued=ok(await confirm(flaky,'person_owner_command',{personId:TA,revision:rev(flaky.file,TA),ownerOperation:'reject',recordId:TD,keyScheme:'imdb_nm',ownerValue:IMDB})).confirmation;
 const conflicting=()=>rows(flaky.file,`SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting;
 assert.equal((await run(flaky,'person_owner_command',issued)).error,true);assert.equal(broke,1);
 const repeat=await run(flaky,'person_owner_command',issued);
 assert.equal(repeat.error,true,JSON.stringify(repeat.data));assert.equal(repeat.data.refusal,'not_proven',JSON.stringify(repeat.data));
 assert.equal([...flaky.BUCKET.objects.values()].some(value=>JSON.parse(value.text).executedAt),false);
 await later(()=>refused(flaky,()=>run(flaky,'person_owner_command',issued),'confirmation_expired'));
 assert.equal(conflicting(),0);
}

// reject one key row and detach a record, through the receipted writers
for(const [args,check] of [
 [{ownerOperation:'reject',recordId:TD,keyScheme:'imdb_nm',ownerValue:IMDB},()=>assert.equal(rows(personFile,`SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting,1)],
 [{ownerOperation:'detach',recordIds:[LA]},()=>assert.notEqual(rows(personFile,`SELECT person_id FROM person_record WHERE record_id='${LA}'`)[0].person_id,TA)],
]){
 const full={personId:TA,revision:rev(personFile,TA),...args};
 const issued=ok(await confirm(person,'person_owner_command',full)).confirmation;
 assert.equal(ok(await run(person,'person_owner_command',issued)).result.state,'applied');
 check();
 assert.equal(ok(await unchanged(person,()=>run(person,'person_owner_command',issued))).result.state,'replayed');
}

// merge two Persons, then undo it
const holder=record=>rows(personFile,`SELECT person_id FROM person_record WHERE record_id='${record}'`)[0].person_id;
const LB='person:actor/solo-record';await seedPerson(personFile,LB,['Solo Record']);
const personIds=[S,LB].sort(),revisions=Object.fromEntries(personIds.map(id=>[id,rev(personFile,id)]));
ok(await unchanged(person,()=>preview(person,{action:'person_merge',personIds,revisions})));
const merge=ok(await confirm(person,'person_merge',{personIds,revisions})).confirmation;
const merged=ok(await run(person,'person_merge',merge));
assert.equal(merged.result.state,'applied',JSON.stringify(merged));
const survivor=holder(S);
assert.equal(holder(LB),survivor);
assert.equal(ok(await unchanged(person,()=>run(person,'person_merge',merge))).result.state,'replayed');
const ledger=ok(await unchanged(person,()=>preview(person,{action:'person_merge_undo',personId:survivor}))).ledger;
assert.equal(ledger.length,1,JSON.stringify(ledger));
const undoArgs={personId:survivor,revision:rev(personFile,survivor),mergeId:ledger[0].mergeId};
ok(await unchanged(person,()=>preview(person,{action:'person_merge_undo',...undoArgs})));
const undo=ok(await confirm(person,'person_merge_undo',undoArgs)).confirmation;
assert.equal(ok(await run(person,'person_merge_undo',undo)).result.state,'applied');
assert.notEqual(holder(S),holder(LB));
assert.equal(ok(await unchanged(person,()=>run(person,'person_merge_undo',undo))).result.state,'replayed');
console.log('MCP Film and Person actions: preview writes nothing, one confirmed scope, browser parity, CAS, replay, expired and stale confirmations refused');
