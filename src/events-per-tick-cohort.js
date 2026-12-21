// AIR-928 (owner decision 11 Dec 2026): PURE classifier of the legacy R2 Events objects that are technical Catalog Enrichment PER-TICK events. It reads nothing, writes nothing and has no side effect; it is the one place that
// decides, from the parsed object and its key, whether an object is in the retirement cohort. It is conservative on purpose: only an object that matches the exact shape of `tickEvent` (src/catalog-enrichment-store.js) AND a consistent key is
// `per_tick`. Anything of type `catalog_enrichment` that is not provably a per-tick or provably an episode report is `ambiguous` and is never part of a delete set. Other types are never touched.
//
// The two Events share `type: 'catalog_enrichment'` (ADR 0233 reuses it), so the type alone proves nothing and neither does the key prefix. The discriminators are:
//   per-tick       : flat body {id,type,at,outcome in finished|stopped,counts,bySource,...}; id is the run's `tick_id`; no `details`, no `report`.
//   episode report : D1 route only; id `ceep-<lowerGen>-final`, `ceep-<lowerGen>-hour-<YYYYMMDDtHH>` or `ceep-<lowerGen>-<transition>-1`; body carries `details.report` in transition|final|progress (or the flattened `report`). KEPT.
export const EVENT_TYPE='catalog_enrichment';
export const CLASS=Object.freeze({PER_TICK:'per_tick',EPISODE_REPORT:'episode_report',OTHER_TYPE:'other_type',AMBIGUOUS:'ambiguous',UNREADABLE:'unreadable'});
// Every top-level field `tickEvent` can emit, including the optional ones (provenance, person, the legacy `pub` transport marker, stop, startedAt, durationMs).
const TICK_KEYS=Object.freeze(['id','type','at','outcome','stop','startedAt','durationMs','counts','provenance','person','pub','bySource']);
const TICK_REQUIRED=Object.freeze(['id','type','at','outcome','counts','bySource']);
const ITEMS_KEY=/^events\/items\/(\d{13})-([a-zA-Z0-9_.:-]{1,160})\.json$/;
const PUB_KEY=/^events\/pub\/([a-zA-Z0-9_.:-]{1,160})\.json$/;
const isPlain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const isoMs=value=>typeof value==='string'&&value.length>=20&&value.length<=40&&Number.isFinite(Date.parse(value))?Date.parse(value):null;

// The id and the time a legacy key claims, or null for a key of neither legacy layout.
export function keyFacts(key){
 const items=ITEMS_KEY.exec(String(key));
 if(items)return {layout:'items',id:items[2],keyAtMs:9999999999999-Number(items[1])};
 const pub=PUB_KEY.exec(String(key));
 if(pub)return {layout:'pub',id:pub[1],keyAtMs:null};
 return null;
}
const verdict=(klass,reason,extra={})=>({class:klass,reason,...extra});

// bytes: Uint8Array | Buffer | string of the stored object. -> {class, reason, id, atMs, layout}
export function classifyObject(key,bytes){
 const facts=keyFacts(key);
 let value;
 try{value=JSON.parse(typeof bytes==='string'?bytes:new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
 catch{return verdict(CLASS.UNREADABLE,'invalid_utf8_or_json',{layout:facts?.layout??null});}
 if(!isPlain(value))return verdict(CLASS.UNREADABLE,'not_an_object',{layout:facts?.layout??null});
 const base={id:typeof value.id==='string'?value.id:null,layout:facts?.layout??null};
 if(value.type!==EVENT_TYPE)return verdict(CLASS.OTHER_TYPE,'type_differs',base);
 // Episode report first: it must never be swept into the cohort, whatever else it resembles.
 const report=isPlain(value.details)?value.details.report:value.report;
 if((typeof value.id==='string'&&value.id.startsWith('ceep-'))||report==='transition'||report==='final'||report==='progress')return verdict(CLASS.EPISODE_REPORT,'episode_report',base);
 if(!facts)return verdict(CLASS.AMBIGUOUS,'key_not_legacy_layout',base);
 const keys=Object.keys(value);
 const unknown=keys.filter(name=>!TICK_KEYS.includes(name));
 if(unknown.length)return verdict(CLASS.AMBIGUOUS,'unknown_top_level_field',{...base,fields:unknown.sort()});
 const missing=TICK_REQUIRED.filter(name=>!keys.includes(name));
 if(missing.length)return verdict(CLASS.AMBIGUOUS,'missing_tick_field',{...base,fields:missing});
 if(!['finished','stopped'].includes(value.outcome))return verdict(CLASS.AMBIGUOUS,'outcome_not_terminal',base);
 if(!isPlain(value.counts)||!isPlain(value.bySource))return verdict(CLASS.AMBIGUOUS,'counts_or_bySource_not_object',base);
 const atMs=isoMs(value.at);
 if(atMs===null)return verdict(CLASS.AMBIGUOUS,'at_not_time',base);
 // The key must say the same thing as the body: a mismatch is evidence of something other than the tick writer.
 if(facts.id!==value.id)return verdict(CLASS.AMBIGUOUS,'key_id_mismatch',{...base,atMs});
 if(facts.layout==='items'&&facts.keyAtMs!==atMs)return verdict(CLASS.AMBIGUOUS,'key_time_mismatch',{...base,atMs});
 // A tick of the pub_mode=2 route is marked `pub: 2` and lives under events/pub/; the marker and the layout must agree.
 if((Number(value.pub)===2)!==(facts.layout==='pub'))return verdict(CLASS.AMBIGUOUS,'pub_marker_layout_mismatch',{...base,atMs});
 return verdict(CLASS.PER_TICK,'tick_event_shape',{...base,atMs});
}
