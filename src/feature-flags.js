// Registered Worker feature flags and their owner-only readout (AIR-233, ADR 0039).
// The registry is the allowlist: the readout reads exactly these env bindings by name and never enumerates env.
// A raw value leaves the Worker only when it is made of the flag's own known tokens; anything else (a typo, a pasted
// secret, a JSON value) is reported by shape only. The effective mode is computed by the consumer's own function, so
// the readout cannot disagree with what the code does.
const FEATURE_FLAG_REGISTRY_VERSION=1;
const FEATURE_FLAG_RAW_MAX=200;
const FEATURE_FLAGS=[
 {name:'LIFECYCLE_LOCALIZATION',modes:['off','shadow','on'],default:'off',tokens:['on:metadata','shadow:metadata'],retiredTokens:['on:epg','on:programme','on:watchlist','shadow:epg','shadow:programme','shadow:watchlist'],list:true,effective:env=>metadataLocalizationMode(env),scope:'metadata'},
 // Retired (AIR-232 / ADR 0156): production seal is always bounded; leftover bindings are ignored.
 {name:'DISCOVERY_LEDGER_MODE',modes:[],default:null,tokens:['full','bounded','frozen'],retired:true,effective:()=>null,note:'inert; the EPG diagnostic canary still chooses full/frozen/bounded on its isolated env'},
 // Retired (AIR-325): Discovery always runs as the Cloudflare Workflow; the binding is ignored.
 {name:'DISCOVERY_EXECUTOR',modes:[],default:null,tokens:['external','workflow'],retired:true,effective:()=>null},
 // Retired: a migrated ratings run's per-film removal lookup does not read this binding (ADR 0077).
 {name:'REMOVAL_RATING_LOOKUP',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 // Retired: Diary page 1 on a migrated ratings run does not read this binding (ADR 0075).
 {name:'LETTERBOXD_DIARY_HISTORY',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 // Retired (AIR-308, ADR 0155): the hourly cron does not call the projector. The binding is ignored.
 {name:'D1_ENRICHMENT_WRITE',modes:[],default:null,tokens:['off','dry','on'],retired:true,effective:()=>null,note:'AIR-308: retired. A set value, including on, does not start the R2 to D1 Film/Person projector. Removing the Cloudflare binding needs a separate owner approval'},
 // Retired (AIR-512): the production projector is gone. Historical offline projector tests still exercise the helpers.
 {name:'D1_ENRICHMENT_WINDOW',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null,note:'AIR-512: retired. A set value does not request projector_window. The projector window it requested no longer exists in code. Removing the Cloudflare binding needs a separate owner approval'},
 {name:'D1_ENRICHMENT_BULK',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null,note:'AIR-512: retired. A set value selects no production write path. Removing the Cloudflare binding needs a separate owner approval'},
 {name:'MONITOR',modes:['off','on'],default:'off',tokens:['off','on'],effective:env=>env?.MONITOR==='on'?'on':'off',note:'AIR-349/AIR-366: the Cloudflare-native monitor, a permanent emergency gate. off stops the tick, alerts and the dead-man heartbeat; on keeps the control state in D1 and sends alerts through the transport MONITOR_TRANSPORT selects, once that channel is configured. Any other value, including the retired dry, is off'},
 // AIR-565 (ADR 0198, supersedes the flag of ADR 0191): retired. The Channel policy applies to every EPG scan unconditionally (filtered, or degraded when the snapshot is unusable); a set value, `off` included, selects nothing and cannot restore an unfiltered scan. Removing the Cloudflare binding is a separate owner operation, read back as absent
 {name:'EPG_CHANNEL_POLICY',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null,note:'AIR-565: retired and inert. The Channel policy is always applied; a binding changes nothing. After the owner removes the binding, readback must show state=absent and retired=true'},
 {name:'MONITOR_TRANSPORT',modes:['webhook','telegram'],default:'webhook',tokens:['webhook','telegram'],effective:env=>{const value=env?.MONITOR_TRANSPORT;return value===undefined||value===null||value===''||value==='webhook'?'webhook':value==='telegram'?'telegram':'invalid';},note:'AIR-365: which channel the monitor delivers to. Absent or webhook is the generic JSON webhook; telegram is the Telegram Bot API; any other value is invalid and delivery fails closed. The Telegram bot token (a Worker secret) and chat id (a Worker variable) are not flags and are never registered or read out here'},
 // Retired (AIR-799, ADR 0240 decision 10): after C2 the Events authority marker is the only switch. The binding is ignored; leftover hour-interval grammar admits nothing.
 {name:'EVENTS_PUBLICATION',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null,note:'AIR-799: retired after the C2 switch. A set value, including on and the Discovery hour-interval grammar, admits nothing and selects no events/pub routing. Removing the Cloudflare binding needs a separate owner approval; keep_vars leaves a leftover in place'},
 // Retired (AIR-861, ADR 0248 decision 12): typed source references are always written and attached. A leftover binding is inert.
 {name:'AVAILABILITY_SOURCE_REFS',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null,note:'AIR-861: retired and inert. Publication and Discovery always write the typed source references; a binding changes nothing. Removing the Cloudflare binding needs a separate owner approval'},
 {name:'NOTIFICATIONS',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null,note:'AIR-1142: retired and inert. The Notification Center is always on; a binding changes nothing. Removing the Cloudflare binding needs a separate owner approval'},
 {name:'FILM_SOURCE_REFRESH',modes:['off','observe','on'],default:'off',tokens:['off','observe','on'],effective:env=>['observe','on'].includes(env?.FILM_SOURCE_REFRESH)?env.FILM_SOURCE_REFRESH:'off',note:'AIR-1322, ADR 0338: Films refreshed from the TMDB changes feed with a 90-day safety pass. observe reads the feed and compares a bounded sample, writing only its cursor and counts; on marks and reopens, and behaves as observe unless the provenance mode is enforce. Absent or any other value is off. Each step is a separate owner approval'},
 {name:'PERSON_NAME_LINK_ENGLISH',modes:['off','preview','on'],default:'off',tokens:['off','preview','on'],effective:env=>['preview','on'].includes(env?.PERSON_NAME_LINK_ENGLISH)?env.PERSON_NAME_LINK_ENGLISH:'off',note:'AIR-1311, ADR 0276 amendment: the `en-US` name of TMDB credits for an `original_name` without Latin letters. `preview` runs the backlog counting only and writes no Person; `on` writes, in the backlog and in the credits step. Absent or any other value is off. Each step is a separate owner approval'},
 {name:'PERSON_AUTO_MERGE',modes:['off','on'],default:'off',tokens:['off','on'],effective:env=>env?.PERSON_AUTO_MERGE==='on'?'on':'off',note:'AIR-1310, ADR 0296: the hourly merge of People with one full name and one shared Film. Absent or any other value is off: nothing is read and nothing is merged. Turning it on is a separate owner approval, after the owner has seen the count and examples in «Возможные дубли»'},
 {name:'LETTERBOXD_ARCHIVE_IMPORT',modes:['off','on'],default:'off',tokens:['off','on'],effective:env=>env?.LETTERBOXD_ARCHIVE_IMPORT==='on'?'on':'off',note:'AIR-1078, ADR 0292: keeps the one-press Letterboxd archive import closed until the owner approves the first production import (AIR-1080). Absent or any other value is off: POST stores and starts nothing and the two-minute tick reads nothing. Turning it on is a separate owner approval, which also decides the removal of the flag'},
 {name:'PUBLISHED_EPG_PRUNE',modes:['off','on'],default:'off',tokens:['off','on'],effective:env=>env?.PUBLISHED_EPG_PRUNE==='on'?'on':'off',note:'AIR-1202, ADR 0314: deletes the show, member and document rows of published EPG generations outside the kept set, one bounded step after each publication. Absent or any other value is off: nothing is read or deleted. Turning it on starts irreversible production deletion and needs a separate owner approval'},
 {name:'PREDICTION_EXECUTOR',modes:['off','shadow','on'],default:'off',tokens:['off','shadow','on'],effective:env=>env?.PREDICTION_EXECUTOR==='on'||env?.PREDICTION_EXECUTOR==='shadow'?env.PREDICTION_EXECUTOR:'off',note:'AIR-1232, ADR 0318: the Worker prediction executor on Workers AI. Absent or any other value is off. shadow computes and records only its spend; on commits predictions. Both spend money and need a separate owner approval'},
 {name:'PREDICTION_EXECUTOR_SCOPE',modes:['all','watchlist'],default:'all',tokens:['all','watchlist'],effective:env=>[undefined,null,'','all'].includes(env?.PREDICTION_EXECUTOR_SCOPE)?'all':'watchlist',note:'AIR-1282: temporary first-pass bound of the Worker prediction executor. watchlist takes current Watchlist members only; absent or all is the whole queue; any other value bounds to watchlist. Setting or removing it needs a separate owner approval'},
 {name:'PREDICTION_COLLECTION_BACKFILL',modes:['off','on'],default:'off',tokens:['off','on'],effective:env=>env?.PREDICTION_COLLECTION_BACKFILL==='on'?'on':'off',note:'AIR-1231, ADR 0318: allows the bounded fill of film_tmdb_collection for existing Films. Absent or any other value is off. Turning it on is a separate owner approval'},
 // ADR 0183 (AIR-552), temporary: the read source of the view index. d1 derives the key set and the fields from D1 and never reads the raw R2 object; the raw writers are not behind it.
 {name:'VIEW_INDEX_SOURCE',modes:[],default:null,tokens:['r2','d1'],retired:true,effective:()=>null,note:'AIR-558: retired (ADR 0183 selector). The view index is always derived from D1 and the raw enrichment/view-index.json is neither read nor written; a set value changes nothing and r2 is no rollback. Removing the Cloudflare binding needs a separate owner approval, read back as absent'},
 // Retired: the code ignores the binding whatever it holds. Reported so a stale binding is visible.
 {name:'RATINGS_PIPELINE',modes:[],default:null,tokens:['inline','separate'],retired:true,effective:()=>null},
 {name:'SCORED_RESOLUTION',modes:[],default:null,tokens:['off','shadow','on'],retired:true,effective:()=>null},
 {name:'RATINGS_REFRESH',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'FINDS_TITLE_EXCLUSION',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'FINDS_WATCHED_MARK',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'PREDICTION_PROFILE_COMPATIBILITY',modes:[],default:null,tokens:['strict','selective'],retired:true,effective:()=>null},
 {name:'PREDICTION_VERSION_OBJECTS',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'FINGERPRINT_VERSION_OBJECTS',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'PREDICTION_FINGERPRINT_COMPATIBILITY',modes:[],default:null,tokens:['strict','selective'],retired:true,effective:()=>null},
 {name:'CATALOG_POSTER_HYDRATION',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'PREDICTION_MATERIALIZATION',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'LETTERBOXD_BASELINE_IMPORT',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
 {name:'LETTERBOXD_FACTS',modes:[],default:null,tokens:['off','on'],retired:true,effective:()=>null},
];
const featureFlagNames=()=>FEATURE_FLAGS.map(flag=>flag.name);
const EVENTS_PUBLICATION_HOUR=/^\d{8}T\d{2}$/;
function eventsPublicationGrammar(value){
 if(value==='on'||value==='off')return true;
 const head=/^(on|off):(.*)$/.exec(value);
 if(!head||!head[2])return false;
 const intervals=[];
 for(const part of head[2].split(',')){
  const match=/^(\d{8}T\d{2})-(\d{8}T\d{2})?$/.exec(part);
  if(!match||!EVENTS_PUBLICATION_HOUR.test(match[1])||(match[2]&&!EVENTS_PUBLICATION_HOUR.test(match[2])))return false;
  const from=match[1],until=match[2]||null;
  if(until&&until<=from)return false;
  const previous=intervals[intervals.length-1];
  if(previous&&(previous.until==null||from<previous.until))return false;
  intervals.push({from,until});
 }
 return true;
}
function featureFlagRaw(flag,value){
 if(typeof value!=='string')return {raw:null,redacted:true,shape:{type:Array.isArray(value)?'array':value===null?'null':typeof value}};
 const known=[...flag.tokens,...(flag.retiredTokens||[])];
 const parts=flag.list?value.split(','):[value];
 const literal=value.length<=FEATURE_FLAG_RAW_MAX&&parts.every(part=>known.includes(part.trim())||(flag.list&&part.trim()===''));
 if(literal)return {raw:value,redacted:false,shape:null};
 // Leftover hour-interval grammar stays visible so the owner can dispose of the binding; it selects nothing.
 if(flag.name==='EVENTS_PUBLICATION'&&value.length<=FEATURE_FLAG_RAW_MAX&&eventsPublicationGrammar(value))return {raw:value,redacted:false,shape:null};
 return {raw:null,redacted:true,shape:{type:'string',length:value.length}};
}
function featureFlagIssue(flag,value){
 if(value===undefined)return null;
 if(typeof value!=='string')return 'not_string';
 if(flag.list){
  const parts=value.split(',').map(part=>part.trim()).filter(Boolean);
  if(parts.some(part=>!flag.tokens.includes(part)&&!(flag.retiredTokens||[]).includes(part)))return 'unrecognized_tokens';
  if(parts.some(part=>(flag.retiredTokens||[]).includes(part)))return 'retired_tokens';
  return null;
 }
 if(flag.tokens.includes(value))return null;
 return flag.tokens.includes(value.trim().toLowerCase())?'case_or_whitespace':'unrecognized';
}
// One read of the allowlisted bindings. No storage, no fetch, no write. env is read by name only.
function featureFlagReport(env,now=new Date()){
 const flags=FEATURE_FLAGS.map(flag=>{
  const value=env?.[flag.name];
  const state=value===undefined?'absent':'set';
  const raw=value===undefined?{raw:null,redacted:false,shape:null}:featureFlagRaw(flag,value);
  const issue=featureFlagIssue(flag,value);
  const entry={name:flag.name,state,raw:raw.raw,redacted:raw.redacted,...(raw.shape?{shape:raw.shape}:{}),valid:flag.retired?value===undefined:issue===null,issue:flag.retired?(value===undefined?null:'retired'):issue,effective:flag.effective(env||{}),default:flag.default,modes:flag.modes,retired:!!flag.retired};
  if(flag.scope)entry.scope=flag.scope;
  if(flag.note)entry.note=flag.note;
  return {flag,entry};
 });
 const byName=new Map(flags.map(item=>[item.flag.name,item.entry]));
 for(const {flag,entry} of flags){
  if(!flag.requires)continue;
  const unmet=Object.entries(flag.requires).filter(([name,mode])=>byName.get(name)?.effective!==mode).map(([name])=>name);
  entry.requires=flag.requires;
  entry.effectiveWithRequirements=entry.effective===flag.default||!unmet.length?entry.effective:flag.default;
  entry.unmetRequirements=unmet;
 }
 const entries=flags.map(item=>item.entry);
 return {registryVersion:FEATURE_FLAG_REGISTRY_VERSION,source:'worker_env_bindings',readAt:now.toISOString(),flags:entries,summary:{registered:entries.length,set:entries.filter(item=>item.state==='set').length,absent:entries.filter(item=>item.state==='absent').length,invalid:entries.filter(item=>!item.valid).length,redacted:entries.filter(item=>item.redacted).length},storage:'not_accessed',sideEffects:'none'};
}
