#!/usr/bin/env node
// AIR-901 (ADR 0246 7.1, G2): the OFFLINE freeze of the legacy Watchlist fact inventory the listing-evidence seed, catch-up and seal consume.
// Read-only by construction: it reads ONE frozen local bundle file (the same manifest-pinned bundle `scripts/personal-baseline-dry-run.mjs` plans over), derives the
// inventory through the ONE definition in src/personal-baseline.js (`planPersonalBaseline(bundle,{legacyInventory:true})`, which uses the delivered I7 normalizer), and prints a
// self-describing inventory JSON to stdout. It performs no network or database access, writes nothing and authorizes nothing: producing the bundle from production and every
// G2/G3 operation stay owner-gated (docs/runbooks/watchlist-listing-evidence-seed-seal.md).
//
//   node scripts/watchlist-listing-inventory.mjs <bundle.json> [--expect-manifest-digest <64 hex>] > legacy-inventory.json
//
// The printed `inventorySha256` is a SEMANTIC digest (format, bundle provenance including the shared manifest digest, pinned pointer version, known-key count, both digests, the counts); every other field of the file is either bound by those digests or refused as unknown and `legacyDigest` are pins of the GO envelope: the operator recomputes it from `legacyFacts` and refuses a file whose own digest differs, so a hand-edited inventory
// can never pass. Refusals print one typed JSON line to stderr and exit 1; usage errors exit 2.
import fs from 'node:fs';
import {planPersonalBaseline} from '../src/personal-baseline.js';
import {legacyInventoryIdentity,frozenWitnessIdentity} from '../src/watchlist-listing-evidence.js';
import {INVENTORY_FORMAT,readInventory,inventoryCounts} from './watchlist-listing-inventory-format.mjs';

// The inventory document for one frozen bundle. Pure; the CLI below only reads the file and prints it.
// `expectedManifestDigest` (optional, 64 hex) is the digest the reviewed freeze receipt recorded: the shared canonical manifest digest (`sectionDigest(bundle.manifest)`, the planner's
// own canonical-JSON SHA-256 over the WHOLE manifest, freeze receipts included). A bundle whose manifest differs refuses at this boundary.
export async function buildInventory(bundle,{expectedManifestDigest=null}={}){
 const plan=await planPersonalBaseline(bundle,{legacyInventory:true});
 if(expectedManifestDigest!==null&&expectedManifestDigest!==plan.legacyInventory.manifestDigest)throw Object.assign(new Error('manifest digest differs from the reviewed freeze receipt'),{code:'manifest_digest_pin_mismatch'});
 const identity=await legacyInventoryIdentity(plan.legacyInventory.facts);
 if(identity.digest!==plan.legacyInventory.digest)throw Object.assign(new Error('inventory digest disagrees with its facts'),{code:'inventory_digest_mismatch'});
 const frozenIdentity=await frozenWitnessIdentity(plan.legacyInventory.frozen.witnesses,plan.legacyInventory.frozen.excluded);
 if(!frozenIdentity.ok)throw Object.assign(new Error('frozen witnesses are malformed'),{code:'inventory_shape'});
 const counts=inventoryCounts({input:plan.legacyInventory.facts.length,...identity},frozenIdentity);
 const document={
  format:INVENTORY_FORMAT,
  bundle:{manifestId:plan.manifestId,frozenAt:plan.frozenAt,planDigest:plan.digest,manifestDigest:plan.legacyInventory.manifestDigest},
  legacyDigest:identity.digest,
  counts,
  legacyFacts:plan.legacyInventory.facts,
  frozen:{digest:frozenIdentity.digest,pinnedPointerVersion:plan.legacyInventory.frozen.pinnedPointerVersion,knownKeys:plan.legacyInventory.frozen.knownKeys,witnesses:frozenIdentity.rows,excluded:frozenIdentity.excluded},
 };
 // The document must read back through the operator's own reader before it is printed, so the file the owner reviews is the file the operator accepts.
 const read=await readInventory(JSON.stringify(document));
 if(!read.ok)throw Object.assign(new Error('inventory does not read back: '+read.reason),{code:read.reason});
 return {...document,inventorySha256:read.inventorySha256};
}

export {INVENTORY_FORMAT,readInventory};

const invoked=process.argv[1]&&import.meta.url===new URL('file://'+process.argv[1]).href;
if(invoked){
 const [file,...extra]=process.argv.slice(2);
 const pin=extra[0]==='--expect-manifest-digest'?extra.slice(1):null;
 if(!file||(pin?pin.length!==1||!/^[0-9a-f]{64}$/.test(pin[0]):extra.length)){console.error(JSON.stringify({error:'usage',message:'node scripts/watchlist-listing-inventory.mjs <bundle.json> [--expect-manifest-digest <64 hex>]'}));process.exit(2);}
 try{
  const inventory=await buildInventory(JSON.parse(fs.readFileSync(file,'utf8')),{expectedManifestDigest:pin?pin[0]:null});
  process.stdout.write(JSON.stringify(inventory,null,1)+'\n');
 }catch(error){
  console.error(JSON.stringify(error&&typeof error.code==='string'?{error:error.code,message:error.message}:{error:'invalid_bundle',message:String(error?.message??error)}));
  process.exit(1);
 }
}
