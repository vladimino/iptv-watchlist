// AIR-946: fixtures built on a chain below 0107 add its index: the deployed Film-lane signal reads name it.
import fs from 'node:fs';
export const SIGNAL_PENDING_INDEX=/CREATE INDEX enrichment_signal_pending[^;]*;/.exec(fs.readFileSync(new URL('../../migrations/0107_enrichment_signal_pending.sql',import.meta.url),'utf8'))[0];
