// AIR-743. Local scratch only: this script has no production binding. Default is a read-only preflight.
// --apply calls the one fenced activation and stops; it never retries. A production run is a separate owner GO.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {activateOnce, readActivationPins} from '../src/watchlist-discovery-activation.js';
import {d1Standin} from '../tests/d1-standin.mjs';

const flag=(argv,name)=>argv.includes(name);
const value=(argv,name)=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:undefined;};
const integer=text=>/^-?\d+$/.test(String(text))?Number(text):undefined;

export async function runWatchlistDiscoveryActivation({argv=process.argv,stdout=console.log,stderr=console.error}={}){
 const file=value(argv,'--file');
 if(!file||!fs.existsSync(file)){stderr('refused: --file must be a local sqlite scratch');return 2;}
 const source=d1Standin(file);
 const pins=await readActivationPins(source);
 if(!pins.ok){stderr('preflight unavailable: '+pins.reason);return 1;}
 const {ok,...shown}=pins;
 stdout(JSON.stringify({preflight:shown}));
 if(!flag(argv,'--apply'))return 0;
 const expect={
  schema:integer(value(argv,'--expect-schema')),
  wakeMode:value(argv,'--expect-wake'),
  wakeGeneration:integer(value(argv,'--expect-wake-generation')),
  pointerVersion:integer(value(argv,'--expect-version')),
  epoch:integer(value(argv,'--expect-epoch')),
  watermarkRows:integer(value(argv,'--expect-watermark-rows')),
  handoffRows:integer(value(argv,'--expect-handoff-rows')),
 };
 const out=await activateOnce(source,{expect,confirmGo:flag(argv,'--confirm-go'),now:Date.parse(value(argv,'--now')||'')||Date.now()});
 stdout(JSON.stringify({activation:out}));
 return out.ok?0:1;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 process.exitCode=await runWatchlistDiscoveryActivation();
}
