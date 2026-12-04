// AIR-770: the on-hold migrations (migrations/on-hold) are not part of the active chain. Their dormant-feature tests still prove the frozen
// SQL, so they build the historical chain explicitly: the active files up to 0057, then the on-hold files in their original numbers.
// The active 0058 (catalog_enrichment_episode) is deliberately NOT in this chain: it does not depend on them and they do not depend on it.
import fs from 'node:fs';
const active=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&name<'0058').sort();
const hold=fs.readdirSync('migrations/on-hold').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
export const holdNames=()=>[...active,...hold].sort();
export const holdRead=name=>fs.readFileSync((hold.includes(name)?'migrations/on-hold/':'migrations/')+name,'utf8');
