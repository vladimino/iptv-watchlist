import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
import {installRawViewProjection} from './letterboxd-view-double.mjs';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
import fs from 'node:fs';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {deflateRawSync} from 'node:zlib';
import {archiveGeneratedAt,crc32,readZip} from '../src/letterboxd-zip.js';
import {loadVerifiedPlan,plan,planItem} from '../scripts/letterboxd-baseline-import.mjs';
import {build as buildExclusion} from '../scripts/letterboxd-display-exclusion.mjs';
import {writeD1Input} from './view-index-d1-input.mjs';// AIR-558

const sha256=value=>createHash('sha256').update(value).digest('hex');
// A minimal ZIP writer for invented test files: stored or deflated entries, optional corruptions.
function zip(files,{deflate=true,encrypt=false,badCrc=false}={}){
 const locals=[],centrals=[];let offset=0;
 for(const [name,text] of Object.entries(files)){
  const data=Buffer.from(text),body=deflate?deflateRawSync(data):data,nameBytes=Buffer.from(name),crc=badCrc?(crc32(data)^1)>>>0:crc32(data);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(encrypt?1:0,6);local.writeUInt16LE(deflate?8:0,8);local.writeUInt32LE(crc,14);local.writeUInt32LE(body.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(nameBytes.length,26);
  const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50,0);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(encrypt?1:0,8);central.writeUInt16LE(deflate?8:0,10);central.writeUInt32LE(crc,16);central.writeUInt32LE(body.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(nameBytes.length,28);central.writeUInt32LE(offset,42);
  locals.push(local,nameBytes,body);centrals.push(central,nameBytes);offset+=30+nameBytes.length+body.length;
 }
 const directory=Buffer.concat(centrals),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(Object.keys(files).length,8);end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...locals,directory,end]);
}

// ZIP reader and archive name.
{
 const files={'watched.csv':'a,b\n1,2\n','other.txt':'x'};
 for(const deflate of [true,false]){const read=readZip(zip(files,{deflate}),['watched.csv','ratings.csv']);assert.equal(read.files['watched.csv'].text,'a,b\n1,2\n');assert.equal(read.files['ratings.csv'],undefined);assert.equal(read.files['other.txt'],undefined);}
 assert.throws(()=>readZip(zip(files,{badCrc:true}),['watched.csv']),/checksum/);
 assert.throws(()=>readZip(zip(files,{encrypt:true}),['watched.csv']),/Encrypted/);
 assert.throws(()=>readZip(Buffer.from('not a zip at all, definitely not'),['watched.csv']),/end of central directory/);
 assert.equal(archiveGeneratedAt('/x/letterboxd-demo-user-2026-10-26-13-48-utc.zip'),'2026-10-26T13:48:00.000Z');
 assert.equal(archiveGeneratedAt('letterboxd-demo-user-2026-02-30-13-48-utc.zip'),null);
 assert.equal(archiveGeneratedAt('export.zip'),null);
}
// An accepted film's facts: a rating implies watched; watched without a rating is "not rated"; absence is never false.
assert.deepEqual(planItem({inWatched:true,inRatings:true,rating:4.5,inWatchlist:false,watchedDate:'2024-05-01'},{filmId:'Ab1',tmdbId:'949'}),{lid:'Ab1',tmdb:'949',facts:{watched:true,rating:4.5},effectiveOn:{watched:'2024-05-01'}});
assert.deepEqual(planItem({inWatched:true,inRatings:false,inWatchlist:true},{filmId:'Cd2',tmdbId:null}).facts,{watched:true,rating:null,watchlist:true});
assert.deepEqual(planItem({inWatched:false,inRatings:false,inWatchlist:true},{filmId:'Ef3',tmdbId:null}).facts,{watchlist:true});

// A CAS bucket with optional one-shot failures, and the Worker module in a context of its own.
function bucket(){
 const records=new Map(),etags=new Map();let revision=0,puts=0,fail=null;
 return {records,get puts(){return puts;},failOnce(predicate){fail=predicate;},
  async get(key){return records.has(key)?{etag:etags.get(key),json:async()=>structuredClone(records.get(key))}:null;},
  async put(key,value,options={}){if(fail&&fail(key)){fail=null;throw new Error('injected failure: '+key);}const c=options.onlyIf||{};if(c.etagDoesNotMatch==='*'&&records.has(key)||c.etagMatches&&c.etagMatches!==etags.get(key))return null;records.set(key,JSON.parse(value));etags.set(key,String(++revision));puts++;return {etag:etags.get(key)};}};
}
const ctx=vm.createContext({crypto:webcrypto,TextEncoder,console,Date,JSON,Map,Set,Response,Request,URL});
const F=vm.runInContext(fs.readFileSync('src/letterboxd-facts.js','utf8')+';LetterboxdFacts',ctx);installRawViewProjection(ctx); // AIR-558
const scratch=await mkdtemp(path.join(os.tmpdir(),'iptv-lb-baseline-'));
try{
 // Invented export: two films whose codes are stored ids, one unmatched film.
 const csv=(header,rows)=>header+'\n'+rows.map(row=>row.join(',')).join('\n')+'\n';
 const exportFiles={
  'watched.csv':csv('Date,Name,Year,Letterboxd URI',[['2024-05-01','Invented Heist','1995','https://boxd.it/Ab1'],['2024-06-01','Invented Chase','1998','https://boxd.it/Cd2'],['2024-07-01','Nobody Knows This','2001','https://boxd.it/Zz9']]),
  'ratings.csv':csv('Date,Name,Year,Letterboxd URI,Rating',[['2024-05-02','Invented Heist','1995','https://boxd.it/Ab1','4.5']]),
  'watchlist.csv':csv('Date,Name,Year,Letterboxd URI',[['2024-01-01','Invented Chase','1998','https://boxd.it/Cd2']]),
  'diary.csv':csv('Date,Name,Year,Letterboxd URI,Rating,Watched Date',[]),
 };
 const zipPath=path.join(scratch,'letterboxd-demo-user-2026-10-26-13-48-utc.zip');await writeFile(zipPath,zip(exportFiles));
 const snapshotDir=path.join(scratch,'snapshot');await mkdir(path.join(snapshotDir,'objects'),{recursive:true});
 const values={'watchlist.json':{films:[{id:'Ab1',title:'Invented Heist',original:'Invented Heist',year:1995,tmdbId:'949'},{id:'Cd2',title:'Invented Chase',original:'Invented Chase',year:1998}]}},entries=[];
 for(const [key,value] of Object.entries(values)){const bytes=Buffer.from(JSON.stringify(value)),file='objects/'+sha256(Buffer.from(key))+'.bin';await writeFile(path.join(snapshotDir,file),bytes);entries.push({key,file,size:bytes.length,sha256:sha256(bytes)});}
 await writeFile(path.join(snapshotDir,'manifest.json'),JSON.stringify({schemaVersion:1,source:{kind:'cloudflare-r2-s3',bucket:'iptv',readOnly:true},status:'consistent_fenced',noGoReasons:[],fence:{ok:true,keys:[]},changes:[],baselineIdentity:{programmeRunId:'run-test'},objects:entries}));
 const output=path.join(scratch,'out'),now=Date.parse('2026-10-27T00:00:00Z');
 const d1Main=await writeD1Input(path.join(scratch,'d1-input'),{});// AIR-558: the snapshot above holds no raw view-index, so the D1 input is the empty index

 // Plan (offline): only accepted films; private rows stay in plan.jsonl, the report carries counts only.
 const report=await plan({zip:zipPath,snapshot:snapshotDir,viewIndexFile:d1Main,output,now});
 assert.deepEqual(report.planned,{films:2,chunks:1,watched:2,rated:1,notRated:1,watchlist:1});assert.equal(report.unresolved,1);assert.equal(report.generatedAtSource,'archive_name');
 const reportText=fs.readFileSync(path.join(output,'report.json'),'utf8');for(const secret of ['Invented','Ab1','Cd2','Zz9','4.5'])assert.ok(!reportText.includes(secret),'report leaks '+secret);
 const origin=JSON.parse(fs.readFileSync(path.join(output,'origin.json'),'utf8'));
 assert.equal(origin.generatedAt,'2026-10-26T13:48:00.000Z');assert.equal(origin.archiveSha256,sha256(fs.readFileSync(zipPath)));assert.equal(origin.files['watched.csv'],sha256(exportFiles['watched.csv']));
 // ADR 0183: the same plan from a D1-derived view index (replacing the snapshot's raw object): the identity is recorded and the accepted films are the same.
 {
  const d1File=await writeD1Input(path.join(scratch,'d1-input'),{Ab1:{actualRating:4.5}});// AIR-558
  const viaD1=await plan({zip:zipPath,snapshot:snapshotDir,viewIndexFile:d1File,output:path.join(scratch,'out-d1'),now});
  assert.deepEqual(viaD1.planned,report.planned,'the D1 input leaves the accepted films as they are');
  await assert.rejects(plan({zip:zipPath,snapshot:snapshotDir,viewIndexFile:path.join(scratch,'absent.json'),output:path.join(scratch,'out-d1b'),now}),/could not be read/);
 }
 // AIR-558: omitting the option is refused (ReconcileError, exit 2) and the snapshot's raw view-index is never read as a fallback.
 await assert.rejects(plan({zip:zipPath,snapshot:snapshotDir,output:path.join(scratch,'out-none'),now}),error=>error.name==='ReconcileError'&&error.exitCode===2&&/--view-index-d1/.test(error.message));
 assert.equal(fs.existsSync(path.join(scratch,'out-none','report.json')),false);
 // Archive name and time rules.
 const renamed=path.join(scratch,'export.zip');await writeFile(renamed,zip(exportFiles));
 await assert.rejects(plan({zip:renamed,snapshot:snapshotDir,viewIndexFile:d1Main,output:path.join(scratch,'o2'),now}),/--generated-at/);
 assert.equal((await plan({zip:renamed,snapshot:snapshotDir,viewIndexFile:d1Main,output:path.join(scratch,'o3'),generatedAt:'2026-10-26T13:48:00Z',now})).generatedAtSource,'owner_declared');
 await assert.rejects(plan({zip:renamed,snapshot:snapshotDir,viewIndexFile:d1Main,output:path.join(scratch,'o4'),generatedAt:'2027-01-01T00:00:00Z',now}),/future/);
 await assert.rejects(plan({zip:zipPath,snapshot:snapshotDir,viewIndexFile:d1Main,output:path.resolve('tests','private-out'),now}),/outside the Git repository/);
 // Tampering: the archive or the plan must still match origin.json.
 const tamperedDir=path.join(scratch,'tamper');await plan({zip:zipPath,snapshot:snapshotDir,viewIndexFile:d1Main,output:tamperedDir,now});
 fs.appendFileSync(path.join(tamperedDir,'plan.jsonl'),'\n');await assert.rejects(loadVerifiedPlan({zip:zipPath,output:tamperedDir,now}),/plan.jsonl differs/);
 const other=path.join(scratch,'letterboxd-demo-user-2026-10-26-13-48-utc-copy');await mkdir(other);const otherZip=path.join(other,'letterboxd-demo-user-2026-10-26-13-48-utc.zip');
 await writeFile(otherZip,zip({...exportFiles,'ratings.csv':exportFiles['ratings.csv'].replace('4.5','3')}));await assert.rejects(loadVerifiedPlan({zip:otherZip,output,now}),/differs from origin.json/);
 const exclusion=await buildExclusion({zip:zipPath,plan:output,snapshot:snapshotDir,viewIndexFile:d1Main,output:path.join(scratch,'exclusion.json'),now});
 assert.equal(exclusion.counts.withIdentity,2);
 const emptySnap=path.join(scratch,'empty-snapshot');await mkdir(path.join(emptySnap,'objects'),{recursive:true});
 await writeFile(path.join(emptySnap,'manifest.json'),JSON.stringify({schemaVersion:1,source:{kind:'cloudflare-r2-s3',bucket:'iptv',readOnly:true},status:'consistent_fenced',noGoReasons:[],fence:{ok:true,keys:[]},changes:[],baselineIdentity:{programmeRunId:'run-test'},objects:[]}));
 await assert.rejects(buildExclusion({zip:zipPath,plan:output,snapshot:emptySnap,viewIndexFile:d1Main,output:path.join(scratch,'exclusion-bad.json'),now}));
 const inferredDir=path.join(scratch,'inferred-plan');await mkdir(inferredDir);
 const inferredLines=fs.readFileSync(path.join(output,'plan.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
 inferredLines[0].item.identity='inferred';
 const inferredText=inferredLines.map(line=>JSON.stringify(line)).join('\n')+'\n';
 const inferredOrigin=JSON.parse(fs.readFileSync(path.join(output,'origin.json'),'utf8'));
 inferredOrigin.planSha256=sha256(inferredText);inferredOrigin.identityPolicy='inferred_included';
 fs.writeFileSync(path.join(inferredDir,'plan.jsonl'),inferredText);
 fs.writeFileSync(path.join(inferredDir,'origin.json'),JSON.stringify(inferredOrigin));
 const inferredOut=path.join(scratch,'exclusion-inferred.json');
 await assert.rejects(buildExclusion({zip:zipPath,plan:inferredDir,snapshot:snapshotDir,viewIndexFile:d1Main,output:inferredOut,now}),/does not reproduce/);
 assert.equal(fs.existsSync(inferredOut),false);

 for(const file of ['src/letterboxd-facts.js','src/worker.js','src/domain/prediction-confidence.js','src/enrichment.js','src/sources.js'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/env\??\.(LETTERBOXD_BASELINE_IMPORT|LETTERBOXD_FACTS)|baselineEnabled|factsEnabled|import_disabled|facts_disabled/,file+' reads no baseline import or facts switch');
 assert.equal(fs.readFileSync('src/worker.js','utf8').includes("'/api/letterboxd/baseline/'"),false);
 const b=bucket(),on={BUCKET:b};
 const {chunks}=await loadVerifiedPlan({zip:zipPath,output,now});
 const body={origin:{archiveSha256:origin.archiveSha256,generatedAt:origin.generatedAt,generatedAtSource:origin.generatedAtSource},chunk:0,items:chunks[0]};
 await b.put('enrichment/view-index.json',JSON.stringify({Cd2:{actualRating:3}}));
 b.failOnce(key=>key===F.recordKey('lb-Cd2'));
 await assert.rejects(()=>F.commitBaselineChunk(on,body));
 const committed=await F.commitBaselineChunk(on,body);
 assert.equal(committed.replay,false);
 const sha=origin.archiveSha256,receipt=b.records.get('letterboxd/imports/'+sha+'/chunks/0.receipt.json');
 assert.deepEqual(receipt.viewBefore.Cd2,{actualRating:3});
 assert.equal(b.records.get(F.recordKey('tmdb-949')).rating.value,4.5);
 const putsAfter=b.puts;const replay=await F.commitBaselineChunk(on,body);
 assert.equal(replay.replay,true);assert.equal(b.puts,putsAfter);
 const receiptBefore=JSON.stringify(b.records.get('letterboxd/imports/'+sha+'/chunks/0.receipt.json'));
 await assert.rejects(()=>F.commitBaselineChunk(on,{...body,items:[{lid:'Ab1',facts:{watchlist:true}}]}),error=>error.code==='chunk_conflict');
 assert.equal(JSON.stringify(b.records.get('letterboxd/imports/'+sha+'/chunks/0.receipt.json')),receiptBefore);
 const foreign=bucket();
 const intentKey='letterboxd/imports/'+sha+'/chunks/0.intent.json';
 await foreign.put(intentKey,JSON.stringify({itemsHash:'foreign',archiveSha256:sha,chunk:0}));
 const intentBefore=JSON.stringify(foreign.records.get(intentKey));
 await assert.rejects(()=>F.commitBaselineChunk({BUCKET:foreign},body),error=>error.code==='chunk_conflict');
 assert.equal(JSON.stringify(foreign.records.get(intentKey)),intentBefore);
 await assert.rejects(()=>F.commitBaselineChunk(on,{...body,items:[{...chunks[0][0],identity:'inferred'}]}),error=>error.code==='invalid_request');
 const b2=bucket();
 await F.applyFilmsListScan({BUCKET:b2},{scanId:'s1',observedAt:'2026-10-26T20:00:00.000Z',films:{Ab1:3},total:1},{watchlistFilms:[{id:'Ab1',tmdbId:'949'}]});
 const floored=await F.commitBaselineChunk({BUCKET:b2},body);
 assert.equal(b2.records.get(F.recordKey('tmdb-949')).rating.value,3);assert.ok(floored.outcomes.older>=2);
}finally{await rm(scratch,{recursive:true,force:true});}
console.log('Letterboxd baseline import: plan of accepted films, retired HTTP route writes nothing, shared commit replay and conflict, inferred identity refused, summary floor passed');
