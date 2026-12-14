// AIR-743. The production activation operator. DORMANT: merging it authorizes nothing and this PR never runs it against production.
// Default is a read-only status. --activate is the one write, and only with the pinned operator digest, the approved pins and an owner GO link.
// It uses the existing D1 REST adapter (scripts/d1-adapter.mjs, scripts/published-epg-production.mjs). A lost response is classified once and never retried.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {activateOnce,readActivationPins} from '../src/watchlist-discovery-activation.js';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
export const PINNED_FILES=Object.freeze(['scripts/watchlist-discovery-activation.mjs','src/watchlist-discovery-activation.js','src/watchlist-discovery-ack.js']);
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=()=>sha256(PINNED_FILES.map(file=>file+':'+sha256(fs.readFileSync(path.join(ROOT,file)))).join('\n'));
const whole=value=>/^\d+$/.test(String(value))?Number(value):undefined;
const flag=(argv,name)=>argv.includes(name);
const value=(argv,name)=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:undefined;};

export function expectFromArgs(argv){
 return {
  schema:whole(value(argv,'--expect-schema')),
  authorityGeneration:whole(value(argv,'--expect-authority-generation')),
  wakeMode:value(argv,'--expect-wake'),
  wakeGeneration:whole(value(argv,'--expect-wake-generation')),
  pointerVersion:whole(value(argv,'--expect-version')),
  epoch:whole(value(argv,'--expect-epoch')),
  watermarkRows:whole(value(argv,'--expect-watermark-rows')),
  handoffRows:whole(value(argv,'--expect-handoff-rows')),
  ackRows:whole(value(argv,'--expect-ack-rows')),
 };
}

// The shared binding's prepare() only grows a statement after bind(), and its first() treats a missing result array as an empty table. Catalogue reads call prepare(sql).all() with no bind, and a missing watermark row must stay distinct from a missing response.
export function activationBinding(adapter){
 const base=createPublishedBinding(adapter);
 return {
  prepare(sql){
   return {
    bind(...params){
     const prepared=base.prepare(sql).bind(...params);
     return {
      text:prepared.text,sql:prepared.sql,params:prepared.params,bound:prepared.bound,
      async first(){const rows=await adapter.allStrict(sql,params);return rows.length?rows[0]:null;},
      async all(){return {results:await adapter.allStrict(sql,params)};},
      async run(){return prepared.run();},
     };
    },
    all(){return this.bind().all();},
    first(){return this.bind().first();},
   };
  },
  batch:statements=>base.batch(statements),
 };
}

export async function execute(command,{binding,expect,confirm=false,go=null,operator=null,now=Date.now()}={}){
 const pins=await readActivationPins(binding);
 if(command==='status')return {operation:'status',writes:false,ok:pins.ok===true,operatorSha256:operatorSha256(),pins};
 if(command!=='activate')return {operation:command,ok:false,status:'rejected',reason:'usage',retry:false};
 if(operator!==operatorSha256())return {operation:'activate',ok:false,status:'rejected',reason:'operator_digest',retry:false};
 if(typeof go!=='string'||!go.startsWith('https://'))return {operation:'activate',ok:false,status:'rejected',reason:'go',retry:false};
 const out=await activateOnce(binding,{expect,confirmGo:confirm===true,now});
 return {operation:'activate',operatorSha256:operatorSha256(),go,...out};
}

export async function runWatchlistDiscoveryActivation({argv=process.argv,env=process.env,stdout=console.log,stderr=console.error,binding=null,fetchImpl=null}={}){
 const command=flag(argv,'--activate')?'activate':'status';
 const target=value(argv,'--target');
 if(command==='activate'&&target!==PRODUCTION_DATABASE_NAME){stderr('refused: --activate requires --target iptv');return 2;}
 let source=binding;
 if(!source){
  if(value(argv,'--file')){stderr('refused: this operator has no local-file target');return 2;}
  const target=productionTarget(env);
  const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:fetchImpl||fetch});
  const described=await adapter.describe();
  if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME){stderr('refused: the database is not iptv');return 3;}
  source=activationBinding(adapter);
 }
 const out=await execute(command,{binding:source,expect:expectFromArgs(argv),confirm:value(argv,'--confirm')==='activate',go:value(argv,'--go')||null,operator:value(argv,'--operator-sha256')||null});
 stdout(JSON.stringify(out));
 return out.ok?0:1;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 process.exitCode=await runWatchlistDiscoveryActivation();
}
