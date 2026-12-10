// AIR-901: the frozen listing inventory FILE format shared by the freeze CLI (scripts/watchlist-listing-inventory.mjs) and the owner-only operator
// (scripts/watchlist-listing-evidence-production.mjs). Kept apart so the operator's pinned execution closure does not include the baseline planner.
//
// One file carries the COMPLETE acceptance set of the Stage A freeze: the legacy facts (pinned by `legacyDigest`), the frozen non-legacy witnesses of the shared freeze, i.e. every
// retained member / change / pointer member / ledger key the frozen bundle knew (pinned by `frozen.digest`), the provenance of the frozen bundle (manifest id, freeze time, plan digest)
// and the counts. `inventorySha256` binds the whole document, so one operator pin covers the reviewed file. Retention may prune a retained witness between the freeze and the seed; the
// seed therefore inserts every frozen key that is no longer durable live, with the frozen time (never invented), and parity is asserted over them.
import {createHash} from 'node:crypto';
import {legacyInventoryIdentity,frozenWitnessIdentity} from '../src/watchlist-listing-evidence.js';

export const INVENTORY_FORMAT='watchlist-listing-legacy-inventory/2';
const HEX64=/^[0-9a-f]{64}$/;
const stable=value=>JSON.stringify(value,(key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item);

// The counts of an inventory, recomputed from its own content (never trusted from the file).
export const inventoryCounts=(legacy,frozen)=>({input:legacy.input,distinctKeys:legacy.chosen.length,duplicateWithinInput:legacy.duplicateWithinInput,degradedTime:legacy.degradedKeys.length,excluded:legacy.excluded.length,frozenWitnesses:frozen.rows.length,frozenExcluded:frozen.excluded.length});
// The pin of the whole reviewed document: format, bundle provenance, both digests and the counts.
export const inventorySha256=(document,legacyDigest,frozenDigest,counts)=>createHash('sha256').update(stable({format:INVENTORY_FORMAT,bundle:document.bundle,pinnedPointerVersion:document.frozen.pinnedPointerVersion,legacyDigest,frozenDigest,counts})).digest('hex');

// What the operator accepts. Refuses a wrong format, a missing block, a digest that is not the recomputation of its content, counts that disagree with the recomputed counts and
// bundle provenance that is not shaped. Returns {ok:true,...} or {ok:false,reason}.
export async function readInventory(text){
 let document;
 try{document=JSON.parse(text);}catch{return {ok:false,reason:'inventory_unreadable'};}
 if(!document||typeof document!=='object'||document.format!==INVENTORY_FORMAT||!Array.isArray(document.legacyFacts)||typeof document.legacyDigest!=='string')return {ok:false,reason:'inventory_shape'};
 const frozen=document.frozen;
 if(!frozen||typeof frozen!=='object'||!Array.isArray(frozen.witnesses)||!Array.isArray(frozen.excluded)||typeof frozen.digest!=='string'||!Number.isInteger(frozen.pinnedPointerVersion)||frozen.pinnedPointerVersion<0)return {ok:false,reason:'inventory_shape'};
 const bundle=document.bundle;
 if(!bundle||typeof bundle!=='object'||typeof bundle.manifestId!=='string'||!bundle.manifestId||typeof bundle.frozenAt!=='string'||!HEX64.test(String(bundle.planDigest)))return {ok:false,reason:'inventory_shape'};
 const legacy=await legacyInventoryIdentity(document.legacyFacts);
 if(!legacy.ok||legacy.digest!==document.legacyDigest)return {ok:false,reason:'inventory_digest_mismatch'};
 const frozenIdentity=await frozenWitnessIdentity(frozen.witnesses,frozen.excluded);
 if(!frozenIdentity.ok)return {ok:false,reason:'inventory_shape'};
 if(frozenIdentity.digest!==frozen.digest)return {ok:false,reason:'inventory_digest_mismatch'};
 const counts=inventoryCounts({input:document.legacyFacts.length,...legacy},frozenIdentity);
 if(stable(counts)!==stable(document.counts))return {ok:false,reason:'inventory_counts_mismatch'};
 return {ok:true,legacyFacts:document.legacyFacts,legacyDigest:document.legacyDigest,frozenWitnesses:frozen.witnesses,frozenExcluded:frozen.excluded,frozenDigest:frozen.digest,pinnedPointerVersion:frozen.pinnedPointerVersion,
  bundle,counts,inventorySha256:inventorySha256(document,document.legacyDigest,frozen.digest,counts)};
}
