#!/usr/bin/env node
// AIR-901 (ADR 0246 7.1, G2): the OFFLINE freeze of the legacy Watchlist fact inventory the listing-evidence seed, catch-up and seal consume.
// Read-only by construction: it reads ONE frozen local bundle file (the same manifest-pinned bundle `scripts/personal-baseline-dry-run.mjs` plans over), derives the
// inventory through the ONE definition in src/personal-baseline.js (`planPersonalBaseline(bundle,{legacyInventory:true})`, which uses the delivered I7 normalizer), and prints a
// self-describing inventory JSON to stdout. It performs no network or database access, writes nothing and authorizes nothing: producing the bundle from production and every
// G2/G3 operation stay owner-gated (docs/runbooks/watchlist-listing-evidence-seed-seal.md).
//
//   node scripts/watchlist-listing-inventory.mjs <bundle.json> > legacy-inventory.json
//
// The printed `legacyDigest` is the pin of the GO envelope: the operator recomputes it from `legacyFacts` and refuses a file whose own digest differs, so a hand-edited inventory
// can never pass. Refusals print one typed JSON line to stderr and exit 1; usage errors exit 2.
import fs from 'node:fs';
import {planPersonalBaseline} from '../src/personal-baseline.js';
import {legacyInventoryIdentity} from '../src/watchlist-listing-evidence.js';
import {INVENTORY_FORMAT,readInventory} from './watchlist-listing-inventory-format.mjs';

// The inventory document for one frozen bundle. Pure; the CLI below only reads the file and prints it.
export async function buildInventory(bundle){
 const plan=await planPersonalBaseline(bundle,{legacyInventory:true});
 const identity=await legacyInventoryIdentity(plan.legacyInventory.facts);
 if(identity.digest!==plan.legacyInventory.digest)throw Object.assign(new Error('inventory digest disagrees with its facts'),{code:'inventory_digest_mismatch'});
 return {
  format:INVENTORY_FORMAT,
  bundle:{manifestId:plan.manifestId,frozenAt:plan.frozenAt,planDigest:plan.digest},
  legacyDigest:identity.digest,
  counts:{input:plan.legacyInventory.facts.length,distinctKeys:identity.chosen.length,duplicateWithinInput:identity.duplicateWithinInput,degradedTime:identity.degradedKeys.length,excluded:identity.excluded.length},
  degradedTime:identity.degradedKeys,
  excluded:identity.excluded,
  legacyFacts:plan.legacyInventory.facts,
 };
}

export {INVENTORY_FORMAT,readInventory};

const invoked=process.argv[1]&&import.meta.url===new URL('file://'+process.argv[1]).href;
if(invoked){
 const [file,...extra]=process.argv.slice(2);
 if(!file||extra.length){console.error(JSON.stringify({error:'usage',message:'node scripts/watchlist-listing-inventory.mjs <bundle.json>'}));process.exit(2);}
 try{
  const inventory=await buildInventory(JSON.parse(fs.readFileSync(file,'utf8')));
  process.stdout.write(JSON.stringify(inventory,null,1)+'\n');
 }catch(error){
  console.error(JSON.stringify(error&&typeof error.code==='string'?{error:error.code,message:error.message}:{error:'invalid_bundle',message:String(error?.message??error)}));
  process.exit(1);
 }
}
