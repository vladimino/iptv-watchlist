// AIR-856: one synthetic world for the availability filter and sort of the canonical Film search, on the real migration chain, and its brute-force answer computed from the same model without any SQL of the
// readers. The default size is small; FULL_VOLUME has the measured size of a production generation (rows and Films only: every title, id and reference is synthetic).
import crypto from 'node:crypto';
import {migrated,sql} from '../prediction-d1-flow-lib.mjs';
import {buildFilmSearchRows,planFilmSearchReplace} from '../../src/domain/film-search-index.js';
import {filmAvailability} from '../../src/domain/film-availability.js';

export const NOW=1766400000000,HOUR=3600000,RUN='run-1',GENERATION=5;
export const CORE_VOLUME={films:240,redirects:36,broadcast:120,rows:360,generations:2};
export const FULL_VOLUME={films:15400,redirects:1500,broadcast:7100,rows:19200,generations:5};
const AT='2026-12-22T10:00:00.000Z';
const PER_FILM_MAX=50,MAX_FILMS=16;
export const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const hex=(text,n)=>crypto.createHash('sha256').update(text).digest('hex').slice(0,n);
const WORDS=['Harbor','Lantern','Meadow','Copper','Winter','Signal','Orchard','Granite'];

export function buildWorld(size=CORE_VOLUME,{seed=7}={}){
 let state=seed;
 const random=()=>{state=(state+0x6D2B79F5)|0;let t=Math.imul(state^state>>>15,1|state);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};
 const below=n=>Math.floor(random()*n);
 const films=[],rows=[],redirects=[],evidence=[];
 let channel=0;
 const film=(key,extra={})=>{
  const n=films.length;
  const item={id:'film:'+hex(key,24),key,title:WORDS[n%WORDS.length]+' '+n,tmdb:String(100000+n),lid:'L'+hex('lid'+key,6)+n,runtime:n%10?80+n%60:null,year:1950+n%70,genres:n%5?['Drama']:['Horror'],watch:n%16===0,indexed:true,ancestors:[],refused:false,...extra};
  films.push(item);return item;
 };
 const show=(owner,startH,{endMin=105,stored=owner.id,lid=owner.lid,tmdb=owner.tmdb,run=RUN,at=null}={})=>{
  const start=at??NOW+Math.round(startH*12)*300000;
  rows.push({run,owner,stored,start,end:endMin==null?null:start+endMin*60000,lid,tmdb,channel:'c'+channel++,filmKey:lid??'tmdb_'+tmdb});
 };
 const retire=(target,name,to=target.id)=>{const id='film:'+hex('old'+name,24);redirects.push({from:id,to});target.ancestors.push(id);return id;};

 for(let i=0;i<size.films;i++)film('f'+i);
 // Redirects of one hop, and every fourth of two hops (the middle Film keeps its row, as the foreign key requires, and is no search result).
 for(let i=0;i<size.redirects;i++){
  const target=films[below(size.films)];
  if(target.ancestors.length>4){i--;continue;}
  const first=retire(target,'r'+i);
  if(i%4===0&&++i<size.redirects)retire(target,'r'+i,first);
 }
 // Ordinary broadcasts: starts on a five-minute grid, so equal sort values are common; some rows are stored under a retired id, some have no usable end.
 const pool=films.slice(0,size.broadcast),stored=owner=>owner.ancestors.length&&below(2)?owner.ancestors[below(owner.ancestors.length)]:owner.id;
 for(let i=0;i<size.rows;i++){
  const owner=i<size.broadcast?pool[i]:pool[Math.floor(size.broadcast*random()**1.3)],dice=below(100);
  show(owner,-78+random()*130,{endMin:dice<3?null:dice<4?0:90+below(12)*5,stored:stored(owner),lid:dice%2?owner.lid:null});
 }
 // Named cases. Each states what it is; the oracle below decides from the same facts.
 const named={};
 const add=(name,extra)=>named[name]=film('case-'+name,extra);
 const many=add('manyRows');for(let i=0;i<PER_FILM_MAX+3;i++)show(many,-60+i/12);
 const stale=add('staleArchive');show(stale,-5,{tmdb:named.manyRows.tmdb});show(stale,3);
 const staleOnly=add('staleOnly');show(staleOnly,-6,{lid:'Lforeign'});
 const unbound=add('unbound');show(unbound,-4);show(unbound,30,{stored:null});
 const unboundOnly=add('unboundOnly');show(unboundOnly,-4,{stored:null,lid:null});
 const conflict=add('conflict',{refused:true,untrusted:true});show(conflict,-3);
 const refuted=add('refuted',{refused:true});show(refuted,-3);evidence.push(refuted);
 const fanout=add('fanout',{refused:true});for(let i=0;i<3*MAX_FILMS;i++)retire(fanout,'fan'+i);show(fanout,-2);show(fanout,-1.5,{stored:fanout.ancestors[3]});
 const edge=add('windowEdge');show(edge,0,{at:NOW-72*HOUR});
 const lastIn=add('lastArchiveMs');show(lastIn,0,{at:NOW-72*HOUR+1});
 const ahead=add('dayAhead');show(ahead,0,{at:NOW+24*HOUR});
 const inside=add('insideDay');show(inside,0,{at:NOW+24*HOUR-1});
 const live=add('onAir');show(live,-0.5);
 const noEnd=add('soonNoEnd',{runtime:null});show(noEnd,2,{endMin:null});
 const noEndTwin=add('soonNoEndTwin',{runtime:null});show(noEndTwin,3,{endMin:null});
 const unknown=add('startedNoEnd',{runtime:null});show(unknown,-2,{endMin:null});
 const byRuntime=add('endByRuntime',{runtime:100});show(byRuntime,-10,{endMin:null,stored:retire(byRuntime,'one')});
 const twoHop=add('twoHop',{runtime:61});{const mid=retire(twoHop,'mid');show(twoHop,-9,{endMin:null,stored:retire(twoHop,'far',mid)});}
 for(const name of ['tieA','tieB','tieC'])show(add(name),0,{at:NOW-20*HOUR});
 for(const name of ['soonTieA','soonTieB'])show(add(name),4);
 const lag=add('notIndexed',{indexed:false});show(lag,-7);
 // Rows of a stored Film that exists nowhere: no result, and no other Film loses its value.
 show({id:'film:'+hex('ghost',24),lid:'Lghost',tmdb:'99999999'},-8);
 return {films,rows,redirects,evidence,named,size};
}

export function writeWorld(world){
 const file=migrated();
 const insert=(table,columns,list)=>{for(let at=0;at<list.length;at+=400)sql(file,`INSERT INTO ${table} (${columns}) VALUES ${list.slice(at,at+400).map(values=>'('+values.map(lit).join(',')+')').join(',')}`);};
 sql(file,`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${AT}','${'a'.repeat(64)}','${AT}'),('run-2','published','${AT}','${'b'.repeat(64)}','${AT}');
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=${GENERATION} WHERE id=1`);
 const {films}=world,middle=new Set(world.redirects.map(item=>item.to));
 insert('film','id,contract_version,original_title,updated_at',[...films.map(item=>[item.id,1,item.title,AT]),...world.redirects.filter(item=>middle.has(item.from)).map(item=>[item.from,1,null,AT])]);
 insert('canonical_revision','kind,id,revision,updated_at',films.map(item=>['film',item.id,1,AT]));
 insert('film_external_id','film_id,scheme,value,trusted,conflicting',films.flatMap(item=>[[item.id,'tmdb',item.tmdb,1,0],[item.id,'letterboxd',item.lid,item.untrusted?0:1,0]]));
 insert('film_metadata','film_id,schema_version,year,runtime,genres_json,payload_json,updated_at',films.map(item=>[item.id,1,item.year,item.runtime,JSON.stringify(item.genres),'{}',AT]));
 insert('watchlist_film','film_id,updated_at',films.filter(item=>item.watch).map(item=>[item.id,AT]));
 insert('film_redirect','from_id,to_film_id,at',world.redirects.map(item=>[item.from,item.to,AT]));
 insert('film_identity_evidence','evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at',
  world.evidence.map(item=>[hex(item.id,64),item.id,'letterboxd_lid',item.lid,'same_work','tmdb_movie',item.tmdb,'refutes','ratings_diary','page_check',hex('root'+item.id,64),null,null,AT,'live','req-1',AT]));
 const statements=films.filter(item=>item.indexed).flatMap(item=>planFilmSearchReplace(buildFilmSearchRows({filmId:item.id,displayTitle:item.title,originalTitle:item.title})).filter(({sql:text})=>!/^\s*DELETE/i.test(text)));
 for(let at=0;at<statements.length;at+=200)sql(file,statements.slice(at,at+200).map(({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>lit(params[i++]));}).join(';\n'));
 const row=(item,run)=>[run,item.filmKey,item.channel,item.start,item.end,'Channel','T','discovery',item.lid,item.tmdb,item.stored],columns='programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,source_lid,source_tmdb,canonical_film_id';
 for(let g=1;g<world.size.generations;g++)insert('published_epg_show',columns,world.rows.map(item=>row({...item,start:item.start-g*24*HOUR,end:item.end==null?null:item.end-g*24*HOUR},'earlier-'+g)));
 insert('published_epg_show',columns,world.rows.map(item=>row(item,RUN)));
 return file;
}

// The brute-force answer of ADR 0248 decisions 6, 7 and 10 (as amended: the window read, no row cap per Film, and only a complete set proves anything about a Film outside it) for every Film of the search catalog: {id: {state, value: [rank, ms]|null, coverage, lifecycle}}.
export function answers(world,asOf=NOW,{referenceLess=false,complete=false}={}){
 const byOwner=new Map();
 for(const row of world.rows)if(row.run===RUN){if(!byOwner.has(row.owner))byOwner.set(row.owner,[]);byOwner.get(row.owner).push(row);}
 const out=new Map();
 for(const film of world.films){
  if(!film.indexed)continue;
  const all=byOwner.get(film)||[],attached=all.filter(row=>row.stored!==null&&row.start>=asOf-72*HOUR&&row.start<asOf+24*HOUR).sort((a,b)=>a.start-b.start||(a.channel<b.channel?-1:1));
  const authorized=row=>(row.lid===null||row.lid===film.lid)&&(row.tmdb===null||row.tmdb===film.tmdb);
  const known=film.refused?[]:attached.filter(authorized);
  const incomplete=referenceLess||film.refused||!attached.every(authorized)||all.some(row=>row.stored===null)||(!complete&&!attached.length);
  const lifecycle=filmAvailability(known.map(row=>({start:row.start,end:row.end})),asOf,{runtimeMinutes:film.runtime});
  const value=incomplete||lifecycle.state==='unavailable'?null:lifecycle.state==='available'?[0,lifecycle.archiveUntil]:[1,lifecycle.appearsAt??Infinity];
  out.set(film.id,{state:lifecycle.state,value,coverage:incomplete?'incomplete':'known_only',lifecycle});
 }
 return out;
}
// The ids of `ids` in the availability order: the valued Films by (rank, value, id), reversed by `desc`, then the others by id.
export function availabilityOrder(answer,ids,direction='asc'){
 const text=(a,b)=>a<b?-1:a>b?1:0,number=(a,b)=>a===b?0:a<b?-1:1;
 const valued=ids.filter(id=>answer.get(id).value).sort((a,b)=>{const x=answer.get(a).value,y=answer.get(b).value;return number(x[0],y[0])||number(x[1],y[1])||text(a,b);});
 if(direction==='desc')valued.reverse();
 return [...valued,...ids.filter(id=>!answer.get(id).value).sort(text)];
}
