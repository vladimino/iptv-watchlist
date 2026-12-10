// AIR-901: the frozen legacy inventory FILE format shared by the freeze CLI (scripts/watchlist-listing-inventory.mjs) and the owner-only operator
// (scripts/watchlist-listing-evidence-production.mjs). Kept apart so the operator's pinned execution closure does not include the baseline planner.
import {legacyInventoryIdentity} from '../src/watchlist-listing-evidence.js';

export const INVENTORY_FORMAT='watchlist-listing-legacy-inventory/1';

// What the operator accepts: the exact format, a `legacyFacts` array and a digest that is the recomputation of those facts. Returns {ok:true,legacyFacts,legacyDigest,counts} or {ok:false,reason}.
export async function readInventory(text){
 let document;
 try{document=JSON.parse(text);}catch{return {ok:false,reason:'inventory_unreadable'};}
 if(!document||typeof document!=='object'||document.format!==INVENTORY_FORMAT||!Array.isArray(document.legacyFacts)||typeof document.legacyDigest!=='string')return {ok:false,reason:'inventory_shape'};
 const identity=await legacyInventoryIdentity(document.legacyFacts);
 if(!identity.ok||identity.digest!==document.legacyDigest)return {ok:false,reason:'inventory_digest_mismatch'};
 return {ok:true,legacyFacts:document.legacyFacts,legacyDigest:document.legacyDigest,counts:{input:document.legacyFacts.length,distinctKeys:identity.chosen.length}};
}
