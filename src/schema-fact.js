// AIR-946. The one isolate-level cache of POSITIVE schema readiness answers (docs/architecture/persistence-and-migration.md#schema-readiness-probes).
// A probe of sqlite_master or pragma_table_info reads the whole schema catalogue (about a thousand D1 rows_read), so a proven answer is kept per D1 binding for a bounded time.
// Rules: only a fact that a migration moves FORWARD (an object exists, a column exists); only a positive answer (`keep(value)` true) is kept, so absent, partial, unknown and failed answers are read every time;
// never a marker, mode, generation, seal or any other row that changes. A statement inside a write batch that asserts the schema is not served from here.
// The Worker bundle inlines this file into every scope that imports it (scripts/bundle-scope.mjs), so all state lives on globalThis and the copies share it.
export const SCHEMA_FACT_TTL_MS=600000;
// A wrapper of a D1 binding (meter, timer, request scope) answers this symbol with the binding it wraps; without it the wrapper would be its own cache key and the fact would live only as long as the wrapper.
// The value `false` opts a binding out: every probe is sent (a tool that accounts for each statement).
export const D1_BINDING=Symbol.for('iptv.d1.binding');
// True while a positive answer is kept: a caller that batches its probe with other reads then leaves the statement out.
export function schemaFactKept(db,key){
 const hit=globalThis[Symbol.for('iptv.schemaFacts')]?.get(db?.[D1_BINDING]??db)?.get(key);
 return !!hit&&Date.now()-hit.at<SCHEMA_FACT_TTL_MS;
}
export async function readSchemaFact(db,key,read,keep=value=>value===true){
 const cache=(globalThis[Symbol.for('iptv.schemaFacts')]??=new WeakMap());
 const binding=db?.[D1_BINDING]??db;
 if(!binding||typeof binding!=='object')return read();
 let facts=cache.get(binding);
 const hit=facts?.get(key);
 if(hit&&Date.now()-hit.at<SCHEMA_FACT_TTL_MS)return hit.value;
 const value=await read();
 if(keep(value)){
  if(!facts)cache.set(binding,facts=new Map());
  facts.set(key,{value,at:Date.now()});
 }
 return value;
}
