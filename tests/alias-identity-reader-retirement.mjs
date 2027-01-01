// AIR-957 / ADR 0241 decision 10: retirement of alias-only letterboxd_short_code as identity proof in readers.
// Code search: identity readers do not query film_alias; KEEP files still do, for search, display, merge copy, shadow compare and historical leads.
// Real schema: a stored short-code alias is not a lid; a trusted letterboxd claim is; a TMDB-only Film is allowed; conflict, redirect and untrusted stay typed.
// No Worker, R2, D1 or Cloudflare access. No Watchlist edit, flag or production write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {
 catalogClaimSourceIds,
 catalogEventFilmTitles,
 catalogFilmIdentityBridge,
 catalogFilmIdentityProofs,
 catalogMemberProjectionsFromD1,
 catalogMetadataFromD1,
 catalogReaderGate,
 catalogStartedFilm,
 catalogSurfaceTitles,
 eventFilmKey,
} from '../src/canonical-catalog-reader.js';
import {resolveIdentity} from '../src/canonical-producer-workflow.js';
import {resolveConsumerItems} from '../src/personal-consumer-route.js';
import {readFilmNameInputs} from '../src/film-search-index-writer.js';

const strip=text=>text.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/.*$/gm,'');
const walk=(dir,ext)=>fs.readdirSync(dir,{recursive:true}).filter(name=>String(name).endsWith(ext)).map(name=>path.join(dir,String(name)));
const sources=walk('src','.js');

const IDENTITY_READERS=Object.freeze([
 'src/canonical-catalog-reader.js',
 'src/canonical-producer-workflow.js',
 'src/personal-consumer-route.js',
]);
const ALIAS_KEEP=Object.freeze([
 'src/film-search-index-writer.js',
 'src/film-search-index-unit.js', // AIR-1122: the owner variants of a Film, read only to write or remove its `owner_title` rows; never identity.
 'src/film-search-reader.js',
 'src/film-source-refresh.js', // AIR-1322: reads the Russian alternative titles of one Film to see whether TMDB has one more; never identity.
 'src/film-prediction-admission-provider.js',
 'src/watchlist-discovery-coverage.js',
 'src/catalog-enrichment-producer.js', // ADR 0279: stored distribution titles, read only to skip rewriting them; never identity.
 'src/canonical-read-model.js',
 'src/admin-live-reader.js',
 'src/film-admission-historical-reconcile.js',
 'src/canonical-mutations.js',
 'src/canonical-producers.js',
 'src/film-admission.js',
 'src/film-admission-unified.js',
 'src/catalog-enrichment-dead-tmdb.js', // ADR 0305: stored titles, read only to check a successor record before a move; never identity.
 'src/film-removal.js', // ADR 0311 amendment 2: titles of removed Films, read only to leave their records out of the «Лимб» queue; never identity.
]);

for(const file of IDENTITY_READERS){
 const text=strip(fs.readFileSync(file,'utf8'));
 assert.equal(/FROM\s+film_alias\b/i.test(text),false,file+' must not read film_alias as identity');
}
for(const file of ALIAS_KEEP){
 const text=fs.readFileSync(file,'utf8');
 assert.ok(/film_alias/.test(text),file+' is a KEEP alias consumer and must still name film_alias');
}
for(const file of sources){
 const text=strip(fs.readFileSync(file,'utf8'));
 if(!/FROM\s+film_alias\b/i.test(text))continue;
 assert.ok(ALIAS_KEEP.includes(file),file+' reads film_alias but is not classified KEEP or identity-retired');
}

const catalog=strip(fs.readFileSync('src/canonical-catalog-reader.js','utf8'));
assert.ok(catalog.includes("AND lid.scheme='letterboxd' AND lid.trusted=1 AND lid.conflicting=0"),'catalogClaimSourceIds lids are trusted non-conflicting claims');
assert.ok(!/FROM film_alias/.test(catalog),'the catalog identity module never selects film_alias');
const workflow=strip(fs.readFileSync('src/canonical-producer-workflow.js','utf8'));
assert.match(workflow,/scheme='letterboxd' AND value=\? AND trusted=1 AND conflicting=0/);
assert.ok(!/FROM film_alias/.test(workflow),'Producer identity never selects film_alias');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-s11b-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const template=path.join(root,'template.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
let n=0;
function open(){
 const file=path.join(root,'r-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 assert.equal(sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 return file;
}
const envOf=file=>({DB:d1Standin(file)});
const T='2026-12-20T21:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
function film(file,{id,title='S11b',canonical=null,claims=[],aliases=[]}){
 sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(id)},1,${canonical==null?'NULL':q(canonical)},${q(title)},${q(T)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join('')
  +aliases.map(([kind,value])=>`INSERT INTO film_alias (film_id,kind,value) VALUES (${q(id)},${q(kind)},${q(value)});`).join(''));
}
const titles=()=>ids=>({titles:new Map(ids.map(id=>[id,{value:'Title of '+id,tier:'automatic'}]))});

{
 const file=open(),env=envOf(file);
 film(file,{id:'film:tmdb:957',canonical:'tmdb:957',title:'Alias only',claims:[['tmdb','957']],aliases:[['letterboxd_short_code','abc12'],['title','Alias Title']]});
 const names=await readFilmNameInputs(env.DB,'film:tmdb:957');
 assert.equal(names.exists,true);
 assert.ok(names.aliases.some(item=>item.kind==='letterboxd_short_code'&&item.value==='abc12'),'the short-code alias is kept for search and display');
 assert.equal((await catalogFilmIdentityBridge(env,'abc12')).state,'absent','alias-only lid is not identity');
 assert.equal((await catalogStartedFilm(env,'abc12')).state,'absent');
 assert.equal((await catalogMemberProjectionsFromD1(env,['abc12'],await catalogReaderGate(env))).get('abc12').state,'absent');
 const meta=await catalogMetadataFromD1(env,['abc12'],await catalogReaderGate(env));
 assert.equal(meta.abc12,undefined,'metadata lookup by alias-only lid is absent');
 const sources=await catalogClaimSourceIds(env,['957'],await catalogReaderGate(env));
 assert.ok(sources.includes('tmdb_957'),'physical TMDB admission id remains a source id');
 assert.equal(sources.includes('abc12'),false,'alias-only lid is not a claim source id');
 const shown=await catalogEventFilmTitles(env,[{scheme:'letterboxd',value:'abc12'}],titles());
 assert.equal(shown.get(eventFilmKey('letterboxd','abc12')),undefined);
 const surface=await catalogSurfaceTitles(env,[{id:'abc12'}],titles());
 assert.equal(surface.get('abc12').display.state,'unproven');
 const personal=await resolveConsumerItems(env,[{key:'abc12',letterboxd:'abc12'}]);
 assert.equal(personal[0].filmId,null);
 const identity=resolveIdentity('abc12',{claims:[],films:new Set(['film:tmdb:957'])});
 assert.equal(identity.refused,'producer_identity_unresolved','a TMDB-spelled Film plus an alias is not an own-name lid');
 const tmdb=await catalogFilmIdentityBridge(env,'tmdb_957');
 assert.equal(tmdb.state,'ok');
 assert.equal(tmdb.lid,null,'a TMDB-only Film does not invent a lid from its alias');
 assert.equal(tmdb.tmdb,'957');
 const proofs=await catalogFilmIdentityProofs(env,['film:tmdb:957']);
 assert.equal(proofs.get('film:tmdb:957').state,'ok');
 assert.equal(proofs.get('film:tmdb:957').lid,null);
}

{
 const file=open(),env=envOf(file);
 film(file,{id:'film:tmdb:958',canonical:'tmdb:958',title:'Claimed',claims:[['tmdb','958'],['letterboxd','heat-1995']],aliases:[['letterboxd_short_code','heat-1995']]});
 const ok=await catalogFilmIdentityBridge(env,'heat-1995');
 assert.equal(ok.state,'ok');
 assert.equal(ok.filmId,'film:tmdb:958');
 assert.equal(ok.lid,'heat-1995');
 assert.equal(ok.tmdb,'958');
 assert.equal((await catalogStartedFilm(env,'heat-1995')).state,'found');
 const sources=await catalogClaimSourceIds(env,['958'],await catalogReaderGate(env));
 assert.ok(sources.includes('heat-1995'));
 const shown=await catalogEventFilmTitles(env,[{scheme:'letterboxd',value:'heat-1995'}],titles());
 assert.equal(shown.get(eventFilmKey('letterboxd','heat-1995')),'Title of film:tmdb:958');
 const personal=await resolveConsumerItems(env,[{key:'heat-1995',letterboxd:'heat-1995'}]);
 assert.equal(personal[0].filmId,'film:tmdb:958');
 const identity=resolveIdentity('heat-1995',{claims:[{film_id:'film:tmdb:958',trusted:1,conflicting:0}],films:new Set()});
 assert.equal(identity.via,'claim');
 assert.equal(identity.target,'film:tmdb:958');
}

{
 const file=open(),env=envOf(file);
 film(file,{id:'film:tmdb:959',canonical:'tmdb:959',title:'Untrusted lid',claims:[['tmdb','959'],['letterboxd','untr1',0,0]],aliases:[['letterboxd_short_code','untr1']]});
 assert.equal((await catalogFilmIdentityBridge(env,'untr1')).state,'conflict','an untrusted letterboxd claim is held, not proved by its alias');
 assert.equal((await catalogStartedFilm(env,'untr1')).state,'conflict');
 const sources=await catalogClaimSourceIds(env,['959'],await catalogReaderGate(env));
 assert.equal(sources.includes('untr1'),false,'an untrusted lid is not a claim source id');
 const identity=resolveIdentity('untr1',{claims:[{film_id:'film:tmdb:959',trusted:0,conflicting:0}],films:new Set(['film:untr1'])});
 assert.equal(identity.refused,'producer_identity_ambiguous');
}

{
 const file=open(),env=envOf(file);
 film(file,{id:'film:tmdb:960',canonical:'tmdb:960',title:'Redirect source',claims:[['tmdb','960'],['letterboxd','redir1']],aliases:[['letterboxd_short_code','redir1']]});
 film(file,{id:'film:tmdb:961',canonical:'tmdb:961',title:'Survivor',claims:[['tmdb','961']]});
 sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:960','film:tmdb:961',${q(T)});`);
 assert.equal((await catalogFilmIdentityBridge(env,'redir1')).state,'retired');
 assert.equal((await catalogStartedFilm(env,'redir1')).state,'retired');
 const proofs=await catalogFilmIdentityProofs(env,['film:tmdb:960']);
 assert.equal(proofs.get('film:tmdb:960').state,'redirected');
}

{
 const file=open(),env=envOf(file);
 film(file,{id:'film:tmdb:962',canonical:'tmdb:962',title:'Owner',claims:[['tmdb','962'],['letterboxd','clash1']]});
 film(file,{id:'film:tmdb:963',canonical:'tmdb:963',title:'Contest',claims:[['tmdb','963'],['letterboxd','clash1',0,0]]});
 assert.equal((await catalogFilmIdentityBridge(env,'clash1')).state,'conflict');
 const identity=resolveIdentity('clash1',{claims:[{film_id:'film:tmdb:962',trusted:1,conflicting:0},{film_id:'film:tmdb:963',trusted:0,conflicting:0}],films:new Set()});
 assert.equal(identity.refused,'producer_identity_ambiguous');
}

{
 const file=open(),env=envOf(file);
 film(file,{id:'film:ownlid',title:'Spelled Film',aliases:[['letterboxd_short_code','ownlid']]});
 const identity=resolveIdentity('ownlid',{claims:[],films:new Set(['film:ownlid'])});
 assert.equal(identity.via,'own','existing film:<lid> spelling remains an entity key, not an alias proof');
 assert.equal((await catalogFilmIdentityBridge(env,'ownlid')).state,'absent','the same spelling is not a verified lid without a claim');
}

console.log('alias-identity-reader-retirement: ok');
