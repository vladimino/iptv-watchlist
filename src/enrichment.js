
// Versioned derived vocabulary: source fingerprints/predictions and their hashes stay immutable.
const MOOD_MAPPING_VERSION=2;
const MOOD_LABELS={tense:'Напряжённый',dark:'Мрачный',light:'Лёгкий',adventurous:'Приключенческий',dynamic:'Динамичный',epic:'Масштабный',violent:'Жёсткий',funny:'Комедийный',black_humor:'Чёрный юмор',satirical:'Сатирический',absurd:'Абсурдный',romantic:'Романтический',warm:'Тёплый',touching:'Трогательный',inspiring:'Вдохновляющий',melancholic:'Меланхоличный',tragic:'Трагический',contemplative:'Созерцательный',surreal:'Сюрреалистический',eerie:'Мистический / пугающий',paranoid:'Параноидальный',noir:'Нуарный',military:'Военная тема',historical:'Историческая тема',family:'Семья и отношения',friendship:'Дружба и команда',political:'Политика и общество',revenge:'Месть и возмездие'};
const MOOD_GROUPS={tone:['tense','dark','light','adventurous','dynamic','epic','funny','black_humor','satirical','romantic','warm','touching','inspiring','melancholic','tragic','contemplative','paranoid','eerie'],theme:['military','historical','political','family','friendship','revenge'],style:['noir','surreal','absurd'],property:['violent']};
function normalizeRawMood(value){return typeof value==='string'?value.normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').replace(/\s+/g,' ').trim():'';}
const MOOD_RULES=[
 ['tense',/напряж|тревож|нервн|стресс|tense|suspense/],['dark',/мрач|темн|безысход|холодн|безнадеж|dark|bleak/],['light',/легк|светл|несерьез|lighthearted/],['adventurous',/приключ|авантюр|adventur/],['dynamic',/динамич|драйв|энергич|бодр|dynamic/],['epic',/масштаб|эпичес|эпос|эпопе|зрелищ|epic/],['violent',/жестк|жесток|кровав|брутал|агрессив|насили|violent/],['funny',/комеди|юмор|забав|смешн|comedy|funny/],['black_humor',/черн[^ ]* (?:криминальн[^ ]* )?(?:комеди|юмор)|black comedy|dark humor/],['satirical',/сатир|ирони|цинич|satir/],['absurd',/абсурд|гротеск|фарс|дураш|безумн|absurd/],['romantic',/романти|любов|страст|страсть|эротич|romantic/],['warm',/тепл|уют|рождеств|празднич|добродуш|warm/],['touching',/трогат|лирич|эмоциональн|touching/],['inspiring',/вдохнов|воодушев|исцелен|искуплен|inspir/],['melancholic',/меланхол|ностальг|скорб|melanchol/],['tragic',/трагич|трагед|неизбежн[^ ]* (?:гибель|смерть)|tragic/],['contemplative',/созерц|медитатив|философ|contemplative/],['surreal',/сюрреал|сновид|галлюцин|surreal/],['eerie',/мистич|паранорм|оккульт|готич|проклят|демон|ведьм|потусторон|экзорц|eerie/],['paranoid',/парано(?!рм)|недовер|ненадежн[^ ]* реальн|paranoid/],['noir',/нуар|noir/],['military',/военн|(?<!д)войн|(?<!кон)фронт|армад|солдат|морпех|воинск|танков|партизан|military|(?:^| )war(?: |$)/],['historical',/историч|средневек|(?<!ром)антич|костюмн|ретро|библейск|historical/],['family',/(?:^| )семь(?:я|и|е|ю)|(?:^| )семей(?: |$)|семейн|родител|материн|отец и|отца|отцов|сын(?: |$)|дочь|дочер|брач|брак(?!он)|сестрин|братск|family/],['friendship',/дружб|друз|братств|наставник|наставнич|buddy|friendship/],['political',/политич|политик|социальн|тоталитар|антиутоп|общество|коррупц|революц|politic/],['revenge',/месть|возмезд|revenge/]
];
const MOOD_MECHANIC_PHRASES=['осада','погоня','побег','спасение','выживание','расследование','загадка','тайна','ограбление','ограбления','афера','охота','защита','экспедиция','квест','похищение','эскорт','операция','миссия','план','противостояние','головоломка','головоломки','гонка со временем','ticking clock','survival','heist','cat and mouse','кошки мышки'];
function moodMechanicOnly(normalized){if(!normalized)return false;const tokens=normalized.split(' ');return MOOD_MECHANIC_PHRASES.some(phrase=>{const parts=phrase.split(' ');for(let i=0;i+parts.length<=tokens.length;i++)if(parts.every((part,offset)=>tokens[i+offset]===part))return true;return false;});}
function mapRawMood(raw){const normalized=normalizeRawMood(raw);if(Object.hasOwn(MOOD_LABELS,raw))return {raw,normalized,ids:[raw],status:'mapped'};const ids=MOOD_RULES.filter(([,pattern])=>pattern.test(normalized)).map(([id])=>id);return {raw,normalized,ids,status:ids.length?'mapped':moodMechanicOnly(normalized)?'mechanic_only':'unmapped'};}
function moodPresentationGroups(mapping){return (mapping||[]).filter(item=>item.status==='mapped'&&item.ids.length).map(item=>item.ids);}
function canonicalMoodFacet(fingerprint,prediction){const rawLabels=[...new Set([...(fingerprint?.moodLabels||[]),...(prediction?.moodLabels||[])])],mapping=rawLabels.map(mapRawMood);return {mappingVersion:MOOD_MAPPING_VERSION,rawLabels,moodIds:[...new Set(mapping.flatMap(m=>m.ids))].sort(),mapping,unmapped: mapping.filter(m=>m.status==='unmapped').map(m=>m.raw)};}
function moodDiagnosticsFold(){const raw=new Map(),canonicalCounts={};let films=0;return {add(item){const facet=canonicalMoodFacet(item?.fingerprint,item?.prediction);if(!facet.rawLabels.length)return;films++;for(const id of facet.moodIds)canonicalCounts[id]=(canonicalCounts[id]||0)+1;for(const m of facet.mapping){const entry=raw.get(m.raw)||{...m,filmCount:0};entry.filmCount++;raw.set(m.raw,entry);}},result(){const mappings=[...raw.values()].sort((a,b)=>b.filmCount-a.filmCount||a.raw.localeCompare(b.raw,'ru'));return {mappingVersion:MOOD_MAPPING_VERSION,vocabulary:MOOD_LABELS,groups:MOOD_GROUPS,films,rawVariants:mappings.length,canonicalOptions:Object.keys(canonicalCounts).length,canonicalCounts,mappings,unmapped:mappings.filter(m=>m.status==='unmapped'),mechanicOnly:mappings.filter(m=>m.status==='mechanic_only')};}};}
// AIR-919: the same fold over a canonical bounded traversal (never a whole-index map): `readPage(after)` answers `{items,next}` of minimal mood facts, `next` null at the end.
async function canonicalMoodDiagnostics(readPage){const fold=moodDiagnosticsFold();let after=null,unverifiedFilms=0;for(;;){const page=await readPage(after);for(const item of page.items){if(item.unverified)unverifiedFilms++;fold.add(item);}if(page.next==null)break;after=page.next;}return {...fold.result(),unverifiedFilms};}
function moodDiagnostics(index){const fold=moodDiagnosticsFold();for(const item of Object.values(index||{}))fold.add(item);return fold.result();}

// Independent R2 namespace: no enrichment write touches programme, watchlist or sync.
const FINGERPRINT_SCHEMA_VERSION=1;
const FINGERPRINT_PROMPT_VERSION=1;
const PREDICTION_PROMPT_VERSION=1;
// ADR-0035 section 3: the append-only transition registry, one contiguous chain per axis from version 1. A version constant
// above changes only together with its declaration here; the registry is empty until the first declared transition.
const FINGERPRINT_TRANSITIONS=[];
// The fingerprint vocabulary of schema version 1, frozen: the base the evaluator derives every later schema from by applying
// the registry. MECHANICS, EXECUTION, GENERAL_EXECUTION and PROFILE_GENRE_DOMAINS below stay the live contract of the
// current schema; a test checks that the registry applied to this base reproduces them.
const FINGERPRINT_SCHEMA_BASE={"mechanics":["heist","scam","investigation","mystery","chase_escape","rescue","escort_protection","survival","siege","ticking_clock","expedition_discovery","puzzle","plan_counterplan","multi_party_conflict"],"execution":{"plot_engine":["weak","medium","strong","unknown"],"pace":["slow","medium","fast","variable","unknown"],"stakes":["low","medium","high","unknown"],"decision_logic":["weak","mixed","strong","unknown"],"protagonist_competence":["low","mixed","high","unknown"],"opposition_competence":["low","mixed","high","not_applicable","unknown"],"problem_solving":["weak","medium","strong","unknown"],"plan_counterplan_strength":["none","weak","medium","strong","unknown"],"multi_party_goals":["none","weak","medium","strong","unknown"],"chemistry":["weak","medium","strong","unknown"],"payoff":["weak","mixed","strong","unknown"],"ending_quality":["weak","mixed","strong","unknown"],"technical_plausibility":["weak","mixed","strong","not_applicable","unknown"],"action_readability":["weak","mixed","strong","unknown"],"hero_vulnerability":["low","mixed","high","unknown"],"comedy_stupidity_for_gags":["low","mixed","high","unknown"],"comedy_gross_out":["low","mixed","high","unknown"],"horror_rule_consistency":["weak","mixed","strong","unknown"],"horror_threat_causality":["weak","mixed","strong","unknown"],"scifi_plot_driven_concept":["weak","medium","strong","unknown"],"adventure_discovery_strength":["weak","medium","strong","unknown"]},"general":["plot_engine","pace","stakes","decision_logic","protagonist_competence","opposition_competence","problem_solving","plan_counterplan_strength","multi_party_goals","chemistry","payoff","ending_quality","technical_plausibility"],"domains":{"comedy_stupidity_for_gags":["comedy"],"comedy_gross_out":["comedy"],"horror_rule_consistency":["horror"],"horror_threat_causality":["horror"],"scifi_plot_driven_concept":["science_fiction"],"adventure_discovery_strength":["adventure"],"action_readability":["action"],"hero_vulnerability":["action"]}};
// The fingerprint transition rule (ADR-0035) always decides fingerprint freshness: the former
// PREDICTION_FINGERPRINT_COMPATIBILITY switch is retired (ADR 0047) and a stale binding is inert. The strict outcome (exact
// schema and prompt equality) is still evaluated and counted beside the decision; D1 and the benchmark stay strict by contract.
const PREDICTION_FINGERPRINT_MODE='selective';
const ENRICHMENT_KEY='enrichment/';
const filmKey=id=>ENRICHMENT_KEY+'films/'+encodeURIComponent(String(id))+'/';
const profileKey=ENRICHMENT_KEY+'profile/current.json';
const runKey=id=>ENRICHMENT_KEY+'runs/'+id+'.json';
const diagnosticSnapshotKey=ENRICHMENT_KEY+'diagnostics/baseline.json';
const ratingObservationsKey=ENRICHMENT_KEY+'diagnostics/rating-observations.json';
const predictionQueueKey=ENRICHMENT_KEY+'prediction-queue.json';
const isObject=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const isText=(x,max=500)=>typeof x==='string'&&x.trim().length>0&&x.length<=max;
const isTextList=(x,max=30)=>Array.isArray(x)&&x.length<=max&&x.every(v=>isText(v));
const oneOf=(x,values)=>values.includes(x);
function canonical(value){if(Array.isArray(value))return value.map(canonical);if(isObject(value))return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));return value;}
async function contentHash(value){const bytes=new TextEncoder().encode(JSON.stringify(canonical(value)));return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');}
function validateProfile(p){
 if(!isObject(p))return 'profile must be an object';
 for(const key of ['ratingScale','positiveSignals','negativeSignals','characterLogic','pace','payoffEnding','genrePreferences','comedyPreferences','horrorPreferences','scifiAdventurePreferences','actionPreferences','anchorFilms','hardSkips','calibration'])if(!(key in p))return 'Missing '+key;
 if(!isText(p.ratingScale,1000)||!isText(p.characterLogic,2000)||!isText(p.pace,2000)||!isText(p.payoffEnding,2000)||!isText(p.calibration,3000))return 'Invalid rating scale or guidance';
 for(const key of ['positiveSignals','negativeSignals','hardSkips'])if(!isTextList(p[key],50))return 'Invalid '+key;
 for(const key of ['genrePreferences','comedyPreferences','horrorPreferences','scifiAdventurePreferences','actionPreferences'])if(!isText(p[key],3000))return 'Invalid '+key;
 if(!Array.isArray(p.anchorFilms)||p.anchorFilms.length>100||p.anchorFilms.some(a=>!isObject(a)||!isText(a.title,200)||!Number.isFinite(a.rating)||a.rating<.5||a.rating>5||a.rating*2%1!==0||!isText(a.reason,1000)))return 'Invalid anchorFilms';
 // ADR 0318: the owner's extra instruction for the prediction call (franchise and reading rules); optional.
 if('predictionInstruction' in p&&!isText(p.predictionInstruction,4000))return 'Invalid predictionInstruction';
 if(JSON.stringify(p).length>60000)return 'Profile too large';return null;
}
// Taste-profile publication (ADR-0013, ADR-0031). Everything is validated before the first write; a rejection changes nothing.
// The version record is written create-only, then current.json moves by compare-and-swap on the ETag read at the start,
// so two concurrent publications cannot both become current and a version number is never rewritten.
const PROFILE_PUBLISH_STATUS={impact_missing:400,impact_schema_unknown:400,from_mismatch:409,scope_unknown:400,identity_requires_same_hash:400,changed_fields_mismatch:400,global_field_requires_global:400,selective_requires_selectors:400,selector_kind_unknown:400,selector_invalid:400,field_not_covered:400,genre_floor_missing:400,selective_requires_owner_approval:400,approval_mismatch:400};
// One Events object per committed current version. The id and timestamp come from that committed record, so a replay
// writes the same key and does not mint another. The object keeps field names and the scope only: not the profile,
// its hash, the approval or the declaration.
function tasteProfileEventFromCurrent(current){
 const at=current?.updatedAt,version=current?.version;
 if(typeof at!=='string'||!Number.isFinite(Date.parse(at))||!Number.isInteger(version)||version<1)return null;
 const impact=current.changeImpact,scope=impact?.scope==='selective'||impact?.scope==='global'||impact?.scope==='identity'?impact.scope:null;
 const changedFields=impact&&Array.isArray(impact.changedFields)?impact.changedFields.filter(field=>typeof field==='string'):[];
 const lineage=Array.isArray(current.lineage)?current.lineage:[],index=lineage.findIndex(link=>link?.version===version);
 const fromVersion=index>0&&Number.isInteger(lineage[index-1]?.version)?lineage[index-1].version:null;
 return {id:'taste-profile-'+version,type:'taste_profile',at,fromVersion,toVersion:version,changedFields,scope};
}
function sameCommittedPublication(current,body,profileHash){
 return !!current&&current.version===body.version&&current.profileHash===profileHash&&JSON.stringify(canonical(current.changeImpact??null))===JSON.stringify(canonical(body.changeImpact??null));
}
// Only a version body written by this publisher carries the marker. Historical current values do not, and a caller
// cannot add it: the replay reads the stored version, never the request. D1 rebuilds current from that version body.
function tasteProfileEventExpected(current){return current?.tasteProfileEventExpected===true;}
// Records the event for a current record that is already committed. A missing object is created. An object already
// stored for this version is left as it was. A write failure does not move current and does not throw.
// AIR-720: the route of ONE Events delivery from the single marker: 'legacy', 'd1' or 'unavailable' (never a legacy default). Where the Events modules are not scoped (the legacy-only fixture context) the answer is 'legacy'.
async function eventsRouteOf(env){
 if(typeof EventAuthority==='undefined')return 'legacy';
 try{return EventAuthority.eventRoute(await EventAuthority.readEventAuthority(env))==='d1'?'d1':'legacy';}catch{return 'unavailable';}
}
// The live current record exactly as the pointer serves it (the D1 row joined to its body, else the R2 `current.json`).
async function readLiveProfile(env){
 const head=typeof PredictionD1==='undefined'?null:await PredictionD1.openProfile(env);
 if(head)return head.value;
 const stored=await env.BUCKET.get(profileKey);
 return stored?await stored.json():null;
}
// AIR-720 S-taste: the legacy taste-profile journal effects (the pub=2 publication commit and its index repair) run inside the same in-flight bracket as every other legacy Event writer, so a closed write admission refuses them before the R2 effect and the drain proof counts them. Without the shared seam (a bundle that has none) the effect runs unbracketed, as before.
const tasteJournalEffect=(env,effect)=>typeof legacyJournalEffect==='function'?legacyJournalEffect(env,'taste',effect):effect();
// AIR-1108: a version bump that changed no content is not news (`identity` requires the same profile hash).
function tasteProfileUnchanged(current){const impact=current?.changeImpact;return impact?.scope==='identity'&&!(Array.isArray(impact.changedFields)&&impact.changedFields.length);}
async function ensureTasteProfileEvent(env,current){
 if(tasteProfileUnchanged(current))return {recorded:false,notOwed:true};
 const event=tasteProfileEventFromCurrent(current);
 if(!event)return {recorded:false};
 const route=await eventsRouteOf(env);
 if(route==='unavailable')return {recorded:false};
 if(route==='d1'&&typeof TasteProfileEventD1!=='undefined'){
  const out=await TasteProfileEventD1.publishTasteProfileEvent(env,current,{readLive:readLiveProfile});
  return {recorded:out.recorded===true};
 }
 if(Number(current?.publicationMode)===2)event.pub=2;
 try{
  if(Number(event.pub)===2){if(typeof commitPublishedPayload!=='function')return {recorded:false};await tasteJournalEffect(env,()=>commitPublishedPayload(env,event));return {recorded:true};}
  const existing=await loadJSON(env,removalEventKey(event));
  if(existing){
   if(existing.type!=='taste_profile'||existing.id!==event.id||existing.toVersion!==event.toVersion)return {recorded:false};
   if(Number(event.pub)===2&&typeof indexPublishedEvent==='function')await tasteJournalEffect(env,()=>indexPublishedEvent(env,event));
   return {recorded:true};
  }
  await writeEvent(env,event);
  const stored=await loadJSON(env,removalEventKey(event));
  return stored?.type==='taste_profile'&&stored.id===event.id?{recorded:true}:{recorded:false};
 }catch{return {recorded:false};}
}
function publishedProfileResponse(value,eventState){
 if(eventState?.recorded||eventState?.notOwed)return json(value);
 return json({...value,publicationEvent:{recorded:false}});
}
async function publishProfile(env,body){
 if(body.dryRun!==undefined&&typeof body.dryRun!=='boolean')return json({error:'Invalid dryRun'},400);
 if(body.schemaVersion!==1||!Number.isInteger(body.version)||body.version<1)return json({error:'Invalid version or schemaVersion'},400);
 const issue=validateProfile(body.profile);if(issue)return json({error:issue},400);
 const head=typeof PredictionD1==='undefined'?null:await PredictionD1.openProfile(env),stored=head?null:await env.BUCKET.get(profileKey),current=head?head.value:(stored?await stored.json():null),currentEtag=head?head.object?.etag||null:stored?.etag||null;
 const profileHash=await contentHash(body.profile);
 if(current&&body.version<=current.version){
  if(body.dryRun!==true&&tasteProfileEventExpected(current)&&sameCommittedPublication(current,body,profileHash))await ensureTasteProfileEvent(env,current);
  return json({error:'Version must increase',code:'version_not_increasing'},409);
 }
 const next={version:body.version,profileHash},impact=body.changeImpact??null;
 let changedFields=profileChangedFields(null,body.profile),declarationSha256=null;
 if(current){
  const text=profileDeclarationText(impact,next);declarationSha256=text?await profileDeclarationHash(text):null;
  const checked=validateProfileImpact({previous:current,next:{...next,profile:body.profile},impact,declarationSha256,vocabulary:{mechanics:MECHANICS,execution:EXECUTION}});
  changedFields=checked.changedFields;
  if(!checked.ok)return json({error:'Invalid changeImpact',code:checked.code,changedFields,profileHash,declarationSha256},PROFILE_PUBLISH_STATUS[checked.code]||400);
 }else if(impact!=null)return json({error:'The first version has no predecessor',code:'from_mismatch',changedFields,profileHash},409);
 if(body.dryRun)return json({dryRun:true,valid:true,version:body.version,profileHash,changedFields,declarationSha256,from:current?{version:current.version,profileHash:current.profileHash}:null});
 const record={version:body.version,schemaVersion:1,updatedAt:new Date().toISOString(),profileHash,profile:body.profile,changeImpact:current?impact:null,tasteProfileEventExpected:true,...(typeof publicationAdmits==='function'&&publicationAdmits(env)?{publicationMode:2}:{})};
 const versionKey=ENRICHMENT_KEY+'profile/versions/'+body.version+'.json';
 let saved=record;
 // AIR-1192: a switched store keeps the version in D1 only; its create-only rule is the record table's own.
 if(!head?.store&&await env.BUCKET.put(versionKey,JSON.stringify(record),{httpMetadata:{contentType:'application/json'},onlyIf:{etagDoesNotMatch:'*'}})===null){
  // A retry of the same publication finds its own record; any other record under this number is a conflict.
  const existing=await loadJSON(env,versionKey);
  if(!existing||existing.profileHash!==profileHash||JSON.stringify(canonical(existing.changeImpact??null))!==JSON.stringify(canonical(record.changeImpact)))return json({error:'Version record already exists',code:'version_exists'},409);
  saved=existing;
 }
 const value={...saved,lineage:profileLineage(current,saved)};
 let routed={handled:false};
 try{if(head)routed=await PredictionD1.saveMutable(env,profileKey,value,{predecessor:current?{version:current.version,profileHash:current.profileHash}:null});}
 catch(error){if(error?.code==='prediction_domain_cas')return json({error:'Current profile changed during publication; read it and publish again',code:'profile_changed'},409);if(error?.code==='prediction_profile_version_exists')return json({error:'Version record already exists',code:'version_exists'},409);throw error;}
 const moved=routed.handled?{etag:'d1'}:await env.BUCKET.put(profileKey,JSON.stringify(value),{httpMetadata:{contentType:'application/json'},onlyIf:currentEtag?{etagMatches:currentEtag}:{etagDoesNotMatch:'*'}});
 if(moved===null)return json({error:'Current profile changed during publication; read it and publish again',code:'profile_changed'},409);
 if(!tasteProfileEventExpected(value))return json(value);
 return publishedProfileResponse(value,await ensureTasteProfileEvent(env,value));
}
// AIR-1192: the preview of a publication's reach over the current predictions (read only, nothing stored). Only the `film_id` serving route holds them relationally.
async function profilePublicationImpact(env,current,args){
 const serving=await filmServing(env);
 if(!serving)return {state:'unknown',reason:'film_id_route_not_serving'};
 if(serving.refused)return {state:'unknown',reason:'prediction_route_unreadable'};
 const profileHash=await contentHash(args.profile),next={version:args.version,profileHash};
 let impact=args.changeImpact??null,assumesApproval=false;
 // A selective declaration still waiting for the owner's approval is previewed as if approved: the counts are what the owner decides on. Nothing of this is stored.
 const declaration=impact?.scope==='selective'?profileDeclarationText(impact,next):null,declarationSha256=declaration?await profileDeclarationHash(declaration):null;
 if(declarationSha256&&impact.approval?.declarationSha256!==declarationSha256){impact={...impact,approval:{approvedBy:'owner',approvedAt:new Date().toISOString(),reviewRef:'preview',declarationSha256}};assumesApproval=true;}
 const rule=async profile=>predictionFreshnessWith(NO_RECOVERY_OVERLAY,profile,{excluded:true});
 const nextProfile={...next,lineage:profileLineage(current,{...next,changeImpact:current?impact:null})};
 try{return {...await FilmPredictionRuntime.profileImpactCounts(env,{currentRule:await rule(current),nextRule:await rule(nextProfile)}),...(assumesApproval?{assumesApproval:true}:{})};}
 catch(error){return {state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)};}
}
async function profileDeclarationHash(text){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');}
const MECHANICS=['heist','scam','investigation','mystery','chase_escape','rescue','escort_protection','survival','siege','ticking_clock','expedition_discovery','puzzle','plan_counterplan','multi_party_conflict'];
const EXECUTION={plot_engine:['weak','medium','strong','unknown'],pace:['slow','medium','fast','variable','unknown'],stakes:['low','medium','high','unknown'],decision_logic:['weak','mixed','strong','unknown'],protagonist_competence:['low','mixed','high','unknown'],opposition_competence:['low','mixed','high','not_applicable','unknown'],problem_solving:['weak','medium','strong','unknown'],plan_counterplan_strength:['none','weak','medium','strong','unknown'],multi_party_goals:['none','weak','medium','strong','unknown'],chemistry:['weak','medium','strong','unknown'],payoff:['weak','mixed','strong','unknown'],ending_quality:['weak','mixed','strong','unknown'],technical_plausibility:['weak','mixed','strong','not_applicable','unknown'],action_readability:['weak','mixed','strong','unknown'],hero_vulnerability:['low','mixed','high','unknown'],comedy_stupidity_for_gags:['low','mixed','high','unknown'],comedy_gross_out:['low','mixed','high','unknown'],horror_rule_consistency:['weak','mixed','strong','unknown'],horror_threat_causality:['weak','mixed','strong','unknown'],scifi_plot_driven_concept:['weak','medium','strong','unknown'],adventure_discovery_strength:['weak','medium','strong','unknown']};
const GENERAL_EXECUTION=['plot_engine','pace','stakes','decision_logic','protagonist_competence','opposition_competence','problem_solving','plan_counterplan_strength','multi_party_goals','chemistry','payoff','ending_quality','technical_plausibility'];
const GENRE_EXECUTION=Object.keys(EXECUTION).filter(key=>!GENERAL_EXECUTION.includes(key));
// AIR-152: one declarative contract drives the submit validator and GET /api/enrichment/schema,
// so a caller can run the same checks before prediction_batch_submit. Every rule value is a constant
// from this file; a rule never carries caller data.
const CONFIDENCE=['low','medium','high'],SOURCE_BASIS=['metadata','model_knowledge','web_research','mixed'];
const FINGERPRINT_MAX_CHARS=12000;
// Optional evidence beside the schema-1 rules (AIR-46). Omitting the key keeps today's caller-owned sourceBasis and
// sourceRefs. When the key is present it is hashed with the content, checked here, and a disagreeing aggregate is
// rejected rather than rewritten. Schema, prompt and the transition registry stay where they are; nothing here asks a
// caller to start sending the map.
const EVIDENCE_BASIS=['metadata','model_knowledge','web_research'];
const METADATA_REFS=['metadata:synopsis','metadata:genres','metadata:runtime','metadata:credits'];
// Metadata tokens may support a visible mechanic. Every execution dimension is a quality claim: a claim whose items
// are all metadata is rejected. Genre dimensions stay optional, so a concrete genre value with no items is still valid.
const EXECUTION_QUALITY=[...GENERAL_EXECUTION,...GENRE_EXECUTION];
const EVIDENCE_MAX_ITEMS=4,EVIDENCE_MAX_REFS=4,EVIDENCE_SOURCE_REF_CAP=8;
const EVIDENCE_CONTRACT={
 required:false,whenAbsent:'legacy',keys:['plotMechanics','execution'],itemKeys:['basis','refs','confidence'],
 basis:EVIDENCE_BASIS,confidence:CONFIDENCE,metadataRefs:METADATA_REFS,maxItems:EVIDENCE_MAX_ITEMS,maxRefs:EVIDENCE_MAX_REFS,sourceRefCap:EVIDENCE_SOURCE_REF_CAP,
 metadataSupports:['plotMechanics'],executionQuality:EXECUTION_QUALITY,
 claimCoverage:{plotMechanics:'every asserted mechanic has 1–4 items; no extra mechanic keys',generalExecution:'a value other than unknown or not_applicable requires items; unknown, not_applicable and an absent dimension must not have items',genreExecution:'optional; the same item rules when a genre dimension is present'},
 sourceFields:{whenOmitted:'when evidence is present and valid and BOTH sourceBasis and sourceRefs are omitted, the Worker sets them from the aggregate (ADR 0129)',whenSupplied:'a supplied value is never rewritten and must equal the aggregate',invalidEvidence:'an invalid map derives nothing; its own issues are reported'},
 aggregate:{order:['plotMechanics','generalExecution','genreExecution'],basis:'first-seen unique bases in that order; one basis keeps its name and more than one is mixed',refs:'first-seen unique refs in that order, capped at sourceRefCap'},
 metadataPreflight:'prediction_batch_validate accepts optional per-item metadata, the film modelMetadata, only when evidence cites a metadata token. The tool reads no storage. Submit uses the modelMetadata stored for the run. A metadata token whose fact is absent is invalid_ref.'
};
const FINGERPRINT_RULES={
 fingerprintSchemaVersion:{kind:'const',value:FINGERPRINT_SCHEMA_VERSION},
 plotMechanics:{kind:'enum_list',values:MECHANICS},
 execution:{kind:'enum_object',fields:EXECUTION,required:GENERAL_EXECUTION,optional:GENRE_EXECUTION},
 moodLabels:{kind:'text_list',minItems:2,maxItems:4,maxLength:45},
 strengths:{kind:'text_list',minItems:0,maxItems:8,maxLength:500},
 risks:{kind:'text_list',minItems:0,maxItems:8,maxLength:500},
 confidence:{kind:'enum',values:CONFIDENCE},
 sourceBasis:{kind:'enum',values:SOURCE_BASIS},
 sourceRefs:{kind:'ref_list',minItems:0,maxItems:8,maxLength:500,accept:['https://… URL','model_knowledge']},
};
const PREDICTION_RULES={
 predictedRating:{kind:'number',min:.5,max:5,step:.5},
 probability4Plus:{kind:'number',min:0,max:1},
 confidence:{kind:'enum',values:CONFIDENCE},
 matchSignals:{kind:'text_list',minItems:0,maxItems:3,maxLength:220},
 mainRisk:{kind:'text',maxLength:220,nullable:true},
 moodLabels:{kind:'text_list',minItems:2,maxItems:4,maxLength:45},
};
const ISSUE_CODES=['required','invalid_type','invalid_version','invalid_enum','too_few','too_many','empty','too_long','out_of_range','invalid_step','invalid_ref','too_large','unknown_field'];
const MAX_ISSUES=20;
// Returns [{path, code}] with path = <root>[.<field>[.<subfield>]] from the rule tables and code from ISSUE_CODES.
// Field order follows the rule table; a text-list item issue is reported once per field, without the item.
function ruleIssues(root,rules,value,closed){
 const issues=[],add=(path,code)=>{if(issues.length<MAX_ISSUES)issues.push({path,code});};
 if(value===undefined){add(root,'required');return issues;}
 if(!isObject(value)){add(root,'invalid_type');return issues;}
 const textList=(path,x,rule)=>{if(x===undefined){add(path,'required');return;}if(!Array.isArray(x)){add(path,'invalid_type');return;}if(x.length<rule.minItems)add(path,'too_few');else if(x.length>rule.maxItems)add(path,'too_many');if(x.some(v=>typeof v!=='string'))add(path,'invalid_type');else if(x.some(v=>!v.trim().length))add(path,'empty');else if(x.some(v=>v.length>rule.maxLength))add(path,'too_long');};
 for(const [field,rule] of Object.entries(rules)){const path=root+'.'+field,x=value[field];
  if(rule.kind==='const'){if(x===undefined)add(path,'required');else if(x!==rule.value)add(path,'invalid_version');}
  else if(rule.kind==='enum'){if(x===undefined)add(path,'required');else if(typeof x!=='string')add(path,'invalid_type');else if(!rule.values.includes(x))add(path,'invalid_enum');}
  else if(rule.kind==='enum_list'){if(x===undefined)add(path,'required');else if(!Array.isArray(x))add(path,'invalid_type');else if(x.some(v=>typeof v!=='string'))add(path,'invalid_type');else if(x.some(v=>!rule.values.includes(v)))add(path,'invalid_enum');}
  else if(rule.kind==='enum_object'){if(x===undefined){add(path,'required');continue;}if(!isObject(x)){add(path,'invalid_type');continue;}for(const [key,values] of Object.entries(rule.fields)){const v=x[key];if(v===undefined){if(rule.required.includes(key))add(path+'.'+key,'required');}else if(typeof v!=='string')add(path+'.'+key,'invalid_type');else if(!values.includes(v))add(path+'.'+key,'invalid_enum');}}
  else if(rule.kind==='text_list')textList(path,x,rule);
  else if(rule.kind==='ref_list'){if(x===undefined)add(path,'required');else if(!Array.isArray(x))add(path,'invalid_type');else{if(x.length>rule.maxItems)add(path,'too_many');if(x.some(v=>typeof v!=='string'))add(path,'invalid_type');else if(x.some(v=>v.length>rule.maxLength))add(path,'too_long');else if(x.some(v=>!/^https:\/\//.test(v)&&v!=='model_knowledge'))add(path,'invalid_ref');}}
  else if(rule.kind==='number'){if(x===undefined)add(path,'required');else if(typeof x!=='number'||!Number.isFinite(x))add(path,'invalid_type');else if(x<rule.min||x>rule.max)add(path,'out_of_range');else if(rule.step&&(x/rule.step)%1!==0)add(path,'invalid_step');}
  else if(rule.kind==='text'){if(x===undefined||x===null){if(!rule.nullable)add(path,'required');}else if(typeof x!=='string')add(path,'invalid_type');else if(!x.trim().length)add(path,'empty');else if(x.length>rule.maxLength)add(path,'too_long');}
 }
 // Closed contract (ADR 0132): a key the table does not declare is rejected, never copied; the key in the path is sanitised and truncated, its value is never echoed.
 if(closed)for(const key of Object.keys(value)){if(!Object.hasOwn(rules,key)&&!(closed.ignore||[]).includes(key))add(root+'.'+key.replace(/[^A-Za-z0-9_]/g,'_').slice(0,40),'unknown_field');}
 return issues;
}
function evidenceUrlOk(value){
 if(typeof value!=='string'||value.length>500)return false;
 let url;try{url=new URL(value);}catch{return false;}
 if(url.protocol!=='https:'||url.username||url.password)return false;
 const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');
 if(!host||host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal')||host==='0.0.0.0'||host==='::1'||host==='::')return false;
 if(/^\d{1,3}(\.\d{1,3}){3}$/.test(host)){
  const parts=host.split('.').map(Number);
  if(parts.some(part=>part>255))return false;
  const [a,b]=parts;
  if(a===0||a===10||a===127||(a===192&&b===168)||(a===172&&b>=16&&b<=31)||(a===169&&b===254))return false;
 }
 if(host.includes(':')){
  const mapped=/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if(mapped)return evidenceUrlOk('https://'+mapped[1]+'/');
  const head=host.split(':').find(Boolean)||'';
  if(/^f[cd]/i.test(head)||/^fe[89ab]/i.test(head))return false;
 }
 return true;
}
function metadataListPresent(value){return typeof value==='string'&&value.trim().length>0||Array.isArray(value)&&value.some(item=>typeof item==='string'&&item.trim().length>0);}
function metadataFactPresent(metadata,ref){
 if(!isObject(metadata))return false;
 if(ref==='metadata:synopsis')return typeof metadata.synopsis==='string'&&metadata.synopsis.trim().length>0;
 if(ref==='metadata:genres')return metadataListPresent(metadata.genres);
 if(ref==='metadata:runtime')return Number.isFinite(metadata.runtime)&&metadata.runtime>0||typeof metadata.runtime==='string'&&metadata.runtime.trim().length>0;
 if(ref==='metadata:credits')return metadataListPresent(metadata.directors)||metadataListPresent(metadata.actors)||metadataListPresent(metadata.credits);
 return false;
}
// Walk order for the aggregate is the asserted mechanic list, then general execution, then genre execution.
// Within a claim, item order is the submitted order. Unique bases and refs keep that first-seen order.
function evidenceCore(fingerprint,metadata,out){
 const issues=[],add=(path,code)=>{if(issues.length<MAX_ISSUES)issues.push({path,code});};
 const evidence=fingerprint.evidence;
 if(!isObject(evidence)){add('fingerprint.evidence','invalid_type');return issues;}
 if(Object.keys(evidence).some(key=>key!=='plotMechanics'&&key!=='execution'))add('fingerprint.evidence','invalid_type');
 const claims=[];
 const readItems=(path,raw,required,quality,concrete)=>{
  if(raw===undefined){if(required)add(path,'required');return;}
  if(!concrete){add(path,'invalid_enum');return;}
  if(!Array.isArray(raw)){add(path,'invalid_type');return;}
  if(!raw.length){add(path,'too_few');return;}
  if(raw.length>EVIDENCE_MAX_ITEMS){add(path,'too_many');return;}
  const seen=new Set();let clean=true,metadataOnly=true;const parsed=[];
  for(const item of raw){
   if(!isObject(item)||Object.keys(item).some(key=>key!=='basis'&&key!=='refs'&&key!=='confidence')){add(path,'invalid_type');clean=false;continue;}
   const {basis,refs,confidence}=item;
   if(typeof basis!=='string'){add(path,'invalid_type');clean=false;}
   else if(!EVIDENCE_BASIS.includes(basis)){add(path,'invalid_enum');clean=false;}
   if(typeof confidence!=='string'){add(path,'invalid_type');clean=false;}
   else if(!CONFIDENCE.includes(confidence)){add(path,'invalid_enum');clean=false;}
   if(!Array.isArray(refs)){add(path,'invalid_type');clean=false;continue;}
   if(!refs.length){add(path,'too_few');clean=false;continue;}
   if(refs.length>EVIDENCE_MAX_REFS){add(path,'too_many');clean=false;continue;}
   if(refs.some(ref=>typeof ref!=='string')){add(path,'invalid_type');clean=false;continue;}
   if(refs.some(ref=>ref.length>500)){add(path,'too_long');clean=false;continue;}
   const dup=new Set();let refsOk=EVIDENCE_BASIS.includes(basis);
   for(const ref of refs){
    if(dup.has(ref)){add(path,'invalid_ref');refsOk=false;break;}
    dup.add(ref);
    if(basis==='metadata'&&(!METADATA_REFS.includes(ref)||!metadataFactPresent(metadata,ref))){add(path,'invalid_ref');refsOk=false;break;}
    else if(basis==='model_knowledge'&&ref!=='model_knowledge'){add(path,'invalid_ref');refsOk=false;break;}
    else if(basis==='web_research'&&!evidenceUrlOk(ref)){add(path,'invalid_ref');refsOk=false;break;}
   }
   if(!refsOk)clean=false;
   if(basis!=='metadata')metadataOnly=false;
   const stamp=JSON.stringify(canonical({basis,refs,confidence}));
   if(seen.has(stamp)){add(path,'invalid_ref');clean=false;}else seen.add(stamp);
   if(refsOk&&EVIDENCE_BASIS.includes(basis)&&CONFIDENCE.includes(confidence))parsed.push({basis,refs,confidence});
  }
  if(clean&&quality&&metadataOnly){add(path,'invalid_ref');return;}
  if(!clean)return;
  claims.push({items:parsed});
 };
 const mechanics=[];
 if(Array.isArray(fingerprint.plotMechanics))for(const key of fingerprint.plotMechanics)if(typeof key==='string'&&!mechanics.includes(key))mechanics.push(key);
 const plot=evidence.plotMechanics;
 if(plot===undefined){if(mechanics.length)add('fingerprint.evidence.plotMechanics','required');}
 else if(!isObject(plot))add('fingerprint.evidence.plotMechanics','invalid_type');
 else{
  for(const key of Object.keys(plot))if(!mechanics.includes(key))add('fingerprint.evidence.plotMechanics.'+key,'invalid_enum');
  for(const key of mechanics)readItems('fingerprint.evidence.plotMechanics.'+key,plot[key],true,false,MECHANICS.includes(key));
 }
 const execution=isObject(fingerprint.execution)?fingerprint.execution:{};
 const concrete=key=>typeof execution[key]==='string'&&execution[key]!=='unknown'&&execution[key]!=='not_applicable'&&EXECUTION[key].includes(execution[key]);
 const block=evidence.execution;
 if(block===undefined){if(GENERAL_EXECUTION.some(concrete))add('fingerprint.evidence.execution','required');}
 else if(!isObject(block))add('fingerprint.evidence.execution','invalid_type');
 else{
  for(const key of Object.keys(block))if(!Object.hasOwn(EXECUTION,key))add('fingerprint.evidence.execution.'+key,'invalid_enum');
  for(const key of [...GENERAL_EXECUTION,...GENRE_EXECUTION]){
   if(!Object.hasOwn(block,key)){if(GENERAL_EXECUTION.includes(key)&&concrete(key))add('fingerprint.evidence.execution.'+key,'required');continue;}
   readItems('fingerprint.evidence.execution.'+key,block[key],GENERAL_EXECUTION.includes(key)&&concrete(key),EXECUTION_QUALITY.includes(key),concrete(key));
  }
 }
 if(issues.length)return issues;
 if(!claims.some(claim=>claim.items.length)){add('fingerprint.evidence','too_few');return issues;}
 const bases=[],refs=[];
 for(const claim of claims)for(const item of claim.items){if(!bases.includes(item.basis))bases.push(item.basis);for(const ref of item.refs)if(!refs.includes(ref)&&refs.length<EVIDENCE_SOURCE_REF_CAP)refs.push(ref);}
 if(out){out.basis=bases.length===1?bases[0]:'mixed';out.refs=refs;}
 if(fingerprint.sourceBasis!==(bases.length===1?bases[0]:'mixed'))add('fingerprint.sourceBasis','invalid_enum');
 const got=fingerprint.sourceRefs;
 if(!Array.isArray(got)||got.length!==refs.length||got.some((ref,index)=>ref!==refs[index]))add('fingerprint.sourceRefs','invalid_ref');
 return issues;
}
function evidenceIssues(fingerprint,metadata){return evidenceCore(fingerprint,metadata,null);}
// ADR 0129: when evidence is present and the caller omitted BOTH sourceBasis and sourceRefs, the Worker sets them from the aggregate it already
// computes and checks (the same walk order, de-duplication and cap of 8). A value the caller supplied is never rewritten: a disagreeing aggregate stays a
// rejection. An invalid evidence map derives nothing, so the caller sees the evidence issues. The result is a new object; the input is not changed.
function deriveFingerprintSource(fingerprint,metadata){
 if(!isObject(fingerprint)||!isObject(fingerprint.evidence)||Object.hasOwn(fingerprint,'sourceBasis')||Object.hasOwn(fingerprint,'sourceRefs'))return fingerprint;
 const out={};evidenceCore(fingerprint,metadata,out);
 return out.basis===undefined?fingerprint:{...fingerprint,sourceBasis:out.basis,sourceRefs:out.refs};
}
function fingerprintIssues(f,metadata){
 const issues=ruleIssues('fingerprint',FINGERPRINT_RULES,f);
 if(isObject(f)&&Object.hasOwn(f,'evidence')){
  // The rule table only knows https and model_knowledge. An evidence object may also cite the four metadata tokens,
  // so that one code is decided by the aggregate below instead of the table.
  if(isObject(f.evidence)){const kept=issues.filter(issue=>!(issue.path==='fingerprint.sourceRefs'&&issue.code==='invalid_ref'));issues.length=0;issues.push(...kept);}
  const found=evidenceIssues(f,metadata);
  // an invalid map derives nothing; its own issues are the cause, so the two omitted aggregate fields are not reported as missing on top of them
  if(found.length){for(let i=issues.length-1;i>=0;i--)if(issues[i].code==='required'&&(issues[i].path==='fingerprint.sourceBasis'||issues[i].path==='fingerprint.sourceRefs')&&!Object.hasOwn(f,issues[i].path.slice('fingerprint.'.length)))issues.splice(i,1);}
  for(const issue of found){if(issues.length>=MAX_ISSUES)break;if(!issues.some(have=>have.path===issue.path&&have.code===issue.code))issues.push(issue);}
 }
 if(isObject(f)&&!issues.length&&JSON.stringify(f).length>FINGERPRINT_MAX_CHARS)issues.push({path:'fingerprint',code:'too_large'});
 return issues;
}
function predictionIssues(p){return ruleIssues('prediction',PREDICTION_RULES,p,{ignore:['confidenceAssessment']});}
// Only the six declared model fields reach a stored version (ADR 0132); validation has already rejected anything else.
function pickPrediction(p){const out={};for(const k of Object.keys(PREDICTION_RULES))if(p[k]!==undefined)out[k]=p[k];return out;}
const issueText=issues=>issues.length?'Invalid '+issues.map(issue=>issue.path+' '+issue.code).join(', '):null;
function validateFingerprint(f){return issueText(fingerprintIssues(f));}
function validatePrediction(p){return issueText(predictionIssues(p));}
// ADR 0132: the optional per-film assessment of a v2 submit item. Caller content in a closed key set; the Worker checks shape and consistency only and verifies no source.
const ASSESSMENT_MAX_BYTES=3000;
const ASSESSMENT_CONTRACT={version:1,required:false,protocols:['batch_v2'],maxSerializedBytes:ASSESSMENT_MAX_BYTES,maxIssues:20,
 fields:{assessmentVersion:{const:1},ratingBasis:{text:[1,700]},probability4PlusBasis:{text:[1,400]},tasteSignals:{maxItems:5,item:{direction:['supports','against','neutral'],signal:{text:[1,220]},anchor:{text:[1,120],optional:true}}},risks:{maxItems:3,item:{risk:{text:[1,220]},severity:['low','medium','high']}},uncertainties:{maxItems:3,item:{text:[1,220]}},
  research:{status:['not_attempted','attempted_blocked','attempted_no_findings','attempted_found'],attempts:{maxItems:4,item:{outcome:['blocked','unreadable','irrelevant'],ref:{https:true,optional:true},note:{text:[1,100],optional:true}}}},
  sources:{maxItems:6,item:{kind:['metadata','model_knowledge','web_research'],ref:{accept:['metadata:synopsis|genres|runtime|credits','model_knowledge','https://… URL']},usedFor:{text:[1,120]},access:{values:['full_text','partial_text','search_snippet'],requiredWhen:'kind=web_research',forbiddenOtherwise:true}}},
  conflicts:{maxItems:2,item:{topic:{text:[1,120]},positions:{minItems:2,maxItems:3,item:{source:'integer index into sources; an index may repeat only when every position naming it carries a distinct author',author:{text:[1,80],optional:true,callerReported:true,requiredWhen:'source index repeats within the conflict'},stance:{text:[1,160]}}},handling:['kept_unresolved','weighted','not_relied_on']}},
  model:{status:['reported','unavailable'],reported:{id:{text:[1,80]},version:{text:[1,40],optional:true},effort:{text:[1,20],optional:true}}}},
 consistency:'research.status attempted_found needs at least one web_research source; every other status forbids one; not_attempted forbids attempts; access only on web_research; conflict positions name valid sources; a repeated source index needs distinct non-empty authors',
 stored:'immutable create-only R2 object per prediction version; caller content is reported, not confirmed'};
function assessmentIssues(a,metadata){
 const issues=[],add=(path,code)=>{if(issues.length<MAX_ISSUES)issues.push({path,code});};
 if(a===undefined)return issues;
 if(!isObject(a)){add('assessment','invalid_type');return issues;}
 let bytes=0;try{bytes=new TextEncoder().encode(JSON.stringify(a)).length;}catch{add('assessment','invalid_type');return issues;}
 if(bytes>ASSESSMENT_MAX_BYTES){add('assessment','too_large');return issues;}
 const text=(path,x,max,opt)=>{if(x===undefined){if(!opt)add(path,'required');return;}if(typeof x!=='string')add(path,'invalid_type');else if(!x.trim().length)add(path,'empty');else if(x.length>max)add(path,'too_long');};
 const closed=(path,x,keys)=>{for(const key of Object.keys(x))if(!keys.includes(key))add(path+'.'+key.replace(/[^A-Za-z0-9_]/g,'_').slice(0,40),'unknown_field');};
 const oneOf=(path,x,values,opt)=>{if(x===undefined){if(!opt)add(path,'required');}else if(typeof x!=='string')add(path,'invalid_type');else if(!values.includes(x))add(path,'invalid_enum');};
 const list=(path,x,min,max)=>{if(x===undefined){add(path,'required');return false;}if(!Array.isArray(x)){add(path,'invalid_type');return false;}if(x.length<min)add(path,'too_few');if(x.length>max){add(path,'too_many');return false;}return true;};
 closed('assessment',a,['assessmentVersion','ratingBasis','probability4PlusBasis','tasteSignals','risks','uncertainties','research','sources','conflicts','model']);
 if(a.assessmentVersion===undefined)add('assessment.assessmentVersion','required');else if(a.assessmentVersion!==1)add('assessment.assessmentVersion','invalid_version');
 text('assessment.ratingBasis',a.ratingBasis,700);text('assessment.probability4PlusBasis',a.probability4PlusBasis,400);
 const each=(path,x,min,max,fn)=>{if(list(path,x,min,max)){let bad=false;x.forEach(v=>{if(!isObject(v)){bad=true;}else fn(v);});if(bad)add(path,'invalid_type');}};
 each('assessment.tasteSignals',a.tasteSignals,0,5,v=>{closed('assessment.tasteSignals',v,['direction','signal','anchor']);oneOf('assessment.tasteSignals.direction',v.direction,['supports','against','neutral']);text('assessment.tasteSignals.signal',v.signal,220);text('assessment.tasteSignals.anchor',v.anchor,120,true);});
 each('assessment.risks',a.risks,0,3,v=>{closed('assessment.risks',v,['risk','severity']);text('assessment.risks.risk',v.risk,220);oneOf('assessment.risks.severity',v.severity,['low','medium','high']);});
 if(list('assessment.uncertainties',a.uncertainties,0,3)){if(a.uncertainties.some(v=>typeof v!=='string'))add('assessment.uncertainties','invalid_type');else if(a.uncertainties.some(v=>!v.trim().length))add('assessment.uncertainties','empty');else if(a.uncertainties.some(v=>v.length>220))add('assessment.uncertainties','too_long');}
 const urlOk=v=>typeof v==='string'&&evidenceUrlOk(v);
 const sources=Array.isArray(a.sources)?a.sources:[];
 let webSources=0;
 each('assessment.sources',a.sources,0,6,v=>{closed('assessment.sources',v,['kind','ref','usedFor','access']);oneOf('assessment.sources.kind',v.kind,['metadata','model_knowledge','web_research']);text('assessment.sources.usedFor',v.usedFor,120);
  if(v.ref===undefined)add('assessment.sources.ref','required');else if(typeof v.ref!=='string')add('assessment.sources.ref','invalid_type');
  else if(v.kind==='metadata'){if(!METADATA_REFS.includes(v.ref)||!metadataFactPresent(metadata,v.ref))add('assessment.sources.ref','invalid_ref');}
  else if(v.kind==='model_knowledge'){if(v.ref!=='model_knowledge')add('assessment.sources.ref','invalid_ref');}
  else if(v.kind==='web_research'){if(!urlOk(v.ref))add('assessment.sources.ref','invalid_ref');}
  if(v.kind==='web_research'){webSources++;oneOf('assessment.sources.access',v.access,['full_text','partial_text','search_snippet']);}
  else if(v.access!==undefined&&v.kind!==undefined)add('assessment.sources.access','invalid_enum');});
 if(Array.isArray(a.sources)&&new Set(a.sources.filter(isObject).map(v=>v.kind+'|'+v.ref)).size!==a.sources.filter(isObject).length)add('assessment.sources','invalid_ref');
 if(a.research===undefined)add('assessment.research','required');
 else if(!isObject(a.research))add('assessment.research','invalid_type');
 else{const r=a.research;closed('assessment.research',r,['status','attempts']);oneOf('assessment.research.status',r.status,['not_attempted','attempted_blocked','attempted_no_findings','attempted_found']);
  const attempts=r.attempts;
  if(attempts!==undefined){if(list('assessment.research.attempts',attempts,0,4)){if(r.status==='not_attempted'&&attempts.length)add('assessment.research.attempts','too_many');let bad=false;for(const v of attempts){if(!isObject(v)){bad=true;continue;}closed('assessment.research.attempts',v,['outcome','ref','note']);oneOf('assessment.research.attempts.outcome',v.outcome,['blocked','unreadable','irrelevant']);if(v.ref!==undefined&&!urlOk(v.ref))add('assessment.research.attempts.ref','invalid_ref');text('assessment.research.attempts.note',v.note,100,true);}if(bad)add('assessment.research.attempts','invalid_type');}}
  if(Array.isArray(a.sources)&&a.sources.length<=6){if(r.status==='attempted_found'&&webSources===0)add('assessment.sources','too_few');else if(['not_attempted','attempted_blocked','attempted_no_findings'].includes(r.status)&&webSources>0)add('assessment.research.status','invalid_enum');}}
 each('assessment.conflicts',a.conflicts,0,2,v=>{closed('assessment.conflicts',v,['topic','positions','handling']);text('assessment.conflicts.topic',v.topic,120);oneOf('assessment.conflicts.handling',v.handling,['kept_unresolved','weighted','not_relied_on']);
  if(list('assessment.conflicts.positions',v.positions,2,3)){const bySource=new Map();let bad=false;for(const p of v.positions){if(!isObject(p)){bad=true;continue;}closed('assessment.conflicts.positions',p,['source','author','stance']);text('assessment.conflicts.positions.stance',p.stance,160);text('assessment.conflicts.positions.author',p.author,80,true);
    if(p.source===undefined)add('assessment.conflicts.positions.source','required');else if(!Number.isInteger(p.source))add('assessment.conflicts.positions.source','invalid_type');else if(p.source<0||p.source>=sources.length)add('assessment.conflicts.positions.source','out_of_range');else{if(!bySource.has(p.source))bySource.set(p.source,[]);bySource.get(p.source).push(p);}}
   for(const group of bySource.values()){if(group.length<2)continue;const names=group.map(p=>typeof p.author==='string'?p.author.trim().toLowerCase():'');if(names.some(n=>!n)){if(group.some(p=>p.author===undefined))add('assessment.conflicts.positions.author','required');}else if(new Set(names).size!==names.length)add('assessment.conflicts.positions','invalid_ref');}
   if(bad)add('assessment.conflicts.positions','invalid_type');}});
 const m=a.model;
 if(m===undefined)add('assessment.model','required');
 else if(!isObject(m))add('assessment.model','invalid_type');
 else if(m.status===undefined)add('assessment.model.status','required');
 else if(m.status==='unavailable')closed('assessment.model',m,['status']);
 else if(m.status==='reported'){closed('assessment.model',m,['status','id','version','effort']);text('assessment.model.id',m.id,80);text('assessment.model.version',m.version,40,true);text('assessment.model.effort',m.effort,20,true);}
 else add('assessment.model.status',typeof m.status==='string'?'invalid_enum':'invalid_type');
 return issues;
}
function schemaContract(){return {version:1,fingerprint:{rules:FINGERPRINT_RULES,maxChars:FINGERPRINT_MAX_CHARS,evidence:EVIDENCE_CONTRACT},prediction:{rules:PREDICTION_RULES},assessment:ASSESSMENT_CONTRACT,issueCodes:ISSUE_CODES,issuePath:'<fingerprint|prediction|assessment>[.<field>[.<dimension or evidence group>[.<claim>]]]; a list issue names the list, not the item',reportedVia:'POST /api/enrichment/batch/submit (MCP prediction_batch_submit) results[].validation {stage, reportedBy, issues[{path, code}]}'};}
const fingerprintCurrent=f=>!!f&&f.fingerprintSchemaVersion===FINGERPRINT_SCHEMA_VERSION&&!f.invalidatedAt;
function executionFacet(execution){const out={};if(!execution||typeof execution!=='object')return out;for(const key of GENERAL_EXECUTION){const value=execution[key];if(typeof value==='string'&&EXECUTION[key].includes(value)&&value!=='unknown'&&value!=='not_applicable')out[key]=value;}return out;}
// The display facet of a usable fingerprint: exact today; exact or compatible when the caller judged it under the transition rule.
const fingerprintFacet=(f,usable=fingerprintCurrent(f))=>usable&&f?{plotMechanics:f.plotMechanics||[],moodLabels:f.moodLabels||[],execution:executionFacet(f.execution),fingerprintHash:f.fingerprintHash}:null;
// Selective compatibility (ADR-0031) needs what the display facet drops: the raw execution values (unknown, not_applicable,
// genre-specific dimensions) and the schema of the exact fingerprint. Copied from the full fingerprint, bound to its hash.
const fingerprintImpactFacet=f=>f&&typeof f.fingerprintHash==='string'&&f.fingerprintHash?{fingerprintHash:f.fingerprintHash,fingerprintSchemaVersion:f.fingerprintSchemaVersion??null,fingerprintPromptVersion:f.fingerprintPromptVersion??null,invalidatedAt:f.invalidatedAt||null,plotMechanics:Array.isArray(f.plotMechanics)?[...f.plotMechanics]:null,execution:isObject(f.execution)?{...f.execution}:null}:null;
const predictionCurrent=(p,profile,f)=>!!p&&!!profile&&fingerprintCurrent(f)&&p.tasteProfileVersion===profile.version&&p.tasteProfileHash===profile.profileHash&&p.fingerprintHash===f.fingerprintHash&&p.fingerprintSchemaVersion===FINGERPRINT_SCHEMA_VERSION&&p.predictionPromptVersion===PREDICTION_PROMPT_VERSION;
// AIR-918 (ADR 0245 node P17b): the addressed per-Film branch. `PredictionFilmState` is the DORMANT global of the Worker bundle (P17e puts it there; today nothing defines it): `readerFor(env)` answers the reader of
// src/film-prediction-film-state.js. ONE authority per operation: with the global UNDEFINED (genuinely unwired, today's bundle) the old keys are read exactly as before; with it DEFINED the whole read, the actual legacy
// read included, runs inside the reader's route pin (`serve`): under `legacy` the old read is made and the route is checked again, under `film_id` the one Film is read by its canonical id (never an R2 key, a whole
// document or an alias) and the old read is never made, and a route that moved or cannot be read, an unprovable Film or a missing reader throws (the callers' existing "unavailable" path) and is never answered from the other authority.
async function readFilmStateRouted(env,id,legacyRead){
 if(typeof PredictionFilmState==='undefined')return legacyRead();
 const reader=PredictionFilmState.readerFor(env);
 if(!reader)throw new Error('prediction_film_state_reader_unavailable');
 return reader.serve(id,legacyRead);
}
// The caller's own UNROUTED read of the old authority. A consumer that already runs inside a pinned operation (per-Film diagnostics, the recovery preview) composes its legacy branch from THIS helper, never from the routed
// `readFilmState*` below: a nested routed read would select a route and a token of its own inside the outer pin.
async function readFilmStateLegacy(env,id,{currentOnly=false}={}){
 const key=filmKey(id);
 const [fingerprint,predictions]=await Promise.all([loadJSON(env,key+'fingerprint.json'),currentOnly?loadJSON(env,key+'predictions.json',{currentOnly:true}):loadJSON(env,key+'predictions.json')]);
 return {fingerprint,predictions};
}
async function readFilmState(env,id){return readFilmStateRouted(env,id,()=>readFilmStateLegacy(env,id));}
// The bulk form of the two readers above: `work(read)` reads any number of Films (`read.state(id)`, `read.current(id)`) under ONE route pin with one closing re-check.
async function withFilmStates(env,work){
 const legacy=(id,currentOnly)=>readFilmStateLegacy(env,id,{currentOnly});
 if(typeof PredictionFilmState==='undefined')return work({state:id=>legacy(id,false),current:id=>legacy(id,true)});
 const reader=PredictionFilmState.readerFor(env);
 if(!reader)throw new Error('prediction_film_state_reader_unavailable');
 return reader.session(read=>work({state:id=>read(id,()=>legacy(id,false)),current:id=>read(id,()=>legacy(id,true))}));
}
function cloneJSON(value){return JSON.parse(JSON.stringify(value));}
async function mergeStoredJSON(env,key,empty,apply){
 if(auxKeyKind(key)==='stage'){
  const aux=await auxAuthority(env);
  return PredictionAux.mergeStage(auxDb(env),aux,apply,{measure:item=>new TextEncoder().encode(JSON.stringify(heldItemBody(item))).length,guard:auxGuardOf(env),writer:env?.[WRITER_OWNER]||null});
 }
 if(typeof RatingsD1!=='undefined'&&RatingsD1.ratingsMutableKey(key)){try{const owned=await RatingsD1.casOwned(env,key,empty,async current=>apply(current));if(owned.owned)return owned.result.value;}catch(error){if(error.code==='write_contention')throw new Error('Stored JSON changed during write');throw error;}}
 for(let attempt=0;attempt<5;attempt++){
  const object=await env.BUCKET.get(key),current=object?await object.json():cloneJSON(empty),next=await apply(cloneJSON(current));
  if(next==null)return current;
  const saved=await env.BUCKET.put(key,JSON.stringify(next),{httpMetadata:{contentType:'application/json'},onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
  if(saved!==null)return next;
 }
 throw new Error('Stored JSON changed during write');
}
function parsePersonalRating(html,filmUrl,username){
 for(const script of html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)){
  let value;try{value=JSON.parse(script[1].replace(/\/\*[\s\S]*?\*\//g,''));}catch{continue;}
  const author=Array.isArray(value.author)?value.author:[value.author];
  if(value['@type']!=='Review'||!author.some(a=>a?.sameAs===`https://letterboxd.com/${username}/`)||value.itemReviewed?.sameAs!==filmUrl)continue;
  const rating=Number(value.reviewRating?.ratingValue);if(Number.isFinite(rating)&&rating>=.5&&rating<=5&&rating*2%1===0)return rating;
 }
 return null;
}
async function actualJsonRetired(env){
 if(typeof PersonalStageC!=='undefined'&&typeof PersonalStageC.stageCDocumentsRetired==='function')return PersonalStageC.stageCDocumentsRetired(env);
 return typeof RatingsD1!=='undefined'&&await RatingsD1.ratingsReady(env);
}
async function eventRatingPatchesRetired(env){
 return typeof PersonalStageC!=='undefined'&&typeof PersonalStageC.stageCDocumentsRetired==='function'&&await PersonalStageC.stageCDocumentsRetired(env);
}
async function saveActualMirror(env,key,body){if(await actualJsonRetired(env))return;await saveJSON(env,key,body);}
async function refreshPersonalRating(env,film){
 const id=String(film.id),match=String(film.url||'').match(/^https:\/\/letterboxd\.com\/film\/([a-z0-9-]+)\/$/);if(!/^[a-zA-Z0-9_-]{1,80}$/.test(id)||!match)throw new Error('Invalid Letterboxd film identity');
 const username=sourceConfig(env).letterboxdUsername,sourceUrl=`https://letterboxd.com/${username}/film/${match[1]}/`,requestedAt=new Date().toISOString();let response;
 // AIR-604 (ADR 0211 decision 5): the shared Letterboxd cooldown, re-checked HERE at the real request (the removal queue also peeks before its claim, but a cooldown can appear during the
 // awaited plan and claim). A skip throws the typed `upstream_cooldown` error; the removal phase releases the claim without charging the attempt. The body is read once: an ok answer here
 // (then handed to the shared classifier, so a challenge page behind a 200 is a blocked answer and never a `not_rated` verdict), any other status only as a bounded prefix while coordination is on.
 // A DISTINCT caller from the removal queue's pre-claim coordinator (src/letterboxd-ratings.js, `removal-rating`): both peek the same scope for the same lookup, so one coordinator per site keeps
 // the two decision streams separable in the evidence (AIR-609); one coordinator is created per request, so each of its streams holds the decisions of that one request.
 const coordination=upstreamCoordinator(env,'removal-rating-request');
 try{response=await(coordination?coordination.guard(fetch):fetch)(sourceUrl,{headers:{'User-Agent':'Mozilla/5.0 (compatible; WatchlistAirtime/1.0)','Accept':'text/html'},signal:AbortSignal.timeout(15000)});}catch(e){if(e?.code==='upstream_cooldown')throw e;throw new Error('Rating lookup failed: '+e.message);}
 // The status and the headers are recorded FIRST and on their own, and a known challenge is a blocked answer BEFORE any entity verdict: a 404 or a 200 with a challenge header is never `not_found`
 // or `not_rated`, and a failed body read cannot hide it. A challenge page behind a 200 is found in the one body read below.
 let signal=coordination?await coordination.after('letterboxd',{status:response.status,headers:response.headers,html:''}):null;
 if(signal&&signal.reason==='challenge')throw new Error('Rating source HTTP 403');
 let body=null;
 if(response.ok){body=await response.text();if(coordination&&!signal){signal=await coordination.after('letterboxd',{status:200,headers:response.headers,html:body});if(signal&&signal.reason==='challenge')throw new Error('Rating source HTTP 403');}}
 else if(coordination&&!signal&&response.status!==404&&await coordination.active()){signal=await coordination.after('letterboxd',{status:response.status,headers:response.headers,html:await UpstreamCooldown.readBodyBounded(response,32768)});if(signal&&signal.reason==='challenge')throw new Error('Rating source HTTP 403');}
 if(response.status===404)return {filmId:id,status:'not_found'};if(!response.ok)throw new Error('Rating source HTTP '+response.status);
 const rating=parsePersonalRating(body,film.url,username);if(rating===null)return {filmId:id,status:'not_rated'};
 const facts=await LetterboxdFacts.recordFilmFacts(env,id,{watched:true,rating},{observedAt:requestedAt,source:'letterboxd_film_page',sourceRef:sourceUrl});if(facts.conflict)return {filmId:id,status:'identity_conflict'};const saved=facts.outcomes.some(o=>o.outcome==='new'||o.outcome==='replaces');if(saved&&facts.record.rating?.value===rating)await saveActualMirror(env,filmKey(id)+'actual.json',{rating,source:'letterboxd',sourceUrl,updatedAt:requestedAt});await enrichRecentRemovalRatings(env,{[id]:rating},requestedAt);return {filmId:id,status:saved?'saved':'unchanged',rating};
}
// The removal rating queue (ADR 0060, ADR 0077). A film removed from the watchlist waits here until the Ratings step in
// src/letterboxd-ratings.js rates it from its own member page, so a removal event gets its rating without the 31-page films
// list. The EPG commit only hands removed films over and never looks them up (ADR 0074). The queue is bounded, each attempt
// is recorded before its request (a killed request cannot loop), a 403 or 429 stops the batch, and a film is retried at
// most REMOVAL_LOOKUP_MAX_ATTEMPTS times. No rating found never means watched. REMOVAL_RATING_LOOKUP is retired and unread.
const REMOVAL_LOOKUP_KEY=ENRICHMENT_KEY+'removal-rating-lookups.json';
const REMOVAL_LOOKUP_BATCH=5,REMOVAL_FACT_BATCH=5,REMOVAL_LOOKUP_MAX_ATTEMPTS=3,REMOVAL_LOOKUP_CAP=100,REMOVAL_LOOKUP_KEEP_MS=14*86400000;
const REMOVAL_LOOKUP_RETRY_MS={claimed:3600000,failed:3600000,blocked:6*3600000,rate_limited:6*3600000,not_rated:24*3600000};
const removalLookupFilm=film=>{const id=String(film?.id??''),url=String(film?.url||'');return /^[a-zA-Z0-9_-]{1,80}$/.test(id)&&/^https:\/\/letterboxd\.com\/film\/[a-z0-9-]+\/$/.test(url)?{id,url}:null;};
// Queue schema version 2 (ADR 0060 decision 3): `films[id]` stays the unit of lookup; `refs` lists every removal event
// that removed the film, `{eventKey, sourceRunId, at, resolved}`. Every mutation below is applied inside the
// read-apply-compare-and-swap retry of mergeStoredJSON and branches on the `schemaVersion` of the content read in that
// retry, so a writer that read version 1 before a migration follows version 2 once it lands on a migrated queue.
const REMOVAL_LOOKUP_REFS_MAX=20;
// Both key families (ADR 0230 decision 3). The historical repair scan still lists only events/items/; a new-mode reference names events/pub/<id>.json and is accepted before the object exists.
const REMOVAL_EVENT_KEY=/^(?:events\/items\/\d{13}-[A-Za-z0-9_-]{1,160}|events\/pub\/[A-Za-z0-9_.:-]{1,120})\.json$/;
const removalQueueV2=queue=>queue?.schemaVersion===2;
function removalRef(ref){
 const eventKey=String(ref?.eventKey||'');if(!REMOVAL_EVENT_KEY.test(eventKey))return null;
 return {eventKey,sourceRunId:typeof ref.sourceRunId==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(ref.sourceRunId)?ref.sourceRunId:null,at:typeof ref.at==='string'&&Number.isFinite(Date.parse(ref.at))?ref.at:null,resolved:false};
}
const removalEntryResolved=entry=>(entry?.refs||[]).every(ref=>ref.resolved===true);
const removalUnresolvedRefs=entry=>(entry?.refs||[]).filter(ref=>ref.resolved!==true).length;
// Adds an absent (film, eventKey) pair. A replay of the same event adds nothing; a new reference on a finished entry
// reopens it (pending, no attempts, fresh enqueuedAt, no claim). Past 20 references the oldest resolved one is dropped,
// or the oldest unresolved one when none is resolved, and counted in `droppedRefs`. Without a reference (no event to
// name) an absent film becomes a `legacy` entry that promises nothing for an event.
function addRemovalRef(queue,film,ref,at){
 const entry=queue.films[film.id];
 if(!entry){queue.films[film.id]={url:film.url,state:'pending',attempts:0,enqueuedAt:at,nextAttemptAt:at,lastAttemptAt:null,lastResult:null,claim:null,refs:ref?[ref]:[],...(ref?{}:{legacy:true})};return true;}
 if(!ref)return false;
 const refs=Array.isArray(entry.refs)?entry.refs:[];
 if(refs.some(item=>item.eventKey===ref.eventKey))return false;
 const next=[...refs,ref];
 if(next.length>REMOVAL_LOOKUP_REFS_MAX){
  const order=(a,b)=>String(a.at||'')<String(b.at||'')?-1:String(a.at||'')>String(b.at||'')?1:a.eventKey<b.eventKey?-1:a.eventKey>b.eventKey?1:0;
  const resolved=next.filter(item=>item.resolved===true).sort(order),victim=(resolved.length?resolved:[...next].sort(order))[0];
  next.splice(next.indexOf(victim),1);queue.droppedRefs=(queue.droppedRefs||0)+1;
 }
 const updated={...entry,url:entry.url||film.url,refs:next};delete updated.legacy;
 if(entry.state!=='pending')Object.assign(updated,{state:'pending',attempts:0,enqueuedAt:at,nextAttemptAt:at,claim:null});
 queue.films[film.id]=updated;return true;
}
// One enqueue, by the version of the queue read in this retry: version 1 queues an absent film id (ADR 0043), version 2
// adds the (film, event) reference.
function applyRemovalEnqueue(queue,films,ref,at){
 let changed=false;
 if(!removalQueueV2(queue)){for(const {id,url} of films)if(!queue.films[id]){queue.films[id]={url,state:'pending',attempts:0,enqueuedAt:at,nextAttemptAt:at,lastAttemptAt:null,lastResult:null};changed=true;}return changed;}
 const reference=removalRef(ref);
 for(const film of films)if(addRemovalRef(queue,film,reference?{...reference}:null,at))changed=true;
 return changed;
}
// The claim before a request. Version 2 also stores a random claim token: only the outcome carrying it is accepted.
function claimRemovalEntry(queue,id,now,at,token){
 const entry=queue.films[id];if(!entry||entry.state!=='pending'||Date.parse(entry.nextAttemptAt)>now)return false;
 if(removalQueueV2(queue)&&!(entry.attempts<REMOVAL_LOOKUP_MAX_ATTEMPTS))return false;
 queue.films[id]={...entry,attempts:entry.attempts+1,lastAttemptAt:at,nextAttemptAt:new Date(now+REMOVAL_LOOKUP_RETRY_MS.claimed).toISOString(),lastResult:'claimed',...(removalQueueV2(queue)?{claim:{token,at}}:{})};
 return true;
}
const removalClaimHeld=(queue,id,at,token)=>{const entry=queue?.films?.[id];if(!entry||entry.lastResult!=='claimed')return false;return removalQueueV2(queue)?entry.claim?.token===token:entry.lastAttemptAt===at;};
// The outcome of a claimed request. Version 2 accepts it only while the claim token is the caller's and the entry is
// still pending; a reopened entry has no claim, so a late outcome of the earlier lookup is refused (its attempt counted).
function applyRemovalOutcome(queue,id,result,error,at,now,token){
 const entry=queue.films[id];if(!entry)return false;
 if(removalQueueV2(queue)&&(entry.state!=='pending'||entry.claim?.token!==token))return false;
 const next=removalLookupOutcome(entry,result,error,at);if(removalQueueV2(queue))next.claim=null;
 queue.films[id]=next;
 if(next.lastResult==='blocked'||next.lastResult==='rate_limited'){queue.pausedUntil=new Date(now+REMOVAL_LOOKUP_RETRY_MS[next.lastResult]).toISOString();queue.pausedBy=next.lastResult;}
 return true;
}
// A rating the diary proved resolves the film's entry on the spot (version 2 only): `rated`, `lastResult: diary`.
function resolveRemovalByDiary(queue,id,rating,at){
 const entry=queue.films[id];if(!removalQueueV2(queue)||!entry||entry.state==='rated'||confirmedHalfStar(rating)==null)return false;
 queue.films[id]={...entry,state:'rated',rating,lastResult:'diary',checkedAt:at,nextAttemptAt:null,claim:null,lastError:null};
 return true;
}
// A confirmed stored rating resolves a pending entry without a request (ADR 0077). A reopened entry is pending and
// still carries its previous rating; the fact wins. Null and absence do not resolve it and do not mean watched.
function resolveRemovalByFact(queue,id,rating,at){
 const entry=queue.films[id],confirmed=confirmedHalfStar(rating);
 if(!removalQueueV2(queue)||!entry||entry.state!=='pending'||confirmed==null)return false;
 queue.films[id]={...entry,state:'rated',rating:confirmed,lastResult:'fact',checkedAt:at,nextAttemptAt:null,claim:null,lastError:null};
 return true;
}
// Due pending entries whose fact store already holds a confirmed rating, before any member-page GET. At most `limit`
// films are probed (REMOVAL_FACT_BATCH). The alias index and the films-list floor are read once; each probe then reads
// that film's record. `skip` is the films the current Diary page listed without a rating: they are eligible for a GET
// without a probe. `gettable` is the only set a caller may request. Anything not visited stays pending. `beforeEach`
// stops the step when the ratings lease is inside its margin; the direct helper does not pass one and uses this cap alone.
async function resolveDueRemovalFacts(env,now=Date.now(),options={}){
 const skip=options.skip||[],limit=options.limit??REMOVAL_FACT_BATCH,getBudget=options.getBudget??REMOVAL_LOOKUP_BATCH,beforeEach=options.beforeEach||(()=>true);
 const at=new Date(now).toISOString(),held=new Set(skip);
 let queue=await loadJSON(env,REMOVAL_LOOKUP_KEY);
 if(!queue)return {queue,gettable:[],more:false};
 if(!removalQueueV2(queue)){const due=removalDue(queue,now,getBudget+1);return {queue,gettable:due.slice(0,getBudget),more:due.length>getBudget};}
 const due=removalDue(queue,now,Object.keys(queue.films).length),gettable=[];
 let probes=0,index=0,yielded=false,cache=null;
 for(;index<due.length;index++){
  if(!beforeEach()){yielded=true;break;}
  const id=due[index];
  if(held.has(id)){if(gettable.length>=getBudget){yielded=true;break;}gettable.push(id);continue;}
  if(probes>=limit){yielded=true;break;}
  if(!cache)cache={};
  if(!beforeEach()){yielded=true;break;}
  probes++;
  const rating=await LetterboxdFacts.confirmedFilmRating(env,id,cache);
  if(rating!=null){
   if(!beforeEach()){yielded=true;break;}
   let resolved=false;
   queue=await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{resolved=resolveRemovalByFact(q,id,rating,at);return resolved?q:null;});
   if(resolved){if(!beforeEach()){yielded=true;break;}await settleRemovalRefs(env,{ids:[id],now});}
  }else if(gettable.length>=getBudget){yielded=true;break;}
  else gettable.push(id);
 }
 return {queue:await loadJSON(env,REMOVAL_LOOKUP_KEY),gettable,more:yielded||index<due.length};
}
// Version 2 retention: an entry with an unresolved reference is never deleted, by age or by the cap. A pending entry
// still expires after 14 days (no more requests). Only entries whose references are all resolved (legacy entries
// included) follow the version 1 rules below.
function pruneRemovalLookupsV2(queue,now){
 let changed=false;const old=entry=>!(now-Date.parse(entry.enqueuedAt)<=REMOVAL_LOOKUP_KEEP_MS);
 for(const [id,entry] of Object.entries(queue.films)){
  if(entry.state==='pending'){if(old(entry)){queue.films[id]={...entry,state:'expired',nextAttemptAt:null,claim:null};changed=true;}continue;}
  if(!removalEntryResolved(entry))continue;
  if(entry.state!=='expired'&&old(entry)||entry.state==='expired'&&now-Date.parse(entry.enqueuedAt)>2*REMOVAL_LOOKUP_KEEP_MS){delete queue.films[id];changed=true;}
 }
 const finished=Object.keys(queue.films).filter(id=>queue.films[id].state!=='pending'&&removalEntryResolved(queue.films[id]));
 if(finished.length>REMOVAL_LOOKUP_CAP){for(const id of finished.sort((a,b)=>Date.parse(queue.films[a].enqueuedAt)-Date.parse(queue.films[b].enqueuedAt)).slice(0,finished.length-REMOVAL_LOOKUP_CAP))delete queue.films[id];changed=true;}
 return changed;
}
const pruneRemovalQueue=(queue,now)=>removalQueueV2(queue)?pruneRemovalLookupsV2(queue,now):pruneRemovalLookups(queue,now);
// A film still pending is never dropped: past 14 days it becomes `expired` (visible, no more requests); the cap and the
// 14-day retention apply to finished entries only.
function pruneRemovalLookups(queue,now){
 let changed=false;const old=entry=>!(now-Date.parse(entry.enqueuedAt)<=REMOVAL_LOOKUP_KEEP_MS);
 for(const [id,entry] of Object.entries(queue.films)){
  if(entry.state==='pending'){if(old(entry)){queue.films[id]={...entry,state:'expired',nextAttemptAt:null};changed=true;}continue;}
  if(entry.state!=='expired'&&old(entry)||entry.state==='expired'&&now-Date.parse(entry.enqueuedAt)>2*REMOVAL_LOOKUP_KEEP_MS){delete queue.films[id];changed=true;}
 }
 const finished=Object.keys(queue.films).filter(id=>queue.films[id].state!=='pending');
 if(finished.length>REMOVAL_LOOKUP_CAP){for(const id of finished.sort((a,b)=>Date.parse(queue.films[a].enqueuedAt)-Date.parse(queue.films[b].enqueuedAt)).slice(0,finished.length-REMOVAL_LOOKUP_CAP))delete queue.films[id];changed=true;}
 return changed;
}
function removalLookupOutcome(entry,result,error,at){
 const later=kind=>new Date(Date.parse(at)+REMOVAL_LOOKUP_RETRY_MS[kind]).toISOString(),last=entry.attempts>=REMOVAL_LOOKUP_MAX_ATTEMPTS;
 if(error){const code=/HTTP 403\b/.test(error)?'blocked':/HTTP 429\b/.test(error)?'rate_limited':'failed';return {...entry,state:last?'gave_up':'pending',lastResult:code,lastError:String(error).slice(0,120),nextAttemptAt:last?null:later(code)};}
 if(result.status==='saved'||result.status==='unchanged')return {...entry,state:'rated',rating:result.rating,lastResult:result.status,checkedAt:at,nextAttemptAt:null,lastError:null};
 if(result.status==='not_rated')return {...entry,state:last?'not_rated':'pending',lastResult:'not_rated',checkedAt:at,nextAttemptAt:last?null:later('not_rated'),lastError:null};
 return {...entry,state:result.status==='identity_conflict'?'conflict':'not_found',lastResult:result.status,checkedAt:at,nextAttemptAt:null,lastError:null};
}
const removalDue=(queue,now,limit)=>Object.entries(queue.films).filter(([,entry])=>entry.state==='pending'&&entry.attempts<REMOVAL_LOOKUP_MAX_ATTEMPTS&&Date.parse(entry.nextAttemptAt)<=now)
 .sort(([,a],[,b])=>Date.parse(a.enqueuedAt)-Date.parse(b.enqueuedAt)).slice(0,limit).map(([id])=>id);
const REMOVAL_QUEUE_EMPTY={schemaVersion:1,films:{}};
// The durable enqueue of the EPG commit under the separate pipeline (ADR 0060 decision 3): references only, no request.
// The retired binding is not read (ADR 0077). Idempotent: a replay of the same event adds nothing.
async function enqueueRemovalRefs(env,incoming,ref,now=Date.now()){
 const at=new Date(now).toISOString(),films=(Array.isArray(incoming)?incoming:[]).map(removalLookupFilm).filter(Boolean);
 let schemaVersion=null;
 await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{schemaVersion=q.schemaVersion;return applyRemovalEnqueue(q,films,ref,at)?q:null;});
 return {films:films.length,schemaVersion,at};
}
// A rated legacy entry (ADR 0060 decision 3, the version-1 shape `refs: []`) stored a confirmed rating and named no
// event. linkLegacyRemovalRefs attaches removal events of that exact film id without reopening the entry and without a
// Letterboxd request. One list page per call; the cursor lives on the queue (`legacyLink`) until that scan is done.
// An entry the scan does not match keeps `legacy` and `legacyLink.done`, so a later step does not list again. A match
// drops `legacy` once the scan is done and leaves the new references unresolved for settleRemovalRefs. A rating already
// on the entry is not replaced, and a film id that differs (another year, an alias) is not a match. A cleanup deletes
// only the scan this call read: the same ids and cursor, and only while those ids are still not candidates. A newer
// cursor stays. `advanced` is true only when this call's queue write commits, so a late step does not count another
// scan's page. The EPG commit does not call this.
const LEGACY_LINK_PAGE=20;
const removalRefOrder=(a,b)=>String(a.at||'')<String(b.at||'')?-1:String(a.at||'')>String(b.at||'')?1:a.eventKey<b.eventKey?-1:a.eventKey>b.eventKey?1:0;
const legacyLinkCandidate=entry=>!!entry&&entry.legacy===true&&entry.state==='rated'&&confirmedHalfStar(entry.rating)!=null&&entry.legacyLink?.done!==true;
const legacyLinkCandidates=queue=>Object.entries(queue?.films||{}).filter(([,entry])=>legacyLinkCandidate(entry));
function attachLegacyRef(queue,id,ref){
 const entry=queue.films[id];if(!legacyLinkCandidate(entry))return false;
 const refs=Array.isArray(entry.refs)?entry.refs:[];if(refs.some(item=>item.eventKey===ref.eventKey))return false;
 const next=[...refs,ref];
 if(next.length>REMOVAL_LOOKUP_REFS_MAX){
  const resolved=next.filter(item=>item.resolved===true).sort(removalRefOrder),victim=(resolved.length?resolved:[...next].sort(removalRefOrder))[0];
  next.splice(next.indexOf(victim),1);queue.droppedRefs=(queue.droppedRefs||0)+1;
 }
 queue.films[id]={...entry,refs:next};return true;
}
async function linkLegacyRemovalRefs(env,{limit=LEGACY_LINK_PAGE,now=Date.now()}={}){
 const at=new Date(now).toISOString(),summary={listed:0,linked:0,more:false,done:false,skipped:true,advanced:false,scanning:false};
 // AIR-720 (ADR 0240 decision 10): this scan lists `events/items/` and exists only for the legacy journal. After the switch the R2 journal is never read at runtime, so it does nothing; open candidates must have
 // their disposition in the C2 plan BEFORE the switch (docs/runbooks/events-c2-path-matrix.md), not be scanned from R2 afterwards.
 if(await eventsRouteOf(env)!=='legacy')return summary;
 const stored=await loadJSON(env,REMOVAL_LOOKUP_KEY);
 if(!removalQueueV2(stored))return summary;
 const open=legacyLinkCandidates(stored),scan=stored.legacyLink&&Array.isArray(stored.legacyLink.ids)?stored.legacyLink:null;
 if(!scan&&!open.length)return summary;
 summary.skipped=false;
 if(scan&&!scan.ids.some(id=>legacyLinkCandidate(stored.films[id]))){
  let cleared=false;
  const saved=await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{
   cleared=false;
   const current=q.legacyLink&&Array.isArray(q.legacyLink.ids)?q.legacyLink:null;
   if(!current||JSON.stringify(current.ids)!==JSON.stringify(scan.ids)||(current.cursor||null)!==(scan.cursor||null))return null;
   if(current.ids.some(id=>legacyLinkCandidate((q.films||{})[id])))return null;
   delete q.legacyLink;cleared=true;return q;
  });
  summary.advanced=cleared;summary.scanning=!!saved.legacyLink;
  summary.more=summary.scanning||legacyLinkCandidates(saved).length>0;summary.done=!summary.more;return summary;
 }
 if(typeof env.BUCKET.list!=='function')return summary;
 const scanIds=scan?scan.ids:open.map(([id])=>id).sort(),cursor=scan?.cursor||null,wanted=new Set(scanIds);
 const page=await env.BUCKET.list({prefix:'events/items/',limit,...(cursor?{cursor}:{})});
 const objects=page?.objects||[];summary.listed=objects.length;const matches=[];
 for(const item of objects){
  if(!REMOVAL_EVENT_KEY.test(item.key))continue;
  const event=await loadJSON(env,item.key);
  if(event?.type!=='watchlist'||!Array.isArray(event.removed))continue;
  const ref=removalRef({eventKey:item.key,at:event.at,sourceRunId:null});if(!ref)continue;
  const seen=new Set();
  for(const film of event.removed){const id=String(film?.id??'');if(!wanted.has(id)||seen.has(id))continue;seen.add(id);matches.push({id,ref});}
 }
 const truncated=page?.truncated===true&&typeof page.cursor==='string'&&page.cursor.length>0&&page.cursor!==cursor;
 let linked=0,committed=false;
 const saved=await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{
  linked=0;committed=false;if(!removalQueueV2(q))return null;
  const current=q.legacyLink&&Array.isArray(q.legacyLink.ids)?q.legacyLink:null;
  const starting=!current&&!cursor,same=!!current&&JSON.stringify(current.ids)===JSON.stringify(scanIds)&&(current.cursor||null)===(cursor||null);
  if(!starting&&!same)return null;
  let changed=false;
  for(const match of matches)if(attachLegacyRef(q,match.id,match.ref)){linked++;changed=true;}
  if(!truncated){
   for(const id of scanIds){
    const entry=q.films[id];if(!entry||entry.legacy!==true||entry.legacyLink?.done===true||entry.state!=='rated'||confirmedHalfStar(entry.rating)==null)continue;
    const updated={...entry,legacyLink:{done:true,at,matched:(entry.refs||[]).length}};
    if((updated.refs||[]).length)delete updated.legacy;
    if(updated.legacy!==entry.legacy||entry.legacyLink?.done!==true){q.films[id]=updated;changed=true;}
   }
   if(q.legacyLink){delete q.legacyLink;changed=true;}
  }else{q.legacyLink={ids:scanIds,cursor:page.cursor,startedAt:current?.startedAt||at};changed=true;}
  if(!changed)return null;
  committed=true;return q;
 });
 summary.linked=linked;summary.scanning=!!saved.legacyLink;
 summary.more=summary.scanning||legacyLinkCandidates(saved).length>0;summary.done=!summary.more;
 summary.advanced=committed;
 return summary;
}
// Rated version 2 entries with unresolved references: the rating is written to each referenced removal event with the
// writeEvent compare-and-swap and merge, and the reference is marked resolved only once the stored event lists the film
// as removed with a confirmed rating. A kill between the two repeats the idempotent event write. Every attempt stamps
// the reference's `checkedAt`; one that cannot be resolved keeps `issue`: `event_missing` (the event is not stored,
// e.g. a commit that never wrote it), `film_not_in_event` or `event_unrated`. Work is taken least recently checked
// first, so references that never resolve cannot starve later ones; `checkedBefore` skips references already checked
// since that time (one ratings run visits each reference once).
const REMOVAL_REF_ISSUES=['event_missing','film_not_in_event','event_unrated','event_identity'];
function removalPublicationStamp(value){
 const text=String(value??'');
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text))return text;
 if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text))return text.slice(0,19)+'.000Z';
 return null;
}
async function settleRemovalRefs(env,{ids=null,limit=20,now=Date.now(),checkedBefore=null,onPlan=null}={}){
 const at=new Date(now).toISOString(),summary={written:0,resolved:0,waiting:0,mismatched:0,left:0};
 const queue=await loadJSON(env,REMOVAL_LOOKUP_KEY);
 if(!removalQueueV2(queue))return summary;
 const work=[];
 for(const [id,entry] of Object.entries(queue.films)){
  if(ids&&!ids.includes(id)||entry.state!=='rated'||confirmedHalfStar(entry.rating)==null)continue;
  for(const ref of entry.refs||[])if(ref.resolved!==true&&!(checkedBefore&&ref.checkedAt&&ref.checkedAt>=checkedBefore))work.push({id,eventKey:ref.eventKey,checkedAt:ref.checkedAt||'',rating:entry.rating,observedAt:entry.checkedAt||null,sourceRunId:ref.sourceRunId||null});
 }
 work.sort((a,b)=>a.checkedAt<b.checkedAt?-1:a.checkedAt>b.checkedAt?1:a.id<b.id?-1:a.id>b.id?1:a.eventKey<b.eventKey?-1:a.eventKey>b.eventKey?1:0);
 summary.left=Math.max(0,work.length-limit);
 // ADR 0246 G5: after a recorded Stage C flip, Personal does not copy ratings onto Events (D1 settleRemovalRefD1 or R2 withRemovalRatings/writeEvent).
 if(await eventRatingPatchesRetired(env))return summary;
 // AIR-393: the references this call is about to settle are handed to the caller first, so a kill after a settlement can still be recovered from a stored intent.
 if(onPlan&&work.length)await onPlan(work.slice(0,limit).map(item=>({id:item.id,eventKey:item.eventKey,rating:item.rating})));
 // AIR-720: the route of this settlement pass from the single marker. `d1` resolves each reference through the delivered D1 form (alias or deterministic key -> canonical Event -> one checked revision); an
 // unreadable marker settles nothing (every reference keeps its state and is visited by the next ratings step); `legacy` is the unchanged R2 pass below.
 const route=work.length?await eventsRouteOf(env):'legacy';
 if(route==='unavailable')return summary;
 for(const item of work.slice(0,limit)){
  if(route==='d1'&&typeof EventReferenceD1!=='undefined'){
   let issue=null;
   try{
    const settled=await EventReferenceD1.settleRemovalRefD1(env,{eventKey:item.eventKey,filmId:item.id,rating:item.rating,observedAt:item.observedAt,sourceRunId:item.sourceRunId});
    issue=settled.issue||null;
    if(!issue&&settled.outcome&&settled.outcome!=='kept'&&settled.outcome!=='replayed')summary.written++;
   }catch(error){if(error?.code==='event_authority_unavailable'||error?.code==='event_authority_legacy')return summary;issue='event_missing';}
   await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{
    const ref=removalQueueV2(q)?(q.films[item.id]?.refs||[]).find(value=>value.eventKey===item.eventKey):null;
    if(!ref||ref.resolved===true)return null;
    ref.checkedAt=at;if(issue)ref.issue=issue;else{ref.resolved=true;delete ref.issue;}
    return q;
   });
   if(!issue)summary.resolved++;else if(issue==='event_missing')summary.waiting++;else summary.mismatched++;
   continue;
  }
  let event=await loadJSON(env,item.eventKey),issue=null;
  const expected=removalExpectedIdentity(item.eventKey);
  if(!event)issue='event_missing';
  else if(expected&&!sameRemovalIdentity(event,expected)){issue='event_identity';try{console.log(JSON.stringify({event:'removal_event_identity',family:item.eventKey.startsWith('events/pub/')?'pub':'items'}));}catch{}}
  else{
   const row=expected?await publicationRowForRemoval(env,expected.id):null;
   if(row?.unreadable)issue='event_missing';
   else if(row&&(String(row.type)!==expected.type||String(row.payload_key)!==item.eventKey)){issue='event_identity';try{console.log(JSON.stringify({event:'removal_event_identity',family:'pub'}));}catch{}}
   else{
    const next=withRemovalRatings(event,{[item.id]:item.rating},item.observedAt);
    if(next){
     try{event=await writeEvent(env,next,item.eventKey,expected);summary.written++;}
     catch(error){
      if(error?.code==='event_missing')issue='event_missing';
      else if(error?.code==='event_identity'||error?.code==='event_publication_identity'){issue='event_identity';try{console.log(JSON.stringify({event:'removal_event_identity',family:item.eventKey.startsWith('events/pub/')?'pub':'items'}));}catch{}}
      else throw error;
     }
    }else if(String(item.eventKey).startsWith('events/pub/')){
     const occurred=removalPublicationStamp(event?.at);
     if(Number(event?.pub)!==2||!occurred||(row&&row.occurred_at!==occurred)){issue='event_identity';try{console.log(JSON.stringify({event:'removal_event_identity',family:'pub'}));}catch{}}
     else if(!row){
      try{await finishPublication(env,event);}
      catch(error){
       if(error?.code==='event_publication_identity'||error?.code==='event_identity'){issue='event_identity';try{console.log(JSON.stringify({event:'removal_event_identity',family:'pub'}));}catch{}}
       else issue='event_missing';
      }
     }
    }else if(Number(event?.pub)===2){issue='event_identity';try{console.log(JSON.stringify({event:'removal_event_identity',family:'items'}));}catch{}}
    if(!issue){
     const film=(event?.type==='watchlist'&&Array.isArray(event.removed)?event.removed:[]).find(value=>String(value?.id)===item.id);
     issue=!film?'film_not_in_event':removalRating(film)?null:'event_unrated';
    }
   }
  }
  await mergeStoredJSON(env,REMOVAL_LOOKUP_KEY,REMOVAL_QUEUE_EMPTY,q=>{
   const ref=removalQueueV2(q)?(q.films[item.id]?.refs||[]).find(value=>value.eventKey===item.eventKey):null;
   if(!ref||ref.resolved===true)return null;
   ref.checkedAt=at;if(issue)ref.issue=issue;else{ref.resolved=true;delete ref.issue;}
   return q;
  });
  if(!issue)summary.resolved++;else if(issue==='event_missing')summary.waiting++;else summary.mismatched++;
 }
 return summary;
}
async function freezeDiagnosticSnapshot(env){
 const existing=await loadJSON(env,diagnosticSnapshotKey);if(existing)return {snapshot:existing,created:false};
 const [programme,index,profile]=await Promise.all([loadJSON(env,'programme.json'),readViewIndex(env),loadJSON(env,profileKey)]);
 if(!programme?.films?.length)return {error:'No programme snapshot'};
 const unique=eligibleEnrichmentFilms(programme),states=await withFilmStates(env,read=>Promise.all(unique.map(f=>read.state(f.id))));
 const actuals=(await actualJsonRetired(env))?unique.map(()=>null):await Promise.all(unique.map(f=>loadJSON(env,filmKey(f.id)+'actual.json')));
 const films=[];
 for(let i=0;i<unique.length;i++){
  const film=unique[i];
  let actualAtFreeze=index[String(film.id)]?.actualRating??null,ratingDisposition=null;
  if(typeof PersonalConsumerRoute!=='undefined'&&typeof PersonalConsumerRoute.freezePersonalRoute==='function'){
   const routed=await PersonalConsumerRoute.freezePersonalRoute(env,film.id);
   if(routed.state==='unavailable')return {error:'personal_unavailable'};
   if(routed.state==='ok'){actualAtFreeze=routed.actualAtFreeze;ratingDisposition=routed.disposition?.disposition||null;}
  }
  films.push({filmId:String(film.id),title:film.title,original:film.original,year:film.year,genres:film.genres||[],runtime:film.runtime??null,letterboxdUri:film.url,actualAtFreeze,actualRecord:actuals[i]||null,prediction:states[i].predictions?.current||null,fingerprint:states[i].fingerprint||null,...(ratingDisposition?{ratingDisposition}:{})});
 }
 const snapshot={schemaVersion:1,frozenAt:new Date().toISOString(),programmeRunId:programme.runId,programmeUpdatedAt:programme.updatedAt,profileVersion:profile?.version??null,profileHash:profile?.profileHash??null,films};
 await saveJSON(env,diagnosticSnapshotKey,snapshot);return {snapshot,created:true};
}
function accuracyMetrics(candidates){
 const n=candidates.length,mean=key=>n?candidates.reduce((sum,x)=>sum+x[key],0)/n:null;
 const calibration=n>=30?{brier:candidates.reduce((sum,x)=>sum+(x.probability4Plus-Number(x.actual4Plus))**2,0)/n,bins:[0,.2,.4,.6,.8].map((lower,i)=>{const upper=lower+.2,items=candidates.filter(x=>x.probability4Plus>=lower&&(i===4?x.probability4Plus<=1:x.probability4Plus<upper));return {from:lower,to:upper,count:items.length,meanPrediction:items.length?items.reduce((sum,x)=>sum+x.probability4Plus,0)/items.length:null,observed4Plus:items.length?items.filter(x=>x.actual4Plus).length/items.length:null};})}:null;
 const tp=candidates.filter(x=>x.predicted4Plus&&x.actual4Plus).length,fp=candidates.filter(x=>x.predicted4Plus&&!x.actual4Plus).length,tn=candidates.filter(x=>!x.predicted4Plus&&!x.actual4Plus).length,fn=candidates.filter(x=>!x.predicted4Plus&&x.actual4Plus).length;
 return {n,exactHits:candidates.filter(x=>x.exactHit).length,exactHitRate:n?candidates.filter(x=>x.exactHit).length/n:null,MAE:mean('absoluteError'),bias:mean('signedError'),classification4Plus:{threshold:.5,tp,fp,tn,fn,correct:tp+tn,accuracy:n?(tp+tn)/n:null,precision:tp+fp?tp/(tp+fp):null,recall:tp+fn?tp/(tp+fn):null},calibration};
}
function prospectiveAccuracy(snapshot,observations){
 const candidates=[],historicalPreSnapshot=[],excluded=[];
 for(const film of snapshot.films){
  const prediction=film.prediction;if(!prediction?.generatedAt)continue;
  const events=(observations||[]).filter(o=>o.filmId===film.filmId&&o.before===null&&Number.isFinite(o.after)&&Date.parse(o.observedAt)>Date.parse(prediction.generatedAt)).sort((a,b)=>a.observedAt.localeCompare(b.observedAt));
  if(film.ratingDisposition==='unknown'){excluded.push({filmId:film.filmId,title:film.title,reason:'unknown_at_freeze',actualRating:film.actualAtFreeze,actualRecordAt:film.actualRecord?.updatedAt??null});continue;}
  if(film.actualAtFreeze!==null){excluded.push({filmId:film.filmId,title:film.title,reason:'rated_at_freeze',actualRating:film.actualAtFreeze,actualRecordAt:film.actualRecord?.updatedAt??null});continue;}
  if(events.length){const o=events[0],error=o.after-prediction.predictedRating,predicted4Plus=prediction.probability4Plus>=.5,actual4Plus=o.after>=4;
   const historical=Date.parse(prediction.generatedAt)<Date.parse(snapshot.frozenAt)&&o.predictionImmutableSinceGeneratedAt!==true;
   const row={filmId:film.filmId,title:film.title,year:film.year,predictedRating:prediction.predictedRating,probability4Plus:prediction.probability4Plus,generatedAt:prediction.generatedAt,snapshotFrozenAt:snapshot.frozenAt,actualRating:o.after,firstSeenActualAt:o.observedAt,observedAt:o.observedAt,error,absoluteError:Math.abs(error),signedError:error,exactHit:error===0,predicted4Plus,actual4Plus,classification4Plus:predicted4Plus?(actual4Plus?'true_positive':'false_positive'):(actual4Plus?'false_negative':'true_negative'),eligibility:historical?'historical_pre_snapshot':'prospective',source:o.source||null};
   (historical?historicalPreSnapshot:candidates).push(row);}
 }
 return {snapshotFrozenAt:snapshot.frozenAt,observations:candidates,historicalPreSnapshot,excludedRatedAtFreeze:excluded.length,metrics:accuracyMetrics(candidates),historicalMetrics:accuracyMetrics(historicalPreSnapshot)};
}
async function ratingsBackfill(env,body){
 if(!Number.isInteger(body.cursor)||body.cursor<0||!Number.isInteger(body.batchSize)||body.batchSize<1||body.batchSize>10)return json({error:'Invalid cursor or batchSize'},400);
 const report=await loadJSON(env,'programme.json');if(!report?.runId||!Array.isArray(report.films))return json({error:'No published programme'},409);if(body.programmeRunId&&body.programmeRunId!==report.runId)return json({error:'Programme changed; restart backfill'},409);
 const films=[...new Map(report.films.map(f=>[String(f.id),f])).values()].sort((a,b)=>String(a.id).localeCompare(String(b.id),'en'));const selected=films.slice(body.cursor,body.cursor+body.batchSize),results=[];
 for(const film of selected){try{results.push(await refreshPersonalRating(env,film));}catch(e){results.push({filmId:String(film.id),error:String(e.message).slice(0,200)});}}
 return json({programmeRunId:report.runId,total:films.length,cursor:body.cursor,nextCursor:body.cursor+selected.length,done:body.cursor+selected.length>=films.length,results});
}
function eligibleEnrichmentFilms(report){const ids=new Set();return (report.films||[]).filter(f=>{const id=String(f.id);if(!/^[a-zA-Z0-9_-]{1,80}$/.test(id)||ids.has(id))return false;ids.add(id);return true;}).sort((a,b)=>String(a.id).localeCompare(String(b.id),'en'));}
function policyExcludedEnrichmentFilm(film){
 return typeof policyExcludedPresentedFilm==='function'?policyExcludedPresentedFilm(film):false;
}
function allEnrichmentFilms(report,catalog){const watchlist=eligibleEnrichmentFilms(report),seen=new Set(),films=[];for(const film of [...watchlist,...Object.values(catalog||{}).sort((a,b)=>String(a.id).localeCompare(String(b.id),'en'))]){if(policyExcludedEnrichmentFilm(film))continue;const identity=film.tmdbId?'tmdb:'+String(film.tmdbId):'legacy:'+String(film.id);if(seen.has(identity))continue;seen.add(identity);films.push(film);}return films.sort((a,b)=>String(a.id).localeCompare(String(b.id),'en'));}
function modelMetadata(film){return {id:String(film.id),letterboxdUri:film.url?.startsWith('https://letterboxd.com/')?film.url:null,tmdbUri:film.tmdbId?'https://www.themoviedb.org/movie/'+film.tmdbId:null,title:film.title,original:film.original,year:film.year,genres:film.genres,synopsis:film.synopsis,directors:film.directors,actors:film.actors,runtime:film.runtime||null};}
// nextCatchUpAt() is the Worker's own earliest-retry gate for discovery `wait`: the next whole UTC hour. It throttles
// a new chunk series to one per clock hour. It is not a ChatGPT Scheduled Task time: the Worker does not store or
// derive the external Predictions registry recurrence (see docs/reference/scheduled-tasks.md).
const nextCatchUpAt=()=>new Date(Math.floor(Date.now()/3600000+1)*3600000).toISOString();
// Prediction wire fields keep the names for compatibility. Both are null: the Worker does not know the next
// external Task invocation. Discovery `wait` uses its own nextCatchUpAt as the gate; these names are not that gate.
const scheduledRunFields=()=>({nextCatchUpAt:null,nextScheduledRunAt:null});
// A paused exhausted chunk_budget is not "running" merely because its checkpoint is younger than 48 hours.
// After the discovery gate it stays waiting for two hours plus this slack. That duration is the Worker's own
// stall detector for the Cloudflare Discovery Workflow; it is not two ChatGPT Task slots. A live resolver lease
// is running on its own and is not part of the slack. Exactly at the end the state stays waiting. This clock
// does not read the task registry or any usage account, and millisecond addition is independent of DST.
const RESOLVER_PROGRESS_EPOCHS=2;
const RESOLVER_PROGRESS_SLACK_MS=45*60*1000;
function resolverProgressGraceEnd(gateMs){
 if(!Number.isFinite(gateMs))return null;
 const end=gateMs+RESOLVER_PROGRESS_EPOCHS*3600000+RESOLVER_PROGRESS_SLACK_MS;
 return Number.isFinite(end)?end:null;
}
// The profile rule (ADR-0031) is always selective: the shared evaluator keeps a prediction that no published, owner-approved
// change impact reaches, and an unknown or unapproved change fails closed (stale). No variable selects it: the former
// PREDICTION_PROFILE_COMPATIBILITY switch is retired (ADR 0044) and a stale binding is inert. The strict outcome is still
// counted beside it in the queue's diagnostic block.
const PREDICTION_PROFILE_MODE='selective';
// SHA-256 of every lineage link's declaration, computed once, so the pure evaluator can re-check each approval.
async function profileLineageDigests(profile){
 const digests=new Map();
 for(const link of Array.isArray(profile?.lineage)?profile.lineage:[]){const text=profileDeclarationText(link?.changeImpact,{version:link?.version,profileHash:link?.profileHash});if(text&&!digests.has(text))digests.set(text,await profileDeclarationHash(text));}
 return text=>digests.get(text)??null;
}
// One freshness rule per request (ADR-0031 section 5): every consumer judges a stored prediction with the same profile
// snapshot. The profile rule is the shared evaluator, with features from the full fingerprint (state) or from the index's
// impact facet (indexed), and the film's stored genres.
// The fingerprint transition evaluator's inputs (ADR-0035): the code's target versions, the registry and the digests of its
// declarations. The registry is a code constant, so its digests are computed once per isolate.
const fingerprintTarget=()=>({fingerprintSchemaVersion:FINGERPRINT_SCHEMA_VERSION,fingerprintPromptVersion:FINGERPRINT_PROMPT_VERSION,predictionPromptVersion:PREDICTION_PROMPT_VERSION});
let fingerprintRegistryDigestsPromise=null;
function fingerprintRegistryDigests(){
 return fingerprintRegistryDigestsPromise||=(async()=>{
  const digests=new Map();
  for(const transition of FINGERPRINT_TRANSITIONS){try{const text=fingerprintTransitionDeclarationText(transition);if(!digests.has(text))digests.set(text,await profileDeclarationHash(text));}catch{}}
  const registry=await profileDeclarationHash(JSON.stringify(canonical(FINGERPRINT_TRANSITIONS)));
  return {lookup:text=>digests.get(text)??null,registry};
 })();
}
const fingerprintEvaluatorOptions=digest=>({vocabulary:FINGERPRINT_SCHEMA_BASE,digest});
// The fingerprint record the evaluator judges, from the view index's impact facet. Without a facet bound to the entry's hash
// the record is unknown to the evaluator and fails closed.
function indexedFingerprintRecord(item){
 const impact=item?.impactFeatures;
 if(!item?.fingerprintHash||!impact||impact.fingerprintHash!==item.fingerprintHash)return null;
 return {fingerprintHash:impact.fingerprintHash,fingerprintSchemaVersion:impact.fingerprintSchemaVersion,fingerprintPromptVersion:impact.fingerprintPromptVersion??1,invalidatedAt:impact.invalidatedAt||null,plotMechanics:impact.plotMechanics??undefined,execution:impact.execution??undefined};
}
// AIR-477 (ADR 0165, Accepted). The owner-confirmed recovery intents, read at each call (one D1 batch of two SELECTs; there is no request
// cache since AIR-452 removed the request scope): a film's exact denied prediction (and fingerprint) version is not current for every
// consumer that names the film. An absent module, binding or migration 0024 is the empty overlay: the ordinary rule alone decides. An
// INSTALLED store that cannot be read (a fault, a partial table set) fails closed: the error reaches the caller, so no rebuild treats a
// recovery film as current and no queue write drops its retry record on that answer.
const NO_RECOVERY_OVERLAY=Object.freeze({ready:false,revision:null,size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,modeOf:()=>null,activeIds:()=>[],confirmedAtOf:()=>null});
async function predictionRecoveryOverlay(env){
 if(typeof PredictionRecoveryIntent==='undefined')return NO_RECOVERY_OVERLAY;
 const pin=await legacyPredictionRoute(env);
 const overlay=await PredictionRecoveryIntent.readOverlay(env,Date.now());
 await legacyPredictionRoute(env,pin);
 return overlay;
}
// AIR-921 (ADR 0245 P17e): a reader of the OLD Predictions authority that has no `film_id` branch of its own (the whole legacy view index, the legacy recovery overlay) reads only while the ONE route
// seam (src/film-prediction-wiring.js) answers `legacy`, observed before the read and unchanged after it. Any other route (P11's `film_id`), an unreadable or invalid route, or a route that moved
// during the read refuses with a typed code: never an answer of the wrong authority, never a fallback. Without the bundle's wiring (an offline world) there is no seam and nothing changes.
function predictionRouteRefusal(code){const error=new Error(code);error.code=code;return error;}
async function legacyPredictionRoute(env,pin=null){
 if(typeof PredictionWiring==='undefined')return null;
 const route=await PredictionWiring.route(env);
 if(route.problem)throw predictionRouteRefusal('prediction_route_unreadable');
 if(route.route!=='legacy')throw predictionRouteRefusal('prediction_legacy_route_closed');
 if(pin&&route.token!==pin.token)throw predictionRouteRefusal('prediction_view_route_moved');
 return route;
}
// AIR-921 (ADR 0245 P17e): the mood diagnostics under ONE pinned route. `legacy` folds the whole view index (unchanged); `film_id` folds the bounded canonical traversal (`readMoodPage`, each Film
// once, labels only from verified facts, unverified Films counted, never "no moods"). The route is read again after the fold; a moved route refuses.
async function moodDiagnosticsRead(env){
 if(typeof PredictionWiring==='undefined')return moodDiagnostics(await loadJSON(env,ENRICHMENT_KEY+'view-index.json'));
 const pin=await PredictionWiring.route(env);
 if(pin.problem)throw predictionRouteRefusal('prediction_route_unreadable');
 let result;
 if(pin.route==='legacy')result=moodDiagnostics(await loadJSON(env,ENRICHMENT_KEY+'view-index.json'));
 else if(pin.route==='film_id'){
  const repository=PredictionWiring.repositoryFor(env),proveSpelling=PredictionWiring.proveSpellingFor(env);
  result=await canonicalMoodDiagnostics(after=>repository.readMoodPage(after,undefined,{proveSpelling}));
 }else throw predictionRouteRefusal('prediction_route_unreadable');
 const closed=await PredictionWiring.route(env);
 if(closed.problem||closed.route!==pin.route||closed.token!==pin.token)throw predictionRouteRefusal('prediction_view_route_moved');
 return result;
}
// AIR-648: the ONE composition of the prediction domain's compatibility rule (ADR-0031 profile rule, ADR-0035 fingerprint and prompt transitions): the modes, the digest lookup of the registry's and of the profile lineage's
// approvals, the code registry and the target versions. The queue's freshness (below) and the Film readiness binding (src/film-readiness-binding.js) both take their verdict from here, so the readiness never owns a second
// copy of the rule. It reads no storage: it is the pure rule plus the isolate's registry digests.
async function predictionVerdictRule(profile){
 const mode=PREDICTION_PROFILE_MODE,fingerprintMode=PREDICTION_FINGERPRINT_MODE,digest=profile?await profileLineageDigests(profile):null;
 // The combined verdict checks two kinds of approval: the registry's declarations and the profile lineage's; one digest lookup serves both.
 const registry=await fingerprintRegistryDigests(),transitionOptions=fingerprintEvaluatorOptions(text=>registry.lookup(text)??digest?.(text)??null),modes={fingerprint:fingerprintMode,prompt:fingerprintMode,profile:mode};
 // One verdict covers the fingerprint, the prediction prompt and the profile, and it decides.
 const verdict=(prediction,fingerprint,genres)=>predictionTransitionCompatibility(prediction,fingerprint,{genres},profile,FINGERPRINT_TRANSITIONS,fingerprintTarget(),modes,transitionOptions);
 return {mode,fingerprintMode,registry,transitionOptions,modes,verdict};
}
// `options.recovery==='excluded'` (the addressed `film_id` diagnostics, AIR-918): the legacy recovery overlay is NOT read, so the verdict is the pure compatibility rule and says so (`recoveryExcluded`); recovery
// can only deny currency, never grant it, so a consumer may report a pure "not current" as final and a pure "current" only as compatible-with-recovery-unread.
async function predictionFreshness(env,profile,options={}){
 const excluded=options?.recovery==='excluded';
 const recovery=excluded?NO_RECOVERY_OVERLAY:await predictionRecoveryOverlay(env);
 return predictionFreshnessWith(recovery,profile,{excluded});
}
// AIR-919: the same rule over a recovery overlay the caller supplies. The `film_id` route of the view consumers passes the CANONICAL recovery facts of its scope (never the legacy overlay); the legacy
// path above passes the legacy overlay. A canonical overlay also answers `materiallyStale(key,prediction)` (the input-basis currency of ADR 0245 decision 7); the legacy overlay has none, so the legacy rule is unchanged. The rule itself (`predictionVerdictRule`) is the one pure composition, there is no second algorithm.
async function predictionFreshnessWith(recovery,profile,{excluded=false}={}){
 const {mode,fingerprintMode,registry,transitionOptions,modes,verdict}=await predictionVerdictRule(profile);
 const fingerprintVerdict=(fingerprint,genres)=>fingerprintCompatibility(fingerprint,{genres},FINGERPRINT_TRANSITIONS,fingerprintTarget(),fingerprintMode,transitionOptions);
 // `filmId` (optional) lets the recovery overlay deny that film's exact stored version; without it the ordinary rule alone answers.
 return {mode,fingerprintMode,needsGenres:true,...(excluded?{recoveryExcluded:true}:{}),registryDigest:registry.registry,target:fingerprintTarget(),recovery:{ready:recovery.ready,revision:recovery.revision,size:recovery.size},overlay:recovery,
  state:(prediction,fingerprint,genres,filmId)=>!!profile&&!!prediction&&!recovery.deniesPrediction(filmId,prediction)&&!recovery.materiallyStale?.(filmId,prediction)&&predictionCompatibilityFresh(verdict(prediction,fingerprint,genres)),
  indexed:(item,film)=>!!profile&&!!item?.prediction&&!recovery.deniesPrediction(film?.id==null?undefined:String(film.id),item.prediction)&&!recovery.materiallyStale?.(film?.id==null?undefined:String(film.id),item.prediction)&&predictionCompatibilityFresh(verdict(item.prediction,indexedFingerprintRecord(item),film?.genres)),
  // The evaluator's own verdict for an indexed item ({outcome:'current'|'compatible'|'stale',reason}); the film page shows its reason, it never re-derives one from a version number.
  verdictOf:(item,film)=>profile&&item?.prediction?verdict(item.prediction,indexedFingerprintRecord(item),film?.genres):null,
  // The stored fingerprint may be reused for a prediction when it is exact or compatible under the transition rule.
  fingerprintUsable:(fingerprint,genres,filmId)=>!recovery.deniesFingerprint(filmId,fingerprint)&&fingerprintCompatibilityFresh(fingerprintVerdict(fingerprint,genres)),
  work:(prediction,fingerprint,genres)=>verdict(prediction,fingerprint,genres),
  fingerprintVerdict:(fingerprint,genres)=>fingerprintVerdict(fingerprint,genres)};
}
const strictFreshness=profile=>({mode:'strict',fingerprintMode:'strict',needsGenres:false,registryDigest:null,target:fingerprintTarget(),state:(prediction,fingerprint)=>predictionCurrent(prediction,profile,fingerprint),indexed:item=>!!profile&&indexedPredictionCurrent(item,profile),verdictOf:()=>null,fingerprintUsable:fingerprint=>fingerprintCurrent(fingerprint),work:()=>null,fingerprintVerdict:()=>null});
function indexedPredictionCurrent(item,profile){const p=item?.prediction;return !!p&&p.tasteProfileVersion===profile.version&&p.tasteProfileHash===profile.profileHash&&p.fingerprintHash===item.fingerprintHash&&p.fingerprintSchemaVersion===FINGERPRINT_SCHEMA_VERSION&&p.predictionPromptVersion===PREDICTION_PROMPT_VERSION;}
const PREDICTION_MUTATION_LEASE=ENRICHMENT_KEY+'writer-lease.json';
// The zero-quota test of `adaptivePredictionBatch`, usable on an empty queue (which answers `empty` first).
function capacityExhausted(capacity={}){return (Number.isFinite(capacity?.remainingPercent)&&Math.max(0,Math.min(100,capacity.remainingPercent))===0)||capacity?.quotaAvailable===false;}
function adaptivePredictionBatch(queue,capacity={}){
 const hot=queue?.priorityCount||0,cold=queue?.coldRemaining??queue?.pending?.length??0,backlog=hot||cold;
 if(!backlog)return {batchSize:0,reason:'empty',usageKnown:Number.isFinite(capacity.remainingPercent)};
 const known=Number.isFinite(capacity.remainingPercent),remaining=known?Math.max(0,Math.min(100,capacity.remainingPercent)):null;
 if(remaining===0||capacity.quotaAvailable===false)return {batchSize:0,reason:'quota',usageKnown:known};
 let size=backlog<=4?backlog:backlog<=15?8:backlog<100?12:20;
 const usageCap=remaining===null?12:remaining<=10?4:remaining<=25?8:20;
 size=Math.min(size,usageCap);
 // Cold never consumes capacity while any hot prediction remains outstanding, including retry backoff.
 if(!hot)size=Math.min(size,5);
 return {batchSize:size,reason:known?'backlog_and_usage':'backlog_usage_unknown_conservative_cap_12',usageKnown:known,remainingPercent:remaining,};
}
function safePredictionReason(value){
 const text=String(value||'');if(['external_termination','retry_backoff','format_error_storm','model_unavailable','api_error','lease_lost','client_state_lost','manifest_unusable'].includes(text))return text;if(/quota|usage|limit/i.test(text))return 'quota';if(/time|deadline/i.test(text))return 'time_budget';if(/parse|json/i.test(text))return 'parse_error';if(/profile/i.test(text))return 'profile_changed';if(/lease|interrupt/i.test(text))return 'lease_expired';if(/storage|persist|checkpoint/i.test(text))return 'storage_error';if(/supersed|priority/i.test(text))return 'priority_changed';return text?'model_error':null;
}
const RUNNER_LEASE_KEY=ENRICHMENT_KEY+'runner-lease.json';
// AIR-588 (owner containment of 24 Nov 2026): 12 minutes, so a run that stops renewing after its start frees the runner before the next quarter-hour slot of the four Tasks
// (AIR-544 used the same value with five Tasks and was restored to 15 with them). A live lease is never re-dated: every expiry decision reads the stored `expiresAt`, so a lease
// written under 15 minutes keeps its expiry until its next write, which gives it 12.
const RUNNER_LEASE_TTL=12*60000;
// The answer of a refused acquire as it always was: without the holder's `heartbeatAt`, which the Worker keeps for its own age notes.
const leaseRefusalAnswer=answer=>{if(!answer||typeof answer!=='object')return answer;const {heartbeatAt,...rest}=answer;void heartbeatAt;return rest;};
// The age of a lease since its last write. Every acquire, renewal, gate and heartbeat write stamps `heartbeatAt`, which is exact whatever TTL wrote the lease (15 minutes before
// AIR-588's change, a 180 s claim or ready lease); a holder that carries only its expiry falls back to the expiry minus the current runner TTL.
function leaseAgeMs(holder,at=Date.now()){
 const beat=Date.parse(holder?.heartbeatAt||'');
 if(Number.isFinite(beat))return Math.round(at-beat);
 return Number.isFinite(holder?.expiresAt)?Math.round(at-(holder.expiresAt-RUNNER_LEASE_TTL)):NaN;
}
// ADR 0188: a keyed real start claims the runner lease before its heavy preflights. The claim is short and renewed at every stage boundary; it becomes the run's lease (same epoch) before the first persist side effect.
const START_CLAIM_TTL_MS=180000;
const INVOCATION_KEY_PATTERN=/^[A-Za-z0-9._:-]{16,128}$/;
// AIR-835 legacy boundary (exit condition: remove after one claim TTL plus the 4 minute Workflow timeout have passed since the first deploy of this code and the lease read shows no `prep` or `deferred` lease). A deferred
// preparation started by the previous version may still hold a short lease while this version deploys. Nothing creates such a lease any more and the Workflow entry is a tombstone, so it can only expire; until it does, the
// fields it carries survive a renewal, its short TTL is kept and a readback of it stays pending instead of serving a half-prepared run.
const READY_LEASE_TTL_MS=180000;
const leaseTtlOf=old=>old?.prep&&!old?.clientAckAt?READY_LEASE_TTL_MS:RUNNER_LEASE_TTL;
// A live legacy preparation is read-only until it expires: no renewal, heartbeat, hold, submit gate or complete may extend its expiry, clear `prep` or write for it, and no same-key join may serve it.
const legacyPreparationRefusal=(old,runId)=>({status:'busy',reason:'preparation_pending',code:'manifest_pending',runId,retryAfterMs:START_POLL_MS});
const START_POLL_MS=5000;
// ADR 0195 / AIR-573. The four standing Scheduled Tasks carry a fixed, non-secret `taskId` in their installed prompt (`task00`, `task15`, `task30`, `task45`). It is a logical owner label stored beside the run id
// and epoch of a run and its lease, never a security identity (Cloudflare Access and the JWT are unchanged) and never a replacement for the run id, the epoch or the compare-and-swap fencing.
const TASK_IDS=['task00','task15','task30','task45'];
const isTaskId=value=>typeof value==='string'&&TASK_IDS.includes(value);
const taskKeyHashOf=taskId=>contentHash({purpose:'iptv-batch-start-task',taskId});
// A run-scoped call must come from the owner label of its run: a run started by a Task is operated only by that Task (a caller without a label is refused too); a run without a label is operated only by a caller without one.
// A foreign or missing label is refused before any write and the answer never names the owner or carries a payload of the run.
const taskOwnerRefusal=(owner,caller,runId)=>{
 if(caller!==undefined&&!isTaskId(caller))return json({error:'Invalid taskId',code:'invalid_task_id'},400);
 // Presence must match and the values must be equal: a labelled run is operated only by its own label, and a run without a label (manual, keyless, keyed or deferred start) only by a caller without one, as before.
 // A Task can therefore neither operate nor read a label-free run, whatever runId and epoch it knows.
 if((owner??null)===(caller??null))return null;
 return json({error:'wrong_owner',code:'wrong_owner',reason:'wrong_owner',runId:isText(runId,100)?runId:null,...scheduledRunFields()},409);
};
// The correlation fields of a lease: they survive every renewal, heartbeat, gate write and conversion, and only a release drops them (ADR 0188 section 3).
const leaseCorrelation=old=>{const out={};if(old?.phase)out.phase=old.phase;if(old?.keyHash)out.keyHash=old.keyHash;if(old?.taskId)out.taskId=old.taskId;if(old?.argsHash)out.argsHash=old.argsHash;if(old?.clientSubmitAt)out.clientSubmitAt=old.clientSubmitAt;if(old?.deferred)out.deferred=true;if(old?.prep)out.prep=true;if(old?.clientAckAt)out.clientAckAt=old.clientAckAt;return out;};
// The lease value carries `epoch`, the ownership epoch of batch runner v2 (ADR 0122): set once when a run acquires or takes over the lease and kept by every
// renewal, heartbeat, checkpoint and release, so the next acquire increments it. It is never the CAS revision (the D1 row token or the object etag), which
// changes on every write and stays inside the Worker. A renewal that loses the compare-and-swap to another write of the same lease is read again and retried a
// bounded number of times; it becomes `lease_lost` only when the lease read afterwards names another holder, or has expired.
const RUNNER_LEASE_ATTEMPTS=3;
const previousEpochOf=lease=>Number.isInteger(lease?.epoch)&&lease.epoch>=0?lease.epoch:null;
async function runnerLease(env,runId,operation='renew',claim=null,expectEpoch=null){
 let epochSeen=null;
 for(let attempt=1;;attempt++){
  const head=typeof PredictionD1==='undefined'?null:await PredictionD1.openLease(env,RUNNER_LEASE_KEY),object=head?head.object:await env.BUCKET.get(RUNNER_LEASE_KEY),old=head?head.value:(object?await object.json():null),now=Date.now();
  // `heartbeatAt` (the holder's last write) is carried for the refusal's own age note only (leaseAgeMs) and stripped from every answer (leaseRefusalAnswer).
  if(operation==='acquire'&&old?.expiresAt>now)return {status:'already_running',runId:old.runId,expiresAt:old.expiresAt,...(typeof old.heartbeatAt==='string'?{heartbeatAt:old.heartbeatAt}:{})};
  if(operation!=='acquire'&&(!old||old.runId!==runId||old.expiresAt<=now))return {status:'lease_lost',runId:old?.runId||null};
  if(operation==='renew'&&old.prep)return legacyPreparationRefusal(old,runId);
  // A release that names its epoch never touches the lease of another epoch of the same run id.
  if(operation==='release'&&expectEpoch!==null&&previousEpochOf(old)!==expectEpoch)return {status:'lease_lost',runId:old?.runId||null,reason:'epoch'};
  const previousEpoch=previousEpochOf(old),epoch=operation==='acquire'?(previousEpoch??0)+1:previousEpoch;epochSeen=previousEpoch;
  const value={owner:runId,runId,heartbeatAt:new Date(now).toISOString(),expiresAt:operation==='release'?0:now+(operation==='acquire'&&claim?START_CLAIM_TTL_MS:RUNNER_LEASE_TTL),...(epoch!==null?{epoch}:{}),...(operation!=='acquire'&&old?.submitGate?{submitGate:old.submitGate}:{}),...(operation==='acquire'&&claim?{phase:'claim',keyHash:claim.keyHash,argsHash:claim.argsHash,...(claim.taskId?{taskId:claim.taskId}:{})}:operation==='renew'?{...leaseCorrelation(old),clientAckAt:new Date(now).toISOString()}:{})};
  const saved=head?await PredictionD1.writeLease(env,head,value):await env.BUCKET.put(RUNNER_LEASE_KEY,JSON.stringify(value),{onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
  if(saved===null){
   if(operation!=='acquire'&&attempt<RUNNER_LEASE_ATTEMPTS)continue;
   const current=await loadJSON(env,RUNNER_LEASE_KEY);
   if(operation==='acquire')return {status:'already_running',runId:current?.runId||null};
   // The lease is still this run's and alive: the compare-and-swap lost to another write of it (a heartbeat or a checkpoint of the same owner), which is not a loss of ownership.
   // The caller gets an explicit retryable answer, never `lease_lost`.
   if(current?.runId===runId&&current.expiresAt>Date.now()&&(previousEpochOf(current)===null||previousEpochOf(current)===epochSeen))return {status:'busy',reason:'lease_contention',runId};
   return {status:'lease_lost',runId:current?.runId||null};
  }
  return {status:'owned',...value,...(operation==='acquire'&&old?.runId&&old.expiresAt<=now?{recoveredRunId:old.runId}:{})};
 }
}
// ---- AIR-553 / ADR 0194 (Accepted): the batch_v2 auxiliary state (held stage, run sources, persisted manifest, event outbox) in D1, behind its OWN marker `prediction_aux_authority`. ----
// AIR-591 (retirement; ADR 0194, ADR 0196, ADR 0162): D1 is the ONLY store of the four families. There is no R2 arm: `auxAuthority` answers only while the marker `prediction_aux_authority` proves `d1` and throws a typed
// error in every other state (`prediction_aux_closed` for `closed`, `prediction_aux_unavailable` for marker r2, a missing or invalid marker, schema or table errors, a binding error, a domain marker that is not d1).
// The Events journal (`events/items/*`) and the deferred-start receipts stay R2 objects owned by their existing writers.
const WRITER_OWNER=Symbol.for('iptv.prediction.writerOwner');
// Worker modules never name the database binding; the auxiliary-state module owns it (tests/d1-adapter.mjs).
const auxDb=env=>PredictionAux.databaseOf(env);
// The fence class of an outbox write is explicit: the writer lease the caller holds (owner threaded from `predictionWriter`), else the target row's own state.
const auxFence=env=>({writer:env?.[WRITER_OWNER]||null,fence:env?.[WRITER_OWNER]?'writer':'target'});
async function auxAuthority(env){
 if(typeof PredictionD1==='undefined'||typeof PredictionAux==='undefined'){const error=new Error('prediction_aux_unavailable');error.code='prediction_aux_unavailable';error.detail='module_absent';throw error;}
 const base=await PredictionD1.readPredictionAuthority(env?.DB??null,env);
 if(base.mode!=='d1'){const error=new Error('prediction_aux_unavailable');error.code='prediction_aux_unavailable';error.detail='domain_not_d1';throw error;}
 return PredictionAux.requireAuxD1(auxDb(env),env,{version:base.version});
}
// The typed refusal of a route that needs the state before it starts: null while the marker proves d1; `closed` and any other state answer 503 with their own code. An unreadable marker throws as it does for every aux read.
async function auxRouteGate(env){
 if(typeof PredictionD1==='undefined'||typeof PredictionAux==='undefined')return null;
 // A domain that is not d1 is refused by the route's own typed answer (batch_runner_requires_d1, 404 for an unknown run); a step that would still reach the families throws prediction_aux_unavailable.
 if((await PredictionD1.readPredictionAuthority(env?.DB??null,env)).mode!=='d1')return null;
 try{await auxAuthority(env);return null;}
 catch(error){
  if(error?.code!=='prediction_aux_closed'&&error?.code!=='prediction_aux_unavailable')throw error;
  const closed=error.code==='prediction_aux_closed';
  return json({status:'blocked',error:closed?'The prediction auxiliary state is closed for a cutover':'The prediction auxiliary state is not available',code:error.code,reason:error.code,retryable:false},503,{'Retry-After':'60'});
 }
}
const AUX_SOURCE_KEY=/^enrichment\/sources\/([A-Za-z0-9_-]{1,100})\.json$/,AUX_MANIFEST_KEY=/^enrichment\/batch-manifest\/([A-Za-z0-9_-]{1,100})\.json$/;
const auxKeyKind=key=>typeof key!=='string'?null:key===ENRICHMENT_KEY+'batch-stage.json'?'stage':AUX_SOURCE_KEY.test(key)?'source':AUX_MANIFEST_KEY.test(key)?'manifest':null;
const auxGuardOf=env=>env?.[BATCH_COMMIT_GUARD]||null;
async function auxRouteRead(env,key){
 const kind=auxKeyKind(key);if(!kind)return {handled:false};
 const aux=await auxAuthority(env);
 if(kind==='stage'){const stage=await PredictionAux.readStage(auxDb(env));return {handled:true,value:{items:stage.items,updatedAt:stage.updatedAt}};}
 if(kind==='source'){const got=await PredictionAux.readSource(auxDb(env),AUX_SOURCE_KEY.exec(key)[1]);return {handled:true,value:got?got.value:null};}
 return {handled:true,value:await PredictionAux.readManifest(auxDb(env),AUX_MANIFEST_KEY.exec(key)[1])};
}
async function auxRouteWrite(env,key,value){
 const kind=auxKeyKind(key);if(!kind)return {handled:false};
 const aux=await auxAuthority(env);
 const options={guard:auxGuardOf(env),writer:env?.[WRITER_OWNER]||null};
 if(kind==='source')await PredictionAux.writeSource(auxDb(env),aux,AUX_SOURCE_KEY.exec(key)[1],value,{...options,create:options.guard?.create===true});
 else if(kind==='manifest')await PredictionAux.writeManifest(auxDb(env),aux,AUX_MANIFEST_KEY.exec(key)[1],value,options);
 else throw new Error('prediction_aux_stage_write_route');
 return {handled:true};
}
const auxJournalKey=event=>removalEventKey(event);
function admitAuxEvent(env,event){return event;}
// One delivery of an outbox row: the journal write (idempotent, keyed by the event id and the original `at`), then `delivered`, only after the journal answered. Three attempts, as before.
async function auxFlushRow(env,aux,row){
 if(!row)return false;
 if(row.compacted||row.state==='delivered'||row.state==='superseded')return true;
 // AIR-720 (ADR 0240 decision 5, Predictions): the delivery takes the route of the ONE Events authority marker. `d1` publishes through the delivered outbox adapter, whose settlement is the same
 // batch as the Event (a lost reply is a proven replay); an unreadable marker delivers nothing and the row stays pending, never a legacy default. `legacy` is the leftover R2 loop below
 // (its writeEvent takes the fresh marker precheck). AIR-803 keep: owed work is the outbox `pending` marker (`state`, `attempts`, `since`, `settled_at`), not absence of `event_record`.
 // The three attempts and the caller's failure accounting are the same on both routes.
 let route='legacy';
 if(typeof EventAuthority!=='undefined'&&typeof PredictionEventVisibilityD1!=='undefined'){
  try{route=EventAuthority.eventRoute(await EventAuthority.readEventAuthority(env));}catch{return false;}
 }
 if(route==='d1'){
  for(let attempt=0;attempt<3;attempt++){
   try{if(attempt)aux=await auxAuthority(env);const out=await PredictionEventVisibilityD1.publishOutboxRow(env,aux,row,auxFence(env));if(['published','confirmed','already_delivered','superseded','compacted'].includes(out?.outcome))return true;if(out?.outcome==='held'||out?.outcome==='absent')return false;}catch{/* tried again */}
  }
  return false;
 }
 for(let attempt=0;attempt<3;attempt++){
  try{if(attempt)aux=await auxAuthority(env);const event=row.event,key=removalEventKey(event);if(row.journalKey&&key&&row.journalKey!==key){const error=new Error('event_publication_identity');error.code='event_publication_identity';throw error;}await writeEvent(env,event);await PredictionAux.settleOutbox(auxDb(env),aux,row.eventKey,'delivered',auxFence(env));return true;}catch{/* tried again */}
 }
 return false;
}
async function auxPark(env,aux,kind,identity,event,runId){
 const out=await PredictionAux.admitOutbox(auxDb(env),aux,{kind,identity,event:admitAuxEvent(env,event),journalKey:auxJournalKey(admitAuxEvent(env,event)),runId,...auxFence(env)});
 return out.row;
}
// The legacy record shape of a stop row (`{event, delivered, superseded}`): a settled row whose payload was compacted never rebuilds an Event, the run keeps its own.
const auxStopRecord=(row,run)=>row?{event:row.event||run?.event||null,delivered:row.state==='delivered'||row.state==='superseded',superseded:row.state==='superseded',row}:null;
// `outboxOnly` (the `film_id` route): every run record and its outbox row commit in one batch there, so a pending row is only published as it is stored. The legacy parking of the latest run's Event and
// the legacy stop recorder (which settles into the retired queue and rewrites the run record) are never run for it.
async function auxDeliverPending(env,aux,now=Date.now(),{outboxOnly=false,limit=PredictionAux.AUX_LIMITS.drainLimit}={}){
 const report={checked:0,delivered:0,failed:0,quarantined:0};
 try{
  const latest=outboxOnly?null:await loadJSON(env,ENRICHMENT_KEY+'latest-run.json');
  // A batch_v2 stop whose record was never parked (the process ended between the run record and the park) is admitted from the run's own event; an existing identity is a no-op.
  if(isBatchV2Run(latest)&&isText(latest?.runId,100)&&latest.event&&['complete','partial'].includes(latest.status)&&!runHasNoNews(latest))await auxPark(env,aux,'stop',latest.runId,latest.event,latest.runId);
  const snapshot=await PredictionAux.drainSnapshot(auxDb(env),{runId:isText(latest?.runId,100)?latest.runId:null,limit});
  for(const row of snapshot.pending){
   report.checked++;let result='failed';
   try{
    if(!outboxOnly&&row.kind==='stop'&&row.event&&row.event.keyScheme!=='film_id'&&!(row.event.presentation===BATCH_V2_SKIPPED||row.event.stage==='complete')){const stop=await recordRunStop(env,row.event.runId,row.event.reason,{outbox:true});result=stop.status==='superseded'||stop.eventPending===false?'delivered':'failed';}
    else result=await auxFlushRow(env,aux,row)?'delivered':'failed';
   }catch{}
   if(result==='delivered')report.delivered++;
   else{report.failed++;try{if(await PredictionAux.failOutbox(auxDb(env),aux,row,auxFence(env))==='quarantined')report.quarantined++;}catch{/* the next start counts it */}}
  }
  if(snapshot.compactable.length){try{await PredictionAux.compactSettled(auxDb(env),aux,{keys:snapshot.compactable.slice(0,limit)});}catch{/* compaction is retried by the next start; it never blocks a delivery */}}
 }catch{report.failed++;}
 if(report.checked||report.failed||report.quarantined)logEventOutbox(report);
 return report;
}
// AIR-1108: a repeated identical skip is not news. The identity names the episode, not the request, so the create-only outbox keeps the first refusal and every repeat is a replay of it:
// `already_running` is one episode per blocking run; `catalog_held` one per cause since the last started run (`latest-run`, which no refusal writes). Unknown (null) falls back to one per request.
async function skippedEpisodeIdentity(env,{holder,reason,cause}){
 try{
  if(reason!=='catalog_held')return isText(holder?.runId,60)&&SAFE_LOG_ID.test(holder.runId)?'running-'+holder.runId:null;
  const last=(await loadJSON(env,ENRICHMENT_KEY+'latest-run.json'))?.runId;
  return 'held-'+(CATALOG_HELD_CODES.includes(cause)?cause:'unknown')+'-'+(isText(last,40)&&SAFE_LOG_ID.test(last)?last:'none');
 // A held episode whose anchor cannot be read is not recorded (false): a per-request id would repeat an already announced cause. The next readable refusal records it.
 }catch{return reason==='catalog_held'?false:null;}
}
async function auxRecordSkipped(env,aux,{requestId,body,holder,reason,cause}){
 try{
  const id=safeRequestId(requestId)||crypto.randomUUID();
  const episode=await skippedEpisodeIdentity(env,{holder,reason,cause});
  if(episode===false)return false;
  const identity=episode||id;
  const event={...skippedStartEvent({requestId:id,body,holder,reason,cause,at:new Date().toISOString()}),id:'enrichment-skipped-'+identity};
  // A repeat of the episode writes nothing: an admission moves the aux generation even when the row exists, under the holder's own writes.
  let row=await PredictionAux.readOutboxRow(auxDb(env),PredictionAux.outboxKey('skipped',identity));
  if(!row){
   const out=await PredictionAux.admitOutbox(auxDb(env),aux,{kind:'skipped',identity,event:admitAuxEvent(env,event),journalKey:auxJournalKey(admitAuxEvent(env,event)),fence:'target'});
   if(out.refused==='cap'){logEventOutbox({skippedCapRefused:1});return false;}
   row=out.row;
  }
  // the admission moved the aux generation (while the change journal is active): the settle is fenced on a fresh read of it
  return await auxFlushRow(env,await auxAuthority(env),row);
 }catch{return false;}
}
function systemicReason(reason){
 const text=String(reason||'');if(['quota','model_unavailable','api_error','storage_error','lease_lost','format_error_storm','profile_changed','lease_expired','external_termination','model_error','runner_aborted','time_budget','priority_changed','client_state_lost','manifest_unusable'].includes(text))return text;
 if(/quota|usage|limit/i.test(text))return 'quota';if(/lease/i.test(text))return 'lease_lost';if(/profile|model/i.test(text))return 'model_unavailable';return 'storage_error';
}
// AIR-1108: a completed run that added, updated and failed nothing is not news: no terminal Event and no outbox row. Unknown counts are news.
function runHasNoNews(run){const c=run?.counts;return run?.status==='complete'&&!!c&&c.created===0&&c.recalculated===0&&c.failed===0;}
async function recordRunStop(env,id,reason,fallback={}){
 const aux=await auxAuthority(env);
 let run=await checkedRun(env,id)||{runId:id,mode:'queued',trigger:fallback.trigger==='scheduled'?'scheduled':'manual',createdAt:new Date().toISOString(),selectedIds:[],results:{},failures:{}};
 if(fallback.protocol===BATCH_PROTOCOL&&run.protocol!==BATCH_PROTOCOL)run.protocol=BATCH_PROTOCOL;
 if(run.recoveredByRunId){const row=await PredictionAux.readOutboxRow(auxDb(env),PredictionAux.outboxKey('stop',id));if(row&&(row.state==='pending'||row.state==='quarantined'))await PredictionAux.settleOutbox(auxDb(env),aux,row.eventKey,'superseded',{...auxFence(env),supersededRun:id});return {status:'superseded',runId:id,continuedByRunId:run.recoveredByRunId,mustComplete:false};}
 const settled=await settleRunRetries(env,run,'stop_retries'),stopRow=await PredictionAux.readOutboxRow(auxDb(env),PredictionAux.outboxKey('stop',id)),existing=auxStopRecord(stopRow,run);let record=existing,stopJournaled=false;
 if(!record){let queue=null;try{queue=await loadJSON(env,predictionQueueKey);}catch{}const summary=runSummary(run),at=run.event?.at||run.completedAt||new Date().toISOString();
 const snapshot=await predictionEventSnapshot(env,queue,run.batchSize),delta=predictionEventDelta(run,summary,snapshot),v2=batchV2EventFields(run);
 let sources=null;try{sources=await loadJSON(env,ENRICHMENT_KEY+'sources/'+id+'.json');}catch{}
 applyRetrySnapshot(run,queue);
 const states=isBatchV2Run(run)?await withFilmStates(env,read=>Promise.all((run.selectedIds||[]).map(fid=>read.state(fid)))):[];
 await recoverBatchEventFilms(env,run,sources||{},states);
 const event=withBatchV2EventDetails({remaining:queue?(queue.priorityCount||0)+(queue.coldRemaining||0):null,id:run.event?.id||'enrichment-'+id,type:'enrichment',runId:id,at,queueSchemaVersion:6,stage:'partial',title:v2.presentation?'Пакет прогнозов прерван':'Прогнозы приостановлены',reason:systemicReason(reason),stopReason:systemicReason(reason),trigger:run.trigger,added:summary.added,updated:summary.updated,failed:summary.failed,checked:summary.checked,processed:summary.processed,hotProcessed:summary.hotProcessed,coldProcessed:summary.coldProcessed,batchCount:summary.batchCount,batchesProcessed:predictionBatchesProcessed(run),hotRemaining:queue?.priorityCount??fallback.hotRemaining??run.hotRemaining??null,coldRemaining:queue?.coldRemaining??fallback.coldRemaining??run.coldRemaining??null,delta,snapshot,...v2},run,sources);
 // ADR 0194 decisions 2 and 6: with the outbox in D1 the terminal Event's identity is NOT parked first; it commits in the SAME batch as the run's terminal transition below (plus the compare-and-swap that
 // the run was not recovered by a successor meanwhile), so a run is never terminal without its durable outbox row. The journal delivery follows and is retried independently.
 // Review residual P1.1b: the admission branch is chosen from the identity row already read above for this stop
 // (no new read on the inactive path) bound to the MAIN activation choice (the composing writer's own guard
 // observation): observed absent while journaling →
 // expectInsert (exact-row postcondition + added event); observed present (replay, incl. settled/compacted) or
 // inactive → the original statements with no event, the preserved row staying the documented no-op.
 stopJournaled=(await PredictionD1.readPredictionAuthority(env?.DB,env)).journalActive===true;
 record={event,admission:await PredictionAux.outboxAdmission(aux,{kind:'stop',identity:id,event:admitAuxEvent(env,event),journalKey:auxJournalKey(admitAuxEvent(env,event)),runId:id,writer:env?.[WRITER_OWNER]||null},{expectInsert:stopJournaled&&!stopRow})};
 }
 run.status='partial';run.reason=record.event.reason;run.stopReason=record.event.reason;run.completedAt=record.event.at;run.event=record.event;run.counts={created:record.event.added,recalculated:record.event.updated,failed:record.event.failed,pending:(record.event.hotRemaining||0)+(record.event.coldRemaining||0)};
 if(fallback.callerFault&&!run.callerFault)run.callerFault=fallback.callerFault;
 {
  try{await saveJSON({...env,[COMMIT_EXTRA_KEY]:{runId:id,pre:[PredictionAux.runNotSupersededGuard(id)],journalActive:record.admission?stopJournaled:undefined,statements:record.admission?.statements||[],journal:record.admission?.expectInsert?[{family:'outbox_event',kind:'added',evidence:{eventKey:record.admission.eventKey,state:'pending',row:{eventKey:record.admission.eventKey,kind:'stop',eventId:String(record.event.id),at:record.admission.at,journalKey:auxJournalKey(admitAuxEvent(env,record.event)),runId:id,state:'pending',attempts:0,since:record.admission.stamp,lastAttemptAt:null,settledAt:null,payloadDigest:record.admission.digest,compacted:false,event:admitAuxEvent(env,record.event)}}}]:[]}},runKey(id),run);}
  catch(error){
   // The CAS refused: a successor recovered this run meanwhile. The decision is made against the run's own row now, not against the earlier read.
   if(error?.code==='prediction_aux_cas'||error?.code==='prediction_domain_cas'){const fresh=await checkedRun(env,id);if(fresh?.recoveredByRunId){const row=await PredictionAux.readOutboxRow(auxDb(env),PredictionAux.outboxKey('stop',id));if(row&&(row.state==='pending'||row.state==='quarantined'))await PredictionAux.settleOutbox(auxDb(env),aux,row.eventKey,'superseded',{...auxFence(env),supersededRun:id});return {status:'superseded',runId:id,continuedByRunId:fresh.recoveredByRunId,mustComplete:false};}}
   throw error;
  }
  if(record.admission)record=auxStopRecord(await PredictionAux.readOutboxRow(auxDb(env),record.admission.eventKey),run);
 }
 await diagnosticCheckpoint(env,run);const latest=await loadJSON(env,ENRICHMENT_KEY+'latest-run.json');if(!latest||latest.runId===id||fallback.start)await saveJSON(env,ENRICHMENT_KEY+'latest-run.json',run);
 const written=await auxFlushRow(env,aux,record.row);await runnerLease(env,id,'release');return {...record.event,status:'partial',mustComplete:true,eventPending:!written,counts:run.counts,...(settled?{}:{retryHeal:'pending'})};
}
// AIR-416 (ADR 0107) / AIR-591: delivery of a run's terminal Event to the Events Log belongs to the Predictions writer, never to a read. The durable record is the D1 outbox row (`prediction_event_outbox`; ADR 0194
// decisions 6 and 7); the journal key is derived from the event's id and time, so a repeated delivery rewrites the same item and cannot duplicate it. `deliverPendingEvents` runs inside the writer lease of an authorized
// prediction start. After EVENT_OUTBOX_ATTEMPTS failures a row is quarantined: it is no longer retried and stays visible in the status read.
const EVENT_OUTBOX_ATTEMPTS=8;
function logEventOutbox(fields){try{console.log(JSON.stringify({event:'prediction_event_outbox',...fields}));}catch{}}
// AIR-548 (ADR 0180): a real `batch_start` that a live runner lease turns away leaves ONE neutral Event of the refused request, `presentation: "batch_v2_skipped"`. It is not a run: no runId of its own, no
// counts, no lease, queue or film is touched for it. Its identity is the request's `X-Request-Id` (the id is stable under replay and different for another request, so no two requests are merged by time or
// guess), and it is parked create-only in the D1 outbox (kind `skipped`), so a repeated write reads the first record back (same `at`, same journal key) and a failed journal write is retried
// by the outbox delivery. Best-effort by construction: it never throws and never changes the `already_running` answer. `already_running` and (AIR-575, ADR 0190) `catalog_held` are recorded; `409` refusals, `noop` and the rest are not.
const BATCH_V2_SKIPPED='batch_v2_skipped';
// AIR-575 (ADR 0190): the same neutral Event also records a real start the Worker refused with `prediction_catalog_held` (`reason: "catalog_held"`, `cause` the Discovery code that refused the read). It has no holder.
function skippedStartEvent({requestId,body,holder,at,reason='already_running',cause=null}){
 const held=reason==='catalog_held';
 const event={id:'enrichment-skipped-'+requestId,type:'enrichment',at,stage:'skipped',protocol:BATCH_PROTOCOL,presentation:BATCH_V2_SKIPPED,reason:held?'catalog_held':'already_running',requestId};
 if(held&&CATALOG_HELD_CODES.includes(cause))event.cause=cause;
 if(body?.trigger==='scheduled'||body?.trigger==='manual')event.trigger=body.trigger;
 if(held)return event;
 if(isText(holder?.runId,100)&&SAFE_LOG_ID.test(holder.runId))event.holderRunId=holder.runId;
 if(holder){const age=leaseAgeMs(holder,Date.parse(at));if(Number.isFinite(age)&&age>=0&&age<=7*86400000)event.holderAgeMs=age;}
 return event;
}
// A skipped start is parked create-only in the D1 outbox under the request's identity (the replay reuses the first row: same `at`, same journal key); best-effort, it never throws.
async function recordSkippedStart(env,{requestId,body,holder,reason,cause}){
 try{
  const aux=await auxAuthority(env);
  return await auxRecordSkipped(env,aux,{requestId,body,holder,reason,cause});
 }catch{return false;}
}
// The read side of the outbox: counts only, one small object, no write.
async function eventOutboxStatus(env){
 try{
  await auxAuthority(env);
  const status=await PredictionAux.outboxStatus(auxDb(env));return {pending:status.states.pending||0,quarantined:status.states.quarantined||0,oldestSince:status.oldestPendingSince,maxAttempts:EVENT_OUTBOX_ATTEMPTS,skippedActivePending:status.skippedActivePending,skippedCap:status.skippedCap,capRefusals:status.capRefusals};
 }catch{return {pending:null,quarantined:null,oldestSince:null,maxAttempts:EVENT_OUTBOX_ATTEMPTS};}
}
const NORMAL_COMPLETE=['queue_empty','eligible_queue_empty','parse_error','retry_backoff','manifest_spent'];
function safeRequestId(value){return typeof value==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(value)?value:null;}
function predictionRequestId(request){return safeRequestId(request?.headers?.get?.('X-Request-Id'))||crypto.randomUUID();}
function presentDiagnostic(row){
 if(!row)return {lastAttemptedStep:null,lastCompletedStep:null,delivery:'unconfirmed',attribution:null,serverFault:null,callerFault:null,steps:[],itemValidation:null};
 const received=row.callerFault?.receivedRequestId||null;
 const steps=(Array.isArray(row.steps)?row.steps:[]).map(step=>({...step,callerAcknowledged:!!(received&&step.requestId&&step.requestId===received)}));
 const lastCompletedStep=row.lastCompletedStep||[...steps].reverse().find(step=>step.outcome==='produced')?.step||null;
 return {...row,steps,lastAttemptedStep:row.lastAttemptedStep||steps.at(-1)?.step||null,lastCompletedStep,delivery:'unconfirmed',attribution:row.callerFault?.attribution||(row.serverFault?'worker_observed':null)};
}
function compactDiagnostics(row){
 const presented=presentDiagnostic(row);
 return {lastAttemptedStep:presented.lastAttemptedStep,lastCompletedStep:presented.lastCompletedStep,delivery:'unconfirmed',attribution:presented.attribution,serverFault:presented.serverFault||null,callerFault:presented.callerFault||null,steps:presented.steps,itemValidation:presented.itemValidation||null};
}
// AIR-417. Where a failed prediction boundary failed: the stage, the sanitized error code and guard, one log line per failure. Never a
// message, a stack, a film id or a body. The 502 answer is unchanged. `stage` is set on the error by atStage at the first boundary it crosses.
const SAFE_LOG_TOKEN=/^[a-z0-9_]{1,60}$/,SAFE_LOG_ID=/^[A-Za-z0-9_-]{1,100}$/;
// AIR-438. Where the time of a `next` or `submit` goes: one sanitized log line `prediction_step_timing` per step. The Worker's environment is
// replaced, for the length of the step, by one whose R2 bucket and D1 database time every call they receive and then forward it unchanged: no
// call is added, reordered, retried or awaited differently, so the control flow, the CAS and lease protocols and the answer are the ones of before.
// A call is classed by what it touches (an R2 key shape or a D1 table name from a closed vocabulary), never by an id, and the line holds
// counts, sizes, milliseconds and a few whitelisted counters, never a film id, a key, a statement, a body or a model output. Calls that run in
// parallel are not summed as if sequential: `busyMs` is the union of their intervals, `overlapMs` what the sum exceeds it by, and
// `unattributedMs` the rest of the wall time (compute, scheduling, the awaits between calls). A failure of any of this is swallowed.
const STEP_TIMER=Symbol('predictionStepTimer');
const STEP_NOTES=['items','selected','pending','batchSize','bodyItems','predictionOnly','fingerprintAndPrediction','created','recalculated','alreadyCurrent','failures','manifestFilms','manifestBytes','deferredBudget','needsRegeneration','preflights','refreshRounds','scannedFilms','settledFilms','leaseRefused','leaseRefusedAtAcquire','liveLeaseAgeMs','drainedCommitted','drainedDropped','priorityLagAccepted','priorityRebased','keyed','joined','startPending','keyArgsMismatch','claimRenewals','claimLost','deferredAccepted','deferredReplay','deferredUnavailable','claimChecks','orderingDeferred','orderingDeferredWindow','answerBytes','envelopeAnswer'];
const STEP_STAGES=['preflight','turned_away','idle','settle_previous','catalog_gate','queue_refresh','preflight_refreshed','runner_lease','preflight_lease','persist','event_delivery','terminal_event','manifest_ready'],STEP_STAGE_CAP=16;
const STEP_OPS_CAP=4000,STEP_CLASS_CAP=40;
const STEP_TABLE=/\b(?:from|into|update|join)\s+["`]?([a-z_][a-z0-9_]{0,59})["`]?/i;
function stepKeyClass(key){
 const k=typeof key==='string'?key:'';
 if(k===profileKey)return 'profile';if(k===RUNNER_LEASE_KEY||k===PREDICTION_MUTATION_LEASE)return 'lease';
 if(k.startsWith(ENRICHMENT_KEY+'runs/'))return 'run';if(k===ENRICHMENT_KEY+'latest-run.json')return 'run_latest';
 if(k.startsWith(ENRICHMENT_KEY+'run-diagnostics'))return 'diagnostics';
 if(k==='epg/published-generation.json')return 'epg_generation';if(k==='sync.json')return 'sync';
 if(k.startsWith(ENRICHMENT_KEY+'profile/'))return 'profile_version';
 if(k==='epg/discovered-films.json')return 'catalog';
 if(k.startsWith('events/')||k.startsWith(ENRICHMENT_KEY+'start-events/')||k===ENRICHMENT_KEY+'event-outbox.json')return 'events';
 if(k.startsWith(ENRICHMENT_KEY+'sources/'))return 'source';if(k===ENRICHMENT_KEY+'view-index.json')return 'view_index';
 if(k===BATCH_STAGE_KEY||k.startsWith(ENRICHMENT_KEY+'batch-stage'))return 'batch_stage';
 if(k.startsWith(ENRICHMENT_KEY+'batch-manifest/'))return 'batch_manifest';
 if(k.startsWith(ENRICHMENT_KEY+'batch-hold/'))return 'batch_stage';
 if(k.startsWith(ENRICHMENT_KEY+'films/'))return /\/(?:fingerprint|predictions)\.json$/.test(k)?'film_state':'film_other';
 if(k===predictionQueueKey)return 'queue';if(k.startsWith(ENRICHMENT_KEY+'diagnostics/')||k.includes('/diagnostic'))return 'diagnostics';
 if(k==='programme.json'||k.endsWith('/programme.json'))return 'programme';
 return 'other';
}
function stepSqlClass(sql){const m=typeof sql==='string'?STEP_TABLE.exec(sql):null;return m?m[1].toLowerCase():'other';}
function createStepTimer(now=Date.now){
 const started=now(),ops=[],classes=new Map(),notes={},total={r2:{n:0,ms:0,bytesIn:0,bytesOut:0},d1:{n:0,ms:0,statements:0,batches:0,rowsRead:0,rowsWritten:0}};
 let truncated=false;const stages=[];
 const union=list=>{let sum=0,end=-Infinity;for(const [a,b] of list.slice().sort((x,y)=>x[0]-y[0])){if(b<=a)continue;if(a>end){sum+=b-a;end=b;}else if(b>end){sum+=b-end;end=b;}}return sum;};
 const record=(kind,cls,op,from,to,extra={})=>{try{
  const ms=Math.max(0,to-from),bucket=total[kind];bucket.n++;bucket.ms+=ms;
  if(kind==='r2'){bucket.bytesIn+=extra.bytesIn||0;bucket.bytesOut+=extra.bytesOut||0;}else{bucket.statements+=extra.statements||0;bucket.batches+=extra.batch?1:0;bucket.rowsRead+=extra.rowsRead||0;bucket.rowsWritten+=extra.rowsWritten||0;}
  const label=kind+':'+cls;let entry=classes.get(label);
  if(!entry){if(classes.size>=STEP_CLASS_CAP){truncated=true;return;}entry={n:0,ms:0,bytes:0,maxMs:0,ops:{}};classes.set(label,entry);}
  entry.n++;entry.ms+=ms;entry.maxMs=Math.max(entry.maxMs,ms);entry.bytes+=(extra.bytesIn||0)+(extra.bytesOut||0);entry.ops[op]=(entry.ops[op]||0)+1;
  if(ops.length<STEP_OPS_CAP)ops.push([from,to,kind]);else truncated=true;
 }catch{truncated=true;}};
 const note=fields=>{try{for(const name of STEP_NOTES){const value=fields?.[name];if(Number.isSafeInteger(value)&&value>=0)notes[name]=value;}}catch{/* a note never changes the step */}};
 // A stage is a named sequential section of one step: its wall time and how many R2 and D1 calls finished inside it. Names come from the closed STEP_STAGES list.
 // A stage that runs INSIDE another (AIR-553: `event_delivery` and `manifest_ready` inside `persist`) is subtracted from the outer one, so the sections stay exclusive and their sums never exceed the totals.
 const open=[];
 // AIR-630: a memory kill drops the end-of-step timing line. Each named stage also logs entry before the work and exit only after it returns, so the last line that survives is the stage that had started. A thrown stage logs no exit.
 const ids={requestId:null,runId:null,epoch:null};
 const identify=fields=>{try{
  if(typeof fields?.requestId==='string'&&SAFE_LOG_ID.test(fields.requestId))ids.requestId=fields.requestId;
  if(typeof fields?.runId==='string'&&SAFE_LOG_ID.test(fields.runId))ids.runId=fields.runId;
  if(Number.isInteger(fields?.epoch)&&fields.epoch>=0)ids.epoch=fields.epoch;
 }catch{/* correlation never changes the step */}};
 const BOUNDARY=new Set([...STEP_STAGES,'run_save','stage_drain','start_claim','claim_convert']);
 const boundary=(edge,name)=>{try{if(!BOUNDARY.has(name))return;console.log(JSON.stringify({event:'prediction_stage_boundary',edge,stage:name,requestId:ids.requestId,runId:ids.runId,epoch:ids.epoch}));}catch{/* logging never changes the outcome */}};
 const stage=async(name,work)=>{
  boundary('entry',name);
  const from=now(),r2=total.r2.n,d1=total.d1.n,frame={ms:0,r2:0,d1:0};open.push(frame);
  let finished=false;
  try{const value=await work();finished=true;return value;}
  finally{if(finished)boundary('exit',name);open.pop();try{
   const ms=Math.max(0,now()-from),r2n=total.r2.n-r2,d1n=total.d1.n-d1;
   if(open.length){const parent=open[open.length-1];parent.ms+=ms;parent.r2+=r2n;parent.d1+=d1n;}
   if(STEP_STAGES.includes(name)&&stages.length<STEP_STAGE_CAP)stages.push({stage:name,ms:Math.max(0,ms-frame.ms),r2:Math.max(0,r2n-frame.r2),d1:Math.max(0,d1n-frame.d1)});else truncated=true;
  }catch{truncated=true;}}
 };
 const summary=(step,fields)=>{
  const wallMs=Math.max(0,now()-started),busyMs=union(ops.map(([a,b])=>[a,b])),r2Busy=union(ops.filter(o=>o[2]==='r2').map(([a,b])=>[a,b])),d1Busy=union(ops.filter(o=>o[2]==='d1').map(([a,b])=>[a,b])),summed=total.r2.ms+total.d1.ms;
  const byClass={};for(const [label,entry] of classes)byClass[label]={n:entry.n,ms:entry.ms,maxMs:entry.maxMs,bytes:entry.bytes,ops:entry.ops};
  return {event:'prediction_step_timing',step,...fields,wallMs,busyMs,overlapMs:Math.max(0,summed-busyMs),unattributedMs:Math.max(0,wallMs-busyMs),r2:{...total.r2,busyMs:r2Busy},d1:{...total.d1,busyMs:d1Busy},classes:byClass,notes,...(stages.length?{stages}:{}),...(truncated?{truncated:true}:{})};
 };
 const span=async(name,work)=>{boundary('entry',name);const value=await work();boundary('exit',name);return value;};
 return {record,note,stage,span,summary,now,identify};
}
// An R2 object whose body readers are timed (the body is read after `get` has answered, and that is I/O too). Everything else is the real object.
function timedR2Object(object,timer,cls){
 if(!object||typeof object!=='object')return object;
 return new Proxy(object,{get(target,prop){
  const value=Reflect.get(target,prop,target);
  if(typeof value!=='function')return value;
  if(prop==='json'||prop==='text'||prop==='arrayBuffer'||prop==='blob'||prop==='bytes')return async(...args)=>{const from=timer.now();try{return await value.apply(target,args);}finally{timer.record('r2',cls,'body',from,timer.now(),{bytesOut:target.size>=0?target.size:0});}};
  return value.bind(target);
 }});
}
function timedBucket(bucket,timer){
 const timedCall=(name,method,classOf,extraOf)=>async(...args)=>{
  const from=timer.now();let result;
  try{result=await method.apply(bucket,args);return name==='get'?timedR2Object(result,timer,classOf(args)):result;}
  finally{let extra={};try{extra=extraOf?extraOf(args,result):{};}catch{extra={};}timer.record('r2',classOf(args),name,from,timer.now(),extra);}
 };
 const keyOf=args=>stepKeyClass(args[0]);
 const sizeOf=value=>typeof value==='string'||(value&&typeof value.byteLength==='number')?(typeof value==='string'?value.length:value.byteLength):0;
 const wrapped={
  get:timedCall('get',bucket.get,keyOf),
  put:timedCall('put',bucket.put,keyOf,args=>({bytesIn:sizeOf(args[1])})),
  head:timedCall('head',bucket.head,keyOf),
  delete:timedCall('delete',bucket.delete,keyOf),
  list:timedCall('list',bucket.list,()=>'list')
 };
 return new Proxy(bucket,{get(target,prop){if(Object.hasOwn(wrapped,prop)&&typeof target[prop]==='function')return wrapped[prop];const value=Reflect.get(target,prop,target);return typeof value==='function'?value.bind(target):value;}});
}
function timedDatabase(db,timer){
 const real=new WeakMap();
 const unwrap=statement=>real.get(statement)||statement;
 const meta=result=>{const m=result&&result.meta;return {rowsRead:Number(m?.rows_read)||0,rowsWritten:Number(m?.rows_written)||0};};
 const statementOf=(statement,sql)=>{
  const proxy=new Proxy(statement,{get(target,prop){
   const value=Reflect.get(target,prop,target);
   if(typeof value!=='function')return value;
   if(prop==='bind')return(...args)=>statementOf(value.apply(target,args),sql);
   if(prop==='first'||prop==='all'||prop==='run'||prop==='raw')return async(...args)=>{const from=timer.now();let result;try{result=await value.apply(target,args);return result;}finally{let extra={};try{extra={statements:1,...meta(result)};}catch{extra={statements:1};}timer.record('d1',stepSqlClass(sql),prop,from,timer.now(),extra);}};
   return value.bind(target);
  }});
  real.set(proxy,statement);return proxy;
 };
 return new Proxy(db,{get(target,prop){
  if(prop===Symbol.for('iptv.d1.binding'))return target[prop]??target;
  const value=Reflect.get(target,prop,target);
  if(typeof value!=='function')return value;
  if(prop==='prepare')return sql=>statementOf(value.call(target,sql),sql);
  if(prop==='batch')return async(statements,...rest)=>{const from=timer.now();let results;const list=Array.isArray(statements)?statements.map(unwrap):statements;try{results=await value.call(target,list,...rest);return results;}finally{let extra={};try{extra={batch:true,statements:Array.isArray(list)?list.length:0};for(const item of Array.isArray(results)?results:[]){const m=meta(item);extra.rowsRead=(extra.rowsRead||0)+m.rowsRead;extra.rowsWritten=(extra.rowsWritten||0)+m.rowsWritten;}}catch{/* sizes are best effort */}timer.record('d1','batch','batch',from,timer.now(),extra);}};
  if(prop==='exec')return async(sql,...rest)=>{const from=timer.now();try{return await value.call(target,sql,...rest);}finally{timer.record('d1',stepSqlClass(sql),'exec',from,timer.now(),{statements:1});}};
  if(prop==='withSession')return(...args)=>timedDatabase(value.apply(target,args),timer);
  return value.bind(target);
 }});
}
function stepTimedEnv(env,timer){
 // An own copy, not a prototype link: callers spread the environment (`{...env,epgPin}`), and a spread must keep every binding and the timer.
 const timed={...env,[STEP_TIMER]:timer};
 if(env.BUCKET&&typeof env.BUCKET==='object')timed.BUCKET=timedBucket(env.BUCKET,timer);
 const database=typeof PredictionD1==='undefined'||typeof PredictionD1.timedBinding!=='function'?null:PredictionD1.timedBinding(env,binding=>timedDatabase(binding,timer));
 if(database)timed.DB=database;
 return timed;
}
const noteStep=(env,fields)=>{try{const timer=env?.[STEP_TIMER];if(timer)timer.note(fields());}catch{/* a note never changes the step */}};
async function predictionWriter(env,work){
 const head=typeof PredictionD1==='undefined'?null:await PredictionD1.openLease(env,PREDICTION_MUTATION_LEASE),object=head?head.object:await env.BUCKET.get(PREDICTION_MUTATION_LEASE),old=head?head.value:(object?await object.json():null);
 if(old?.expiresAt>Date.now())return json({status:'busy',reason:'prediction_writer_busy',...scheduledRunFields()},409);
 const lease={id:crypto.randomUUID(),expiresAt:Date.now()+90000},saved=head?await PredictionD1.writeLease(env,head,lease):await env.BUCKET.put(PREDICTION_MUTATION_LEASE,JSON.stringify(lease),{onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
 if(saved===null)return json({status:'busy',reason:'prediction_writer_busy',...scheduledRunFields()},409);
 try{return await work({...env,[WRITER_OWNER]:lease.id});}finally{
  const releaseHead=typeof PredictionD1==='undefined'?null:await PredictionD1.openLease(env,PREDICTION_MUTATION_LEASE);
  if(releaseHead?.mode==='d1'){if(releaseHead.value?.id===lease.id)await PredictionD1.writeLease(env,releaseHead,{...lease,expiresAt:0});}
  else{const current=await env.BUCKET.get(PREDICTION_MUTATION_LEASE);if(current&&(await current.json()).id===lease.id)await env.BUCKET.put(PREDICTION_MUTATION_LEASE,JSON.stringify({...lease,expiresAt:0}),{onlyIf:{etagMatches:current.etag}});}
 }
}
// ADR 0064: every write of the prediction queue is conditional on the etag of the object it read. A conflict re-reads the
// queue and its inputs and rebuilds, a bounded number of times; exhaustion throws and writes nothing. A put that throws is
// an unknown outcome and is never repeated blindly.
const PREDICTION_QUEUE_ATTEMPTS=5;
class PredictionQueueConflictError extends Error{constructor(trigger){super('Prediction queue changed during write ('+trigger+')');this.name='PredictionQueueConflictError';this.code='prediction_queue_conflict';this.trigger=trigger;}}
const predictionQueuePause=attempt=>attempt?new Promise(resolve=>setTimeout(resolve,10*2**attempt+Math.floor(Math.random()*10))):null;
const putPredictionQueue=(env,object,queue)=>env.BUCKET.put(predictionQueueKey,JSON.stringify(queue),{httpMetadata:{contentType:'application/json'},onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
// A change of the stored queue that is not a rebuild. `apply` gets a copy of the current queue and returns the next value,
// or null to leave it as it is; an absent queue is never created here.
// AIR-442. `readQueueHead` is the read a conditional write is based on (the D1 head, or the object and its etag). `currentPredictionQueue` registers the head it read for the queue
// it returns; a mutation of that very queue object (`seed`) starts from that head instead of reading the queue a second time within the request. The write is still conditional on
// that head, so a change by another writer in between is a conflict, and the retry reads afresh like any other.
const QUEUE_HEADS=new WeakMap();
async function readQueueHead(env){
 const head=typeof PredictionD1==='undefined'?null:await PredictionD1.openQueue(env),object=head?head.object:await env.BUCKET.get(predictionQueueKey),current=head?head.queue:(object?await object.json():null);
 return {head,object,current};
}
async function mutatePredictionQueue(env,apply,trigger,seed=null){
 for(let attempt=0;attempt<PREDICTION_QUEUE_ATTEMPTS;attempt++){
  await predictionQueuePause(attempt);
  const known=attempt===0&&seed?QUEUE_HEADS.get(seed):null,{head,object,current}=known||await readQueueHead(env);if(!current)return null;
  const next=apply(cloneJSON(current));if(next==null)return current;
  if((head?await PredictionD1.writeQueue(env,head,next):await putPredictionQueue(env,object,next))!==null)return next;
 }
 throw new PredictionQueueConflictError(trigger);
}
// Ten saved per-film retryable failures exhaust automatic selection. Eligibility is this counter, not a Film status.
const PREDICTION_RETRY_ATTEMPT_BUDGET=10;
function retryablePerFilmFailure(failure){
 if(!failure||typeof failure!=='object')return false;
 if(failure.scope==='run')return false;
 const kind=failure.kind;
 return kind==='parse_error'||kind==='validation_error'||kind==='validation_failure';
}
function retryBudgetExhausted(record){return Number.isInteger(record?.attempts)&&record.attempts>=PREDICTION_RETRY_ATTEMPT_BUDGET;}
function recountQueueLanes(queue){
 const pendingSet=new Set(queue.pending||[]);
 queue.priorityCount=queue.hotPending.length;queue.coldRemaining=queue.coldPending.length;queue.urgentCount=queue.hotPending.filter(id=>queue.priority[id]?.rank===0).length;queue.coldWithoutPrediction=queue.coldPending.filter(id=>!pendingSet.has(id)).length;
}
function holdRetryExhaustedFilm(queue,id){
 const gone=String(id);
 const inLane=queue.pending.includes(gone)||queue.hotPending.includes(gone)||queue.coldPending.includes(gone)||queue.priority[gone]||queue.work?.[gone];
 if(!inLane)return false;
 const keep=list=>list.filter(item=>item!==gone);
 queue.pending=keep(queue.pending);queue.hotPending=keep(queue.hotPending);queue.coldPending=keep(queue.coldPending);
 delete queue.priority[gone];if(queue.work)delete queue.work[gone];
 recountQueueLanes(queue);
 return true;
}
// A retry record only grows while its film is outstanding: attempts and retryAt never go back, and the same run's record
// is written once. Systemic run failures do not increment the per-film budget.
function mergeRetryRecord(existing,failure,runId){
 if(existing?.lastRunId===runId)return existing;
 if(!retryablePerFilmFailure(failure))return existing||null;
 const attempts=Math.max(failure.attempts||0,(existing?.attempts||0)+1),failedMs=Date.parse(failure.failedAt)||Date.now();
 return {...failure,attempts,retryAt:Math.max(failure.retryAt||0,existing?.retryAt||0,failedMs+Math.min(6*3600000,3600000*2**(attempts-1))),lastRunId:runId};
}
// The run's failures not yet in the queue (a lost or failed submit write) are recorded; returns whether any was added.
function recordRunRetries(queue,run){
 queue.retries||={};let added=false;
 for(const [id,failure] of Object.entries(run.failures||{})){
  const record=failure&&typeof failure==='object'?failure:{kind:failure};
  const merged=mergeRetryRecord(queue.retries[id],{kind:record.kind||'storage_error',scope:record.scope||'run',retryable:true,failedAt:record.failedAt||run.completedAt||new Date().toISOString(),retryAt:record.retryAt||0,attempts:record.attempts||0,...(record.validation?{validation:record.validation}:{})},run.runId);
  if(!merged||merged===queue.retries[id])continue;
  queue.retries[id]=merged;added=true;
  if(retryBudgetExhausted(merged))holdRetryExhaustedFilm(queue,id);
 }
 return added;
}
// A queued run's failure reaches the run record before the queue, marked `retryHeal: 'pending'` until a queue write confirms
// the run's retries. A failed confirmation (conflict exhaustion, a put that throws, no queue) keeps the mark: the runner
// lease keeps naming the run after release, so the next start confirms them before it selects anything, or starts nothing.
async function settleRunRetries(env,run,trigger){
 if(run?.retryHeal!=='pending')return true;
 try{if(run.mode==='queued'&&!await mutatePredictionQueue(env,queue=>recordRunRetries(queue,run)?queue:null,trigger))return false;}catch{return false;}
 delete run.retryHeal;return true;
}
// A rebuild reads the whole catalog as one admission snapshot (ADR 0147). A continuation or status write that only
// bumps the Discovery generation does not fence it. A held cutover, a non-seal load, or an EPG pin change still
// throws `discovery_fence` / `discovery_incomplete`; those are retried a few times, then raised.
// Why a persisted queue cannot be advanced as it is (null: it can). The same inputs a rebuild stamps into the queue.
// ADR 0154. A completed programme authorizes hot/cold order only. An unfinished seal, a new programmeRunId or missing shows never block scoring.
const PRIORITY_CARRY_MS=36*3600000;
// ADR 0315. The stored `queue` row as the status readers see it. Null while there is no table or no row: the census on read answers then, as before.
// A status answer is served only from a row that is not stale and proven to be of the current Taste Profile; the footer (`display`) serves any readable row with its marks.
async function queueSummaryView(env){
 if(typeof DisplayCounts==='undefined')return null;
 const stored=await DisplayCounts.readQueueCounts(env);
 return stored.state==='absent'||stored.state==='empty'?null:stored;
}
function queueSummaryMarked(view,profile){
 const previousProfile=Number.isInteger(profile?.version)&&Number.isInteger(view.profileVersion)?profile.version!==view.profileVersion:null;
 return {...view,previousProfile};
}
async function queueSummaryForStatus(env){
 const stored=await queueSummaryView(env);
 if(!stored)return null;
 const view=queueSummaryMarked(stored,await Promise.resolve().then(()=>loadJSON(env,profileKey)).catch(()=>null));
 return {view,serve:view.state==='ok'&&view.stale===false&&view.previousProfile===false};
}
async function summaryOrCensusStatus(env,reader){
 const summary=await queueSummaryForStatus(env);
 if(!summary)return {...await reader.status(),...scheduledRunFields()};
 return {...reader.summaryStatus(summary.view,summary),fingerprintSchemaVersion:FINGERPRINT_SCHEMA_VERSION,fingerprintPromptVersion:FINGERPRINT_PROMPT_VERSION,predictionPromptVersion:PREDICTION_PROMPT_VERSION,...scheduledRunFields()};
}
// ADR 0315 decision 5: the census of the hourly tick, succeeding at most once, stored as the `queue` row. `after` waits for the tick's other D1 work first.
// Null: no table, the legacy route or a failed census. A failed write keeps the previous row; the fresh result still returns.
// An overloaded D1 gets ONE more attempt per tick after a short pause. A failed census is run again only if that attempt starts by `retryBy`, the tick's own census bound.
// A failed write repeats the write alone; `keep` takes it over, so the step does not wait for it.
const DISPLAY_CENSUS_RETRY_PAUSE_MS=30000;
const d1Overloaded=error=>/overloaded|too many requests|queued for too long/i.test(String(error?.message??'')+' '+String(error?.cause?.message??''));
async function refreshQueueCounts(env,{after=null,retryBy=0,keep=null,pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
 if(typeof DisplayCounts==='undefined'||typeof PredictionComputedDiagnostics==='undefined'||!(await DisplayCounts.displayCountsInstalled(env)))return null;
 if(after)await after();
 const startedAt=Date.now(),report=result=>console.log(JSON.stringify({event:'display_counts',group:'queue',...result,ms:Date.now()-startedAt}));
 const code=error=>String(error?.code||error?.message||'error').slice(0,80);
 let census=null,retried=false;
 for(;;){
  try{
   const reader=PredictionComputedDiagnostics.readerFor(env);
   if(!reader){report({written:false,reason:'reader_unavailable'});return null;}
   census=await reader.operation({legacy:async()=>null,filmId:()=>reader.census()});
   break;
  }catch(error){
   const again=!retried&&d1Overloaded(error)&&Date.now()+DISPLAY_CENSUS_RETRY_PAUSE_MS<=retryBy;
   report({written:false,reason:'failed',error:code(error),...(again?{retry:true}:{})});
   if(!again)return null;
   retried=true;await pause(DISPLAY_CENSUS_RETRY_PAUSE_MS);
  }
 }
 if(!census){report({written:false,reason:'legacy_route'});return null;}
 const store=async()=>{
  try{await DisplayCounts.writeQueueCounts(env,census);report({written:true});return null;}
  catch(error){const again=!retried&&d1Overloaded(error);report({written:false,reason:'write_failed',error:code(error),...(again?{retry:true}:{})});return again;}
 };
 if(await store()){
  retried=true;
  const later=pause(DISPLAY_CENSUS_RETRY_PAUSE_MS).then(store);
  if(keep)keep(later);else await later;
 }
 return census.inputs;
}
// AIR-920 / AIR-892. No status, pipeline or footer reader opens the queue document. `film_id` answers from the computed reader; any other route answers that there is no queue. A missing reader throws.
async function queueStatus(env){
 if(typeof PredictionComputedDiagnostics==='undefined')return null;
 const reader=PredictionComputedDiagnostics.readerFor(env);
 if(!reader){const error=new Error('prediction_computed_diagnostics_unavailable');error.code='prediction_computed_diagnostics_unavailable';throw error;}
 const status=await reader.operation({
  legacy:async()=>null,
  filmId:async()=>summaryOrCensusStatus(env,reader),
 });
 return status;
}
// AIR-921. The pipeline status reads its queue counts and the next hot ids under ONE pinned route: `film_id` takes them from the computed reader and never decodes the queue document.
async function pipelineQueueRead(env,pinned){
 if(typeof PredictionComputedDiagnostics==='undefined')return {queue:null,nextIds:[]};
 const reader=PredictionComputedDiagnostics.readerFor(env);
 if(!reader){const error=new Error('prediction_computed_diagnostics_unavailable');error.code='prediction_computed_diagnostics_unavailable';throw error;}
 return reader.operation({
  legacy:async()=>({queue:null,nextIds:[]}),
  filmId:async()=>{const queue=await summaryOrCensusStatus(env,reader),page=await reader.pending({filter:'eligible',limit:5},Date.now());return {queue,nextIds:(page?.items||[]).filter(item=>item.lane==='hot').map(item=>item.filmId)};},
 });
}
async function footerQueueLoad(env){
 if(typeof PredictionComputedDiagnostics==='undefined')return {computed:false,raw:null};
 const reader=PredictionComputedDiagnostics.readerFor(env);
 if(!reader)return {computed:true,refused:'reader_unavailable',status:null,slices:null};
 try{
  return await reader.operation({
   legacy:async()=>({computed:false,raw:null}),
   // The computed queue census reads about a million rows per call and, asked for by every open tab, overloaded D1 (503 across the site). The public footer never computes it: its queue counts stay null and predictions health comes from the run history.
   // ADR 0315: the stored counts are for display only (`summary`); the verdicts keep their inputs, so `refused`, `status` and `slices` do not change.
   filmId:async()=>{const view=await queueSummaryView(env);return {computed:true,refused:'queue_census_not_computed',status:null,slices:null,...(view?{view,summary:reader.summarySlices(view,{serve:view.state==='ok'})}:{})};},
  });
 }catch(error){
  if(error?.name==='ComputedDiagnosticsError')return {computed:true,refused:error.code,status:null,slices:null};
  throw error;
 }
}
// AIR-1221: the footer's «Прогнозы» row on its own, for the owner's control panel: the same records and the same judgement as `footerStatus`, so the two
// cannot disagree. The pause is the caller's own. A read that fails rejects.
async function footerPredictionSource(env,now,readClocks){
 const [queueLoad,run,lease,recentRuns,clock]=await Promise.all([footerQueueLoad(env),loadJSON(env,ENRICHMENT_KEY+'latest-run.json'),loadJSON(env,RUNNER_LEASE_KEY),
  predictionRunHistory(env,8),Promise.resolve().then(readClocks).then(doc=>doc?.predictions??null,()=>null)]);
 const filmIdQueue=typeof PredictionComputedDiagnostics!=='undefined'&&queueLoad?.computed!==false;
 const slices=filmIdQueue?(queueLoad?.slices??{hotPending:null,coldPending:null,outstanding:null,eligibleNow:null,deferredByRetry:null,retryExhausted:null,nextRetryAt:null}):null;
 const row=predictionCapabilityHealth({run,live:run?.status==='running'&&lease?.runId===run.runId&&lease.expiresAt>now,now,recentRuns,queue:filmIdQueue?{lastBatch:null}:queueLoad?.raw??null,clock,slices,queueNotRead:filmIdQueue&&queueLoad?.refused==='queue_census_not_computed'});
 return predictionSpendHeld(env,now,row);
}
// AIR-1246: the Worker executor at its monthly limit (ADR 0318) starts nothing on purpose: that is a wait, not a stall. A hard stop stays reported.
async function predictionSpendHeld(env,now,row){
 if(typeof PredictionExecutor==='undefined'||PredictionExecutor.executorMode(env)!=='on'||!['degraded','stale'].includes(row.state)||row.code==='prediction_blocked')return row;
 let money=null;
 try{money=await PredictionExecutor.spendState(env,new Date(now).toISOString());}catch{return row;}
 return money.allowed||money.reason!=='spend_limit'?row:{...row,state:'waiting',code:'prediction_spend_limit'};
}
function queueStatusView(q){return q?{schemaVersion:q.schemaVersion,hotCount:q.hotCount,coldCount:q.coldCount,coldWithoutPrediction:q.coldWithoutPrediction,hotPredicted:q.hotPredicted,profileVersion:q.profileVersion,programmeRunId:q.programmeRunId,refreshedAt:q.refreshedAt,pendingCount:q.pending.length,priorityCount:q.priorityCount,hotRemaining:q.priorityCount,coldRemaining:q.coldRemaining??q.coldWithoutPrediction??0,urgentCount:q.urgentCount||0,adaptiveBatch:adaptivePredictionBatch(q),compatibility:q.compatibility||null,fingerprintCompatibility:q.fingerprintCompatibility||null,fingerprintSchemaVersion:q.fingerprintSchemaVersion??null,fingerprintPromptVersion:q.fingerprintPromptVersion??null,predictionPromptVersion:q.predictionPromptVersion??null,discovery:q.discovery||null,metrics:q.metrics||null,lastBatch:q.lastBatch,lastCheckAt:q.lastCheckAt,...scheduledRunFields()}:null;}
// AIR-389. The collection and recommendation blocks of the compact footer. Pure and read-only: they use only objects `footerStatus` already holds
// (programme, catalog, watchlist, metadata cache, view index, profile) and never write, fetch or scan anything else.
// A film is one verified canonical TMDB identity (`tmdb:<n>`); an id that no stored record links to a TMDB id stays its own film (`id:<id>`).
// Links come only from the stored ids (`catalogLidTmdb`: all records must agree, titles are never compared), so a watched film known only by an
// unlinked Letterboxd id is counted once, as itself, and is never taken for a different catalog film. Unknown is `state:'unknown'` with null counts,
// never 0.
// The identities are linked through the stored records, and the metadata cache holds links no other record has (a watched film known only by its Letterboxd id).
// Collection facts (watched/rated) come from the view index and stay live when the published programme
// or catalog cannot be read (AIR-903 owner decision 20 Dec 2026: one failed subsystem stubs only itself).
function footerPlainObject(value){return !!value&&typeof value==='object'&&!Array.isArray(value);}
function footerIdentitySources({index,watchlist,metadata}){return typeof catalogLidTmdb==='function'&&footerPlainObject(index)&&Array.isArray(watchlist?.films)&&footerPlainObject(metadata);}
function footerIdentity(id,byLid){
 const key=String(id),own=/^tmdb_([1-9]\d*)$/.exec(key);
 if(own)return 'tmdb:'+own[1];
 const linked=byLid.get(key);
 return linked?'tmdb:'+linked:'id:'+key;
}
// A rating is a finite number. null, '', false and strings are not ratings (Number(null), Number('') and Number(false) are 0, a real rating's value).
function footerRating(value){return typeof value==='number'&&Number.isFinite(value);}
function footerFacts(index,byLid){
 const watched=new Set(),rated=new Set(),seed=typeof INITIAL_PERSONAL_RATINGS==='undefined'?{}:INITIAL_PERSONAL_RATINGS;
 for(const [id,item] of Object.entries(index||{})){
  const identity=footerIdentity(id,byLid);
  if(item?.watched===true)watched.add(identity);
  const rating=Object.hasOwn(item||{},'actualRating')?item.actualRating:seed[id];
  if(footerRating(rating))rated.add(identity);
 }
 // The compiled ratings seed also covers ids the index does not hold.
 for(const [id,rating] of Object.entries(seed))if(!Object.hasOwn(index||{},id)&&footerRating(rating))rated.add(footerIdentity(id,byLid));
 return {watched,rated};
}
function footerCollection({report,catalog,watchlist,index,metadata}){
 const unknown={state:'unknown',total:null,watched:null,rated:null,watchlist:null};
 if(!footerPlainObject(index)||typeof catalogLidTmdb!=='function')return unknown;
 const watchlistKnown=Array.isArray(watchlist?.films);
 const metadataObj=footerPlainObject(metadata)?metadata:{};
 const reportObj=footerPlainObject(report)?report:null;
 const catalogObj=footerPlainObject(catalog)?catalog:null;
 const byLid=catalogLidTmdb({metadata:metadataObj,watchlist:watchlistKnown?watchlist:{films:[]},programme:reportObj||{films:[]},catalog:catalogObj||{}});
 const all=new Set(),listed=new Set();
 if(watchlistKnown)for(const film of watchlist.films){if(film?.id==null)continue;const identity=footerIdentity(film.id,byLid);listed.add(identity);all.add(identity);}
 // A programme film flagged catalog-only is a catalog film that merely airs; it is not on the watchlist.
 if(reportObj)for(const film of reportObj.films||[]){if(film?.id==null)continue;all.add(footerIdentity(film.id,byLid));}
 if(catalogObj)for(const film of Object.values(catalogObj))if(film?.tmdbId&&film.canonicalIdentity==='tmdb:'+String(film.tmdbId))all.add('tmdb:'+String(film.tmdbId));
 const facts=footerFacts(index,byLid);
 for(const identity of [...facts.watched,...facts.rated])all.add(identity);
 return {state:'ok',total:all.size,watched:facts.watched.size,rated:facts.rated.size,watchlist:watchlistKnown?listed.size:null};
}
// "New and interesting": a verified catalog movie outside the watchlist that the owner has neither watched nor rated, with a prediction that is current for the
// current profile and fingerprint and passes the same floor as «Находки» (rating 4.0+, chance of 4+ at least 70%, effective confidence not low). The two ranges
// do not overlap: 4.0 to 4.4 and 4.5 and above. The show window is not applied: this counts the collection, not the airing now.
// AIR-519 / AIR-1155: under the completed-only rule a film's showings are the by-`film.id` read for its TMDB id (`coverageShowings`), so whether it airs in the window is decided from that list
// directly; the film is not copied with its showings (that copied the whole catalogue on every footer read).
// `movieKeys` (the `film_id` route): a group is one TMDB movie and its facts are the Film's. A record id that no claim names (a Letterboxd slug the Film does not hold) has no entry of its own, so the movie key
// `tmdb_<n>` is asked too; without it that Film counted as not predicted.
function canonicalCoverageSummary(report,catalog,index,profile,now=Date.now(),freshness=strictFreshness(profile),completedOnly=false,movieKeys=false,tally=null,showsByTmdb=null){
 // AIR-1155: under the completed-only rule the showings are the by-`film.id` read; without that read the coverage is unknown (null), never counted as nothing airing.
 if(completedOnly&&!showsByTmdb)return null;
 const groups=new Map();
 const hot=film=>{
  if(!completedOnly||!film||typeof film!=='object')return filmIsHot(film,now);
  return filmIsHot({shows:film.tmdbId==null?[]:showsByTmdb.get(String(film.tmdbId))||[]},now);
 };
 const add=film=>{
  const tmdbId=String(film?.tmdbId||'').trim();if(!tmdbId)return;
  const identity='tmdb:'+tmdbId,group=groups.get(identity)||{ids:new Set(),hot:false,byId:new Map()};
  group.ids.add(String(film.id));if(!group.hot&&hot(film))group.hot=true;if(!group.byId.has(String(film.id)))group.byId.set(String(film.id),film);groups.set(identity,group);
 };
 for(const film of report?.films||[])add(film);
 for(const film of Object.values(catalog||{}))add(film);
 let currentPredictionsTotal=0,windowFilmsTotal=0,windowCurrentPredictions=0,cacheOffWindowTotal=0,pendingOffWindowTotal=0;
 if(tally)tally.stalePredictions=0;
 for(const [identity,group] of groups){
  const movie='tmdb_'+identity.slice('tmdb:'.length);
  const current=[...group.ids].some(id=>freshness.indexed(index?.[id],group.byId.get(id)))||(movieKeys&&!group.ids.has(movie)&&freshness.indexed(index?.[movie],{...group.byId.values().next().value,id:movie}));
  const inWindow=group.hot;
  if(current)currentPredictionsTotal++;
  // ADR 0315: a Film whose only prediction is not current, counted for the stored summary.
  else if(tally&&(!!index?.[movie]?.prediction||[...group.ids].some(id=>!!index?.[id]?.prediction)))tally.stalePredictions++;
  if(inWindow){windowFilmsTotal++;if(current)windowCurrentPredictions++;}
  else{cacheOffWindowTotal++;if(!current)pendingOffWindowTotal++;}
 }
 return {confirmedFilmsTotal:groups.size,currentPredictionsTotal,windowFilmsTotal,windowCurrentPredictions,cacheOffWindowTotal,pendingOffWindowTotal};
}
// The showings the coverage counts use: the whole window read by `film.id`, for the pinned D1 run. A read that cannot answer throws its typed reason, so the caller reports the coverage as unknown.
async function coverageShowings(env,now){
 const read=typeof AvailabilityReader==='undefined'?{status:'unavailable',reason:'availability_reader_absent'}:await AvailabilityReader.readShowsByTmdb(env,{nowMs:now,programmeRunId:env?.epgPin?.programmeRunId??null});
 // Its own code, so that a refusal degrades the coverage block alone and never the whole footer.
 if(read.status!=='ok')throw Object.assign(new Error(read.reason),{code:'coverage_showings_unavailable'});
 return read.showsByTmdb;
}
function coveragePercent(current,total){if(!total)return 100;if(current===total)return 100;const tenths=Math.round(current/total*1000);return tenths>=1000?99.9:tenths/10;}
function predictionBatchesProcessed(run){return Math.max(0,(run.batchCount||1)-1)+(run.selectedIds?.length&&run.selectedIds.every(id=>run.results?.[id])?1:0);}
// Read-only slices of the stored queue: outstanding work, the part the runner would take now and the part a retry
// timestamp defers. `nextRetryAt` is the earliest numeric retryAt of a deferred outstanding film, not a schedule time.
function predictionQueueSlices(queue,now=Date.now()){
 if(!Array.isArray(queue?.hotPending)||!Array.isArray(queue?.coldPending))return {hotPending:queue?.priorityCount??null,coldPending:queue?.coldRemaining??null,outstanding:null,eligibleNow:null,deferredByRetry:null,retryExhausted:null,nextRetryAt:null};
 const outstanding=[...new Set([...queue.hotPending,...queue.coldPending])].filter(id=>!retryBudgetExhausted(queue.retries?.[id]));
 const deferred=outstanding.filter(id=>queue.retries?.[id]?.retryAt>now),nextMs=deferred.map(id=>queue.retries[id].retryAt).filter(value=>typeof value==='number').sort((a,b)=>a-b)[0];
 const retryExhausted=Object.values(queue.retries||{}).filter(retryBudgetExhausted).length;
 return {hotPending:queue.hotPending.length,coldPending:queue.coldPending.length,outstanding:outstanding.length,eligibleNow:queueReadyIds(queue,now).length,deferredByRetry:deferred.length,retryExhausted,nextRetryAt:Number.isFinite(nextMs)?new Date(nextMs).toISOString():null};
}
// `inputs` are the objects a queue rebuild of this request already read; with them nothing large is read again.
async function predictionEventSnapshot(env,queue,batchSize=null,inputs=null){
 const unreadable=new Set();
 let pinned=env;
 try{pinned=await pinEpg(env);}catch{pinned=env;}
 const safe=async(key,options)=>{try{return await loadJSON(pinned,key,options);}catch{unreadable.add(key);return null;}},given=inputs?.report&&inputs.profile&&inputs.index!==undefined&&inputs.catalog!==undefined,[profile,index,report,catalog,persistedQueue]=await Promise.all([given?inputs.profile:safe(profileKey),given?inputs.index:safe(ENRICHMENT_KEY+'view-index.json'),given?inputs.report:safe('programme.json'),given?inputs.catalog:safe('epg/discovered-films.json',{project:film=>footerFilmProjection(film,pinned?.epgPin?.authority!=='d1')}),queue===undefined||queue===null?safe(predictionQueueKey):queue]);
 // AIR-431. A source that could not be read (a held or failing catalog) makes the coverage unknown: it is never computed from a missing catalog
 // and reported as a drop. The run, the queue slices and the delta (predictionGain null) do not depend on it.
 const completedOnly=pinned?.epgPin?.authority==='d1',now=Date.now();
 let showings=null;
 if(completedOnly){try{showings=await coverageShowings(pinned,now);}catch{unreadable.add('showings');}}
 const coverage=unreadable.has('showings')||unreadable.has('epg/discovered-films.json')||unreadable.has('programme.json')||unreadable.has(ENRICHMENT_KEY+'view-index.json')?null:canonicalCoverageSummary(report,catalog,index,profile,now,await predictionFreshness(env,profile),completedOnly,false,null,showings);
 return {coverage:coverage?{...coverage,localPercent:coveragePercent(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),windowPercent:coveragePercent(coverage.windowCurrentPredictions,coverage.windowFilmsTotal)}:null,queue:predictionQueueSlices(persistedQueue),...(Number.isInteger(batchSize)&&batchSize>0?{currentBatchSize:batchSize}:{})};
}
function predictionEventDelta(run,summary,snapshot){const current=snapshot?.coverage?.currentPredictionsTotal,start=run.coverageStartCurrentPredictions;return {added:summary.added,updated:summary.updated,failed:summary.failed,predictionGain:Number.isInteger(current)&&Number.isInteger(start)?current-start:null};}
const INTEGRATION_STALE_MS=48*3600000;
function integrationTime(value){const ms=Date.parse(value);return Number.isFinite(ms)?new Date(ms).toISOString():null;}
// Owner-facing “программа обновлена”: the successful end of the published run (`completedAt` / complete `sync.json`
// `updatedAt`), the same instant the `epg` event stores as `at`. Not scan `report.updatedAt`, not `startedAt`/`dueAt`,
// not D1 `published_epg_generation.published_at` (that column still copies the scan clock at pointer switch). An
// in-flight or failed later run keeps `lastEpgPublishedAt` from the last complete record. Missing or invalid → null.
//
// AIR-518: the one read model of the published EPG generation, shared by `/api/programme` `publishedAt`, the header, the
// footer EPG health and the EPG events/status reads. Publication and the last attempt are separate facts:
// - the completion receipt is `stage: complete` with a valid `completedAt` (set by `prepareEpgCompletion` only once the run
//   has passed its pointer switch and every seal phase), or, for a record written before AIR-390, a complete `updatedAt`
//   without an error;
// - the receipt counts for the published generation only when its runId is that generation's runId (`report` is the
//   pinned published programme). A different runId, a missing receipt or an unreadable time never becomes a success;
// - an `error` kept on a complete record is a failed earlier attempt of the same run that a retry recovered (the seal
//   step stores the error and the successful retry does not clear it). It is reported as `attempt.outcome: recovered`
//   and never makes the published generation failed. Without a readable generation (no `report` / no `runId`) or
//   without `sync.runId` no record is proven and the surfaces stay unknown (`epg_unproven`).
// The start's carried `lastEpgPublishedAt` is a separate, explicitly unbound helper (`epgCarriedPublishedAt`).
const EPG_RUNNING_STAGES=['metadata','epg','seal'];
function epgErrorCode(message){const text=String(message||'');return /HTTP/i.test(text)?'epg_http':/cover the current window/i.test(text)?'epg_window':/parse|xml|unexpected/i.test(text)?'epg_parse':'epg_failed';}
// The completion receipt: a valid `completedAt`, or, only for a record written before AIR-390 (no `completedAt` field at all),
// a complete `updatedAt` without an error. A present but invalid `completedAt` (null included) is never replaced by `updatedAt`.
function epgCompletionReceipt(sync){
 if(sync?.stage!=='complete')return null;
 if(Object.prototype.hasOwnProperty.call(sync,'completedAt'))return integrationTime(sync.completedAt);
 return sync.error?null:integrationTime(sync.updatedAt);
}
// The published-generation contract of every UI surface: success needs the receipt AND both runIds, non-empty and equal
// (`report` is the pinned published programme). An absent or unreadable programme, a missing `sync.runId` or another
// runId never credits the record; those surfaces then show the last proven (carried) date with an unproven state.
function epgPublicationState(sync,report){
 const receipt=epgCompletionReceipt(sync),reportRunId=typeof report?.runId==='string'&&report.runId?report.runId:null,runId=typeof sync?.runId==='string'&&sync.runId?sync.runId:null,error=sync?.error?String(sync.error):null;
 const bound=!!receipt&&!!reportRunId&&reportRunId===runId;
 const carried=integrationTime(sync?.lastEpgPublishedAt);
 const publishedAt=bound?receipt:carried;
 let attempt;
 if(bound)attempt=error?{outcome:'recovered',code:epgErrorCode(error),at:null}:{outcome:'complete',code:null,at:receipt};
 else if(sync?.stage==='complete'&&(receipt||!error))attempt={outcome:'unproven',code:error?epgErrorCode(error):null,at:null};
 else if(error)attempt={outcome:'failed',code:epgErrorCode(error),at:integrationTime(sync.updatedAt)};
 else if(sync&&EPG_RUNNING_STAGES.includes(sync.stage))attempt={outcome:'running',code:null,at:integrationTime(sync.updatedAt)};
 else attempt={outcome:'unknown',code:null,at:null};
 return {publishedAt,runId:bound?runId:reportRunId,binding:bound?'run':publishedAt?'carried':'none',attempt};
}
function epgUxPublishedAt(sync,report){return epgPublicationState(sync,report).publishedAt;}
// Not a UI contract: the timestamp a new run carries forward as `lastEpgPublishedAt` at start, from the previous record
// alone (no published programme is read there). The previous run's own receipt, else what it carried. Explicitly unbound;
// the UI surfaces above still bind every date they show to the published runId.
function epgCarriedPublishedAt(sync){return epgCompletionReceipt(sync)||integrationTime(sync?.lastEpgPublishedAt);}
function integrationEntry(id,role,state,code,lastSuccessAt,lastFailureAt){return {id,role,state,code,lastSuccessAt:lastSuccessAt||null,lastFailureAt:lastFailureAt||null};}
function ratingsMessageCode(message){if(/403|anti-bot/i.test(message))return 'ratings_blocked';if(/429/.test(message))return 'ratings_rate_limit';if(/incomplete|pagination changed|duplicate letterboxd/i.test(message))return 'ratings_incomplete';return 'ratings_failed';}
function resolverMatches(programmeRunId,reportRunId){if(!programmeRunId||!reportRunId)return true;return programmeRunId===reportRunId;}
const PREDICTION_HARD_STOP=new Set(['quota','storage_error','model_error','model_unavailable','api_error','format_error_storm']);
// AIR-556 / AIR-1223. The progress policy of the Footer's «Прогнозы» row (predictionCapabilityHealth). The owner panel and the Cloudflare Monitor read that row (footerPredictionSource), so they cannot disagree.
// Four external Tasks are expected per hour (nominally :00/:15/:30/:45, about +-7 min of scheduler drift), so two consecutive Task starts are at
// most about 29 min apart and a productive batch is expected well inside an hour. With eligible work and no productive batch (or confirmed
// empty-queue check) for this long, the Worker has no confirmed prediction progress. It says nothing about why: a Task that never reached the
// Worker leaves no record here, so this never claims api_error, an expired MCP authorization or a count of missed Tasks.
const PREDICTION_NO_PROGRESS_MS=60*60000;
// A run whose lease is still live counts as running for this long; past it the run is not evidence of progress and the clock above decides.
const PREDICTION_ACTIVE_RUN_MAX_MS=60*60000;
const predictionProgressStalled=ageMs=>ageMs==null||ageMs>=PREDICTION_NO_PROGRESS_MS;
// ADR 0193 / AIR-573. The same verdict, earlier, when the silence is not quiet but a chain of ownerless starts: attempts turned away with `already_running` and runs that were abandoned without a single
// film, all since the last confirmed progress. Three such attempts and at least 20 minutes without progress are repeated orphan starts; one overlap between two Tasks, or a run that is still working, is not.
// It is one more reason of the one shared verdict (Footer and Monitor), not a second monitor.
const PREDICTION_ORPHAN_START_LIMIT=3;
const PREDICTION_ORPHAN_MIN_IDLE_MS=20*60000;
const PREDICTION_ORPHAN_WINDOW_MS=2*60*60000;
// The pure verdict the row relies on. `sinceMs` is the last confirmed progress (a productive batch, or a drained run that proved an empty
// queue); heartbeat, `already_running`, a queue recount and a noop wake-up are never passed as progress. Unknown input is `unknown`, never healthy.
// AIR-596 (ADR 0210): a proven verdict (the 60-minute limit or repeated orphan starts, both measured from the last confirmed progress) is decided BEFORE the live
// run. A current lease, a start, a manifest read, a heartbeat, `already_running` or a new runId is not progress, so a young live run never hides a silence that is
// already proven; it only keeps `running` while nothing is proven (fresh progress, or no evidence at all yet). `orphanStarts` is reported with every verdict.
function predictionStallAssessment({now,sinceMs=null,eligibleNow=null,nextRetryAtMs=null,activeStartedAtMs=null,activeRun=false,observedSinceMs=null,orphanStarts=0}){
 if(!Number.isInteger(eligibleNow))return {state:'unknown',reason:'queue_unreadable',idleMs:null};
 if(eligibleNow===0)return {state:Number.isFinite(nextRetryAtMs)&&nextRetryAtMs>now?'waiting':'idle',reason:eligibleNow===0?'no_eligible_work':null,idleMs:null};
 // An unknown start is not trusted as young: a lease without a provable start never hides a long silence.
 const young=activeRun&&Number.isFinite(activeStartedAtMs)&&now-activeStartedAtMs<PREDICTION_ACTIVE_RUN_MAX_MS;
 const known=Number.isFinite(sinceMs);
 const base=known?sinceMs:Number.isFinite(observedSinceMs)?observedSinceMs:null;
 const orphans=Number.isInteger(orphanStarts)&&orphanStarts>0?orphanStarts:0;
 if(base===null)return young?{state:'running',reason:'active_run',idleMs:null}:{state:'unknown',reason:'no_progress_evidence',idleMs:null};
 const idleMs=Math.max(0,now-base);
 if(orphans>=PREDICTION_ORPHAN_START_LIMIT&&idleMs>=PREDICTION_ORPHAN_MIN_IDLE_MS)return {state:'no_progress',reason:'repeated_orphan_starts',idleMs,sinceKnown:known,orphanStarts:orphans,activeRun:!!activeRun};
 if(predictionProgressStalled(idleMs))return {state:'no_progress',reason:known?'no_productive_batch':'no_progress_evidence',idleMs,sinceKnown:known,orphanStarts:orphans,activeRun:!!activeRun};
 if(young)return {state:'running',reason:'active_run',idleMs,sinceKnown:known};
 return {state:known?'ok':'unknown',reason:known?null:'no_progress_evidence',idleMs,sinceKnown:known};
}
// AIR-556 review: only the two reasons whose completion re-read the queue and found no ready film prove an empty (or fully deferred) queue. `manifest_spent`
// only says the selected manifest was settled (including `already_current`), and `retry_backoff` is a noop with work remaining: neither is progress.
const PREDICTION_DRAINED=new Set(['queue_empty','eligible_queue_empty']);
// The outcome of one film in a run record: the legacy runner stores the word, the film.id runner (ADR 0245) a receipt object that carries it as `kind`.
function runOutcome(value){return typeof value==='string'?value:value?.kind??null;}
function predictionRunFact(row,now){
 if(!row||typeof row!=='object')return null;
 const reason=row.stopReason||row.reason||null;
 // A run record carries its counts in `counts` (created/recalculated) once completed, a diagnostic in `added`/`updated`; else they are counted from `results`.
 const added=Number.isInteger(row.added)?row.added:Number.isInteger(row.counts?.created)?row.counts.created:Object.values(row.results||{}).filter(value=>runOutcome(value)==='created').length;
 const updated=Number.isInteger(row.updated)?row.updated:Number.isInteger(row.counts?.recalculated)?row.counts.recalculated:Object.values(row.results||{}).filter(value=>runOutcome(value)==='recalculated').length;
 const failed=Number.isInteger(row.failed)?row.failed:Object.keys(row.failures||{}).length;
 const status=row.status||row.state||null;
 const startedAt=integrationTime(row.startedAt||row.createdAt||row.diagnosticStartedAt);
 const endedAt=integrationTime(row.endedAt||row.completedAt||row.finishedAt);
 // AIR-596: the first committed film of a run still working dates its progress better than its start (the commit happened at or after it, never before).
 const firstSubmitAt=integrationTime(row.firstSubmitAt);
 return {runId:row.runId||null,status,reason,added,updated,failed,startedAt,endedAt,firstSubmitAt,at:endedAt||startedAt,startResult:typeof row.startResult==='string'?row.startResult:null};
}
function predictionFactMs(fact){const at=integrationTime(fact?.endedAt||fact?.startedAt||fact?.at);return at?Date.parse(at):NaN;}
// When a progress fact proved progress, never later than a commit (AIR-596 review): a completed run at its completion (which settles its films in the
// same write and proves the drained queue); any other productive run (still working, interrupted, expired, partial) at its first committed film, else at
// its start, a conservative lower bound. Its end is never used: for an expired run it is the lease expiry that `projectedDiagnostic` fills in, not a commit.
function predictionProgressTime(fact){
 if(!fact)return null;
 const complete=fact.status==='complete'||fact.status==='completed';
 return integrationTime((complete&&fact.endedAt)||fact.firstSubmitAt||fact.startedAt);
}
// A valid progress time: parseable and not in the future beyond the clock skew every reader allows (5 minutes).
const predictionValidProgressMs=(value,now)=>{const ms=Date.parse(value||'');return Number.isFinite(ms)&&ms<=now+300000?ms:null;};
// The run history as the Footer and the Monitor both read it: normalized facts newest first and the classifiers that decide what counts as progress.
// Progress is a productive batch (films created or recalculated) or a drained run (a complete run that found nothing eligible, which proves the queue
// was empty at that time). A heartbeat, `already_running`, a noop wake-up, a failed-only run and a queue recount are not progress.
function predictionRunEvidence({run,recentRuns,now}){
 const facts=[];
 const seen=new Set();
 // The same run can arrive as a diagnostic checkpoint and as latest-run.json. A checkpoint written before `updated` existed has no recalculation count, so the
 // two are merged by run id: counts take the larger value and a missing end time is filled, never dropped in favour of whichever arrived first.
 const byRun=new Map();
 const push=row=>{
  const fact=predictionRunFact(row,now);if(!fact||!fact.runId)return;
  const known=byRun.get(fact.runId);
  if(!known){seen.add(fact.runId);byRun.set(fact.runId,fact);facts.push(fact);return;}
  known.added=Math.max(known.added||0,fact.added||0);known.updated=Math.max(known.updated||0,fact.updated||0);known.failed=Math.max(known.failed||0,fact.failed||0);
  if(!known.endedAt&&fact.endedAt){known.endedAt=fact.endedAt;known.at=fact.endedAt;}
  if(!known.reason&&fact.reason)known.reason=fact.reason;
  if(!known.status&&fact.status)known.status=fact.status;
  if(!known.startResult&&fact.startResult)known.startResult=fact.startResult;
  if(!known.firstSubmitAt&&fact.firstSubmitAt)known.firstSubmitAt=fact.firstSubmitAt;
 };
 for(const row of recentRuns||[])push(row);
 push(run);
 facts.sort((a,b)=>(Date.parse(b.at||0)-Date.parse(a.at||0))||String(b.runId).localeCompare(String(a.runId)));
 const isHard=fact=>PREDICTION_HARD_STOP.has(fact.reason);
 const isComplete=fact=>fact.status==='complete'||fact.status==='completed';
 const isDrained=fact=>isComplete(fact)&&PREDICTION_DRAINED.has(fact.reason)&&(fact.failed||0)===0;
 const isProgress=fact=>(fact.added||0)>0||(fact.updated||0)>0||isDrained(fact);
 const isFailedOnly=fact=>isComplete(fact)&&(fact.added||0)===0&&(fact.updated||0)===0&&(fact.failed||0)>0;
 const isInterrupt=fact=>{
  if(!fact||isHard(fact)||isProgress(fact)||isFailedOnly(fact))return false;
  if(['partial','blocked','interrupted'].includes(fact.status))return true;
  if(fact.status==='running')return true;
  return ['external_termination','lease_expired','lease_lost','time_budget','already_running','runner_aborted'].includes(fact.reason);
 };
 // The latest progress by its own progress time (not by the run order, which sorts on the end or start): invalid and future times are left out.
 let lastProgress=null,lastProgressMs=null;
 for(const fact of facts){if(!isProgress(fact))continue;const ms=predictionValidProgressMs(predictionProgressTime(fact),now);if(ms!==null&&(lastProgressMs===null||ms>lastProgressMs)){lastProgress=fact;lastProgressMs=ms;}}
 // Ownerless starts since the last confirmed progress, inside a bounded window: a start turned away with `already_running`, or a run abandoned without a film (a run still `running` is working, not abandoned).
 const orphanStarts=predictionOrphansAfter({facts,isProgress,isInterrupt},lastProgressMs??-Infinity,now);
 return {facts,isHard,isComplete,isDrained,isProgress,isFailedOnly,isInterrupt,lastProgress,orphanStarts,lastProgressAt:predictionProgressTime(lastProgress)};
}
// AIR-596 (ADR 0210). The durable progress clock, independent of the bounded run history (the Footer reads 8 diagnostics, the Monitor 20: a series of
// ownerless starts evicts the last productive run within hours). Two stored facts, both written at the commit itself and never by a read:
// - `queue.lastBatch`, written by the completion of a run in the same conditional write that settles its films and carried unchanged by every queue
//   rebuild, recount or import. It counts only when it names a run that created or recalculated films (its own `finishedAt`), or a completion or empty-queue
//   check that left nothing pending. A noop or retry-backoff wake-up (`runId: null`, nothing saved), `manifest_spent` with nothing saved and a failed-only batch are not progress.
// - the Monitor's stored clock (`monitor_control.prediction_progress_at` with basis `evidence`): the last progress time the hourly tick derived
//   from these same facts, so a success evicted from the history is not forgotten. It is a past event time, so an old value only makes the verdict stricter.
// The moved `hotProcessedTotal` counter is not a progress time: it says a run completed since the previous tick, not when.
function predictionLastBatchProgressAt(queue,now=Date.now()){
 const batch=queue&&typeof queue==='object'?queue.lastBatch:null;
 if(!batch||typeof batch!=='object')return null;
 const at=integrationTime(batch.finishedAt),ms=Date.parse(at||'');
 if(!Number.isFinite(ms)||ms>now+300000)return null;
 const saved=(Number.isInteger(batch.added)?batch.added:0)+(Number.isInteger(batch.updated)?batch.updated:0);
 if(batch.runId&&saved>0)return at;
 const drained=Number.isInteger(batch.remaining)&&batch.remaining===0&&!(batch.failed>0)&&(batch.stage==='noop'||(!!batch.runId&&batch.stage==='complete'));
 return drained?at:null;
}
function predictionStoredClockAt(clock,now=Date.now()){
 if(!clock||typeof clock!=='object'||clock.progressBasis!=='evidence')return null;
 const at=integrationTime(clock.progressAt),ms=Date.parse(at||'');
 return Number.isFinite(ms)&&ms<=now+300000?at:null;
}
// Eligible work: the runner's lane rule (`predictionQueueSlices`), and zero only when it is proven. A queue whose lanes cannot be
// read is unknown (null), never healthy, unless its `pending` list itself is an empty array (nothing outstanding at all).
function predictionEligibleNow(queue,slices){
 if(Number.isInteger(slices?.eligibleNow))return slices.eligibleNow;
 return Array.isArray(queue?.pending)&&queue.pending.length===0?0:null;
}
function predictionLatestAt(...values){return values.filter(value=>Number.isFinite(Date.parse(value||''))).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1)||null;}
// The ownerless starts of the history newer than a progress time that came from outside it (the durable clock), under the same rule as predictionRunEvidence.
function predictionOrphansAfter(evidence,progressMs,now){
 return evidence.facts.filter(fact=>{const at=predictionFactMs(fact);return Number.isFinite(at)&&at>progressMs&&now-at<=PREDICTION_ORPHAN_WINDOW_MS&&!evidence.isProgress(fact)&&(fact.startResult==='already_running'||(evidence.isInterrupt(fact)&&fact.status!=='running'&&(fact.added||0)===0&&(fact.updated||0)===0));}).length;
}
// AIR-596 (ADR 0210): the Footer's verdict is the shared assessment above, fed with the same durable clock as the Monitor (the history, the queue's last batch
// and the Monitor's stored clock). A proven no-progress verdict wins over a live lease, so «нет подтверждённого прогресса прогнозов» and the last confirmed success
// stay visible while Tasks keep starting runs that never commit; the run line still says «выполняется» (operational state, not health).
function predictionCapabilityHealth({run,live,now,recentRuns,queue,clock=null,slices=null,queueNotRead=false}){
 const age=value=>{const at=integrationTime(value);return at?now-Date.parse(at):null;};
 const fresh=value=>age(value)>INTEGRATION_STALE_MS?'stale':'healthy',freshCode=value=>fresh(value)==='stale'?'stale':'ok';
 const evidence=predictionRunEvidence({run,recentRuns,now});
 const {facts,isHard,isFailedOnly,isInterrupt}=evidence;
 const slices_=slices||predictionQueueSlices(queue,now),eligibleNow=slices?Number.isInteger(slices.eligibleNow)?slices.eligibleNow:null:predictionEligibleNow(queue,slices_);
 const workLeft=Number.isInteger(eligibleNow)&&eligibleNow>0;
 const lastSuccessAt=predictionLatestAt(evidence.lastProgressAt,predictionLastBatchProgressAt(queue,now),predictionStoredClockAt(clock,now));
 const startedMs=live?Date.parse(run?.createdAt||''):NaN,liveYoung=Number.isFinite(startedMs)&&now-startedMs<PREDICTION_ACTIVE_RUN_MAX_MS;
 const latest=facts[0]||null;
 const lastFailureAt=latest?integrationTime(latest.endedAt||latest.startedAt):null;
 const successMs=lastSuccessAt?Date.parse(lastSuccessAt):null;
 const unresolved=fact=>!!fact&&(successMs===null||predictionFactMs(fact)>=successMs);
 // AIR-1223 (owner decision of 2026-12-27): a used-up model quota passes by itself. It is neither a hard stop nor a stall to report. It never covers another hard stop that no success has followed, and a success older than the staleness limit is still reported.
 const lastHard=facts.find(fact=>isHard(fact)&&fact.reason!=='quota'),hardUnresolved=unresolved(lastHard);
 const quotaStop=!hardUnresolved&&unresolved(facts.find(fact=>isHard(fact)&&fact.reason==='quota'));
 const hardFailureAt=hardUnresolved?integrationTime(lastHard.endedAt||lastHard.startedAt)||lastFailureAt:null;
 // No progress time at all: the silence is measured from the oldest recorded attempt.
 const oldest=facts[facts.length-1],oldestMs=Date.parse(oldest?.startedAt||oldest?.at||'');
 const observedSinceMs=successMs!==null?null:Number.isFinite(oldestMs)?oldestMs:null;
 const orphanStarts=predictionOrphansAfter(evidence,successMs??-Infinity,now);
 const stall=predictionStallAssessment({now,sinceMs:successMs,eligibleNow,nextRetryAtMs:slices_.nextRetryAt?Date.parse(slices_.nextRetryAt):null,activeRun:!!live,activeStartedAtMs:Number.isFinite(startedMs)?startedMs:null,observedSinceMs,orphanStarts});
 // An unreadable split is unknown health (ADR 0182 decision 4), whatever the run line says: never running, never healthy from an earlier success. A proven hard stop stays proven.
 // A queue this caller deliberately did not read (the public footer) is not a failed read: health then comes from the run history alone, and stalled work stays the Monitor's finding.
 // A live run does not hide a success older than the staleness limit: without the queue nothing else would report it.
 if(queueNotRead&&liveYoung&&!hardUnresolved&&!(successMs!==null&&now-successMs>INTEGRATION_STALE_MS))return integrationEntry('predictions','capability','running','running',null,null);
 if(!queueNotRead&&stall.state==='unknown'&&stall.reason==='queue_unreadable')return hardUnresolved?integrationEntry('predictions','capability','degraded','prediction_blocked',lastSuccessAt,hardFailureAt):integrationEntry('predictions','capability','unknown','no_data',lastSuccessAt,lastFailureAt);
 if(stall.state==='no_progress'&&!quotaStop)return integrationEntry('predictions','capability','degraded',hardUnresolved?'prediction_blocked':'prediction_no_recent_progress',lastSuccessAt,hardUnresolved?hardFailureAt:lastFailureAt);
 // Nothing is proven: a live run younger than the limit is working (one overlap or a start is not an outage).
 if(liveYoung&&stall.state!=='unknown')return integrationEntry('predictions','capability','running','running',null,null);
 if(!latest&&!lastSuccessAt)return integrationEntry('predictions','capability','unknown','no_data',null,null);
 if(!latest)return integrationEntry('predictions','capability',eligibleNow===0?'healthy':fresh(lastSuccessAt),eligibleNow===0?'ok':freshCode(lastSuccessAt),lastSuccessAt,null);
 if(hardUnresolved)return integrationEntry('predictions','capability','degraded','prediction_blocked',lastSuccessAt,hardFailureAt);
 if(workLeft&&!lastSuccessAt&&!quotaStop){
  if(facts.filter(fact=>isInterrupt(fact)).length>=2)return integrationEntry('predictions','capability','degraded','prediction_no_recent_progress',null,lastFailureAt);
  return integrationEntry('predictions','capability','unknown','no_data',null,lastFailureAt);
 }
 // AIR-556: item failures of a completed batch (parse, validation, retry) are expected and live in lastRun.failed and the item diagnostics. They are not pipeline health:
 // health comes from confirmed progress (60 minutes) or a hard stop, never from a failure count or interrupted runs alone. A proven empty queue is not a stale success.
 if(lastSuccessAt)return integrationEntry('predictions','capability',eligibleNow===0?'healthy':fresh(lastSuccessAt),eligibleNow===0?'ok':freshCode(lastSuccessAt),lastSuccessAt,isInterrupt(latest)||isFailedOnly(latest)?lastFailureAt:null);
 return integrationEntry('predictions','capability','unknown','no_data',null,lastFailureAt);
}
// AIR-593. The canonical Producer («Обогащение каталога»): the Monitor's own verdict (MonitorPolicy.evaluateCanonicalProducer) over the facts of the shared
// bounded reader, mapped to the footer vocabulary. `view` is {facts, verdict} or null (the read could not be made). Nothing here decides health on its own:
// `status` is the Monitor's `facts.status` (or `unreadable`), so the Footer and the Monitor cannot disagree on the same facts. No programme run id, run key,
// cursor or raw stop code leaves this function; a stop is reported by its recovery class only. Counts are processing units of the Producer, not films.
const PRODUCER_STOP_REASONS=['identity','transient','receipt','authority','terminal','fail_closed','exhausted'];
function producerIntegration(view){
 const facts=view?.facts,verdict=view?.verdict;
 const status=!facts||facts.error||facts.readable===false||!verdict?'unreadable':verdict.facts?.status||'unreadable';
 const count=value=>Number.isInteger(value)&&value>=0?value:null;
 const run=facts&&!facts.error?facts.run:null,chain=facts&&!facts.error?facts.chain:null;
 const stopCode=chain?.ownerState==='stopped'?chain.stoppedBy:run?.passState==='stopped'?run.stoppedBy:null;
 const reasonOf=()=>{
  if(!stopCode&&!['failed','blocked'].includes(status))return null;
  if(/^producer_identity_/.test(String(stopCode||'')))return 'identity';
  const klass=chain?.ownerState==='stopped'?chain.recoveryClass:null;
  return PRODUCER_STOP_REASONS.includes(klass)?klass:'fail_closed';
 };
 const passing=run?.passState==='passing';
 const mapped={current:['healthy','producer_current'],partial:['waiting','producer_partial'],waiting:[passing?'running':'waiting',facts?.label?(passing?'producer_running':'producer_waiting'):'producer_no_publication'],
  lagging:[passing?'running':'waiting','producer_lagging'],stalled:['degraded','producer_stalled'],repair_exhausted:['degraded','producer_repair_exhausted'],repair_stalled:['degraded','producer_repair_stalled'],failed:['failed','producer_failed'],blocked:['failed','producer_blocked'],
  held_by_delivery:['degraded','producer_held'],unconfirmed:['unknown','producer_unconfirmed'],coverage_unknown:['unknown','producer_coverage_unknown'],unreadable:['unknown','producer_unreadable']}[status]||['unknown','producer_unreadable'];
 // A recoverable stop resumes by itself: it is a wait until the Producer's own no-progress window has passed. A proof-gated stop waits for an identity decision.
 const since=Date.parse(facts?.sinceAt||'');
 const resumes=status==='failed'&&!(stopCode==='producer_identity_unresolved'&&chain?.proofGated===true)&&Number.isFinite(since)&&view.now-since<=MonitorPolicy.THRESHOLDS.producerNoProgressMs;
 const readable=status!=='unreadable'&&status!=='held_by_delivery';
 const lastSuccessAt=status==='current'?integrationTime(run?.completedAt):null;
 const reason=readable?reasonOf():null;
 return {...integrationEntry('canonical_producer','capability',resumes?'waiting':mapped[0],mapped[1],lastSuccessAt,null),status,
  generation:readable&&Number.isInteger(facts?.generation)?facts.generation:null,publishedAt:readable?integrationTime(facts?.publishedAt):null,
  progressAt:readable?integrationTime(facts?.progressAt):null,processed:readable?count(run?.processed):null,unitCount:readable?count(run?.unitCount):null,failedUnits:readable?count(run?.failed):null,
  clockState:facts&&!facts.error&&typeof facts.clockState==='string'?facts.clockState:null,
  coverage:readable?count(facts?.coverage):null,repair:readable&&facts?.repair?.open===true?facts.repair.state:null,phaseA:readable?count(facts?.repair?.phaseA):null,phaseB:readable?count(facts?.repair?.phaseB):null,
  recoveredSources:readable?count(facts?.settlement?.recoveredSources):null,recoveredFilms:readable?count(facts?.settlement?.recoveredFilms):null,unannounced:readable?count(facts?.settlement?.unannounced):null,unannouncedOlder:readable?count(facts?.settlement?.unannouncedOlder):null,
  reason,nextAttemptAt:reason&&status==='failed'?integrationTime(chain?.nextAttemptAt):null,noProgressHours:status==='stalled'&&Number.isFinite(verdict?.facts?.noProgressHours)?verdict.facts.noProgressHours:null};
}
// AIR-981 U2. «Обогащение персон»: ONE row of the footer for Person Enrichment, a SEPARATE source (never folded into the resolver or the Producer row). Nothing is judged here: the verdict is the shared
// read model's `state` (src/person-enrichment-status.js, the same one Events and the Monitor use) mapped to the footer vocabulary. `view` is {status, tickProgressAt} or null (the read could not be made).
//   model state          footer state / code                  reading
//   not_activated        off      / person_not_activated      production default (the person scope row is absent): calm, not an error
//   disabled             off      / person_disabled           an owner switch
//   paused               waiting  / person_paused             the shared Catalog Enrichment control is paused/inactive (a decision, not a fault)
//   bootstrapping        running  / person_bootstrapping      the first walk over the existing Persons
//   active/progressing   running  / person_active             recent Person progress of the executor
//   active (otherwise)   waiting  / person_between_runs       due work, the next executor slice takes it
//   idle                 healthy  / person_idle               no due work (never required to be exhausted: backlog and coverage are shown, not judged)
//   idle/backoff_wait    waiting  / person_backoff_wait       every remaining unit is backed off
//   stale                degraded / person_stale              due work and no Person progress for 2 h (needs attention, not a hard stop)
//   stuck                degraded / person_stuck              due work and no Person progress for 6 h
//   failing              degraded / person_failing            only backed-off units after failures
//   unknown              unknown  / person_progress_unread | person_unreadable   never green; the reason is typed
// `failed` (red) is reserved for hard stops, as for the other rows. A count is a whole number or null (shown as «нет данных», never 0). The cursor, run ids and the raw reason code never leave this function.
// The footer shows person_stale as calm, and person_failing / person_stuck as a warning only when the Monitor's Person policy raises an issue (ADR 0302 amendment 2); the map is the base state.
const PERSON_STATE_MAP={not_activated:['off','person_not_activated'],disabled:['off','person_disabled'],paused:['waiting','person_paused'],bootstrapping:['running','person_bootstrapping'],active:['waiting','person_between_runs'],idle:['healthy','person_idle'],stale:['degraded','person_stale'],stuck:['degraded','person_stuck'],failing:['degraded','person_failing']};
function personIntegration(view,now=Date.now()){
 const status=view?.status&&typeof view.status==='object'?view.status:null;
 const count=value=>Number.isInteger(value)&&value>=0?value:null;
 const time=value=>{const at=integrationTime(value);return at&&Date.parse(at)<=now+5000?at:null;};
 const empty={status:'unreadable',names:{backlog:null,failing:null,complete:null},portraits:{backlog:null,failing:null,present:null},lowerBound:false,inboxPending:null,nextRetryAt:null,oldestDueAt:null,bootstrap:null,progressAt:null};
 const entry=(state,code,extra={})=>({...integrationEntry('person_enrichment','capability',state,code,extra.progressAt??null,null),...empty,...extra});
 if(!status||typeof status.state!=='string')return entry('unknown','person_unreadable');
 let mapped=PERSON_STATE_MAP[status.state];
 if(status.state==='active'&&status.reasonCode==='progressing')mapped=['running','person_active'];
 if(status.state==='idle'&&status.reasonCode==='backoff_wait')mapped=['waiting','person_backoff_wait'];
 if(status.state==='unknown'||!mapped)return entry('unknown',status.reasonCode==='progress_unread'?'person_progress_unread':'person_unreadable',{status:'unknown'});
 // The numbers of an off state carry no meaning (no scope, or a switch): they are null there, as the model already returns them.
 const progressAt=time(view.tickProgressAt);
 // Whether due, stale or failing work is a stop is the Monitor's judgement (ADR 0211 Addendum 1): without an issue the row is a wait.
 if(mapped[0]==='degraded'&&typeof MonitorPolicy!=='undefined'&&!MonitorPolicy.evaluatePersonEnrichment(status,now,{personProgressAt:view.tickProgressAt??null,personClosedAt:view.tickClosedAt??null}).issues.length)mapped=['waiting',mapped[1]];
 return entry(mapped[0],mapped[1],{status:status.state,progressAt,
  names:{backlog:count(status.names?.backlog),failing:count(status.names?.failing),complete:count(status.names?.complete)},
  portraits:{backlog:count(status.portraits?.backlog),failing:count(status.portraits?.failing),present:count(status.portraits?.presentPersons)},
  lowerBound:status.bounds?.lowerBound===true,inboxPending:count(status.inbox?.pending),nextRetryAt:integrationTime(status.nextRetryAt)||null,oldestDueAt:integrationTime(status.oldestDueAt)||null,
  bootstrap:['none','running','done'].includes(status.bootstrap?.state)?status.bootstrap.state:null});
}
// The footer's one Person read: the shared model, SHALLOW (deep:false, never the unbounded scans), fed with the two bounded inputs of CatalogEnrichmentStore.readPersonStatusInputs. A failed input read is not a failed
// footer: the model then answers `shared_lane_unreadable`/`progress_unread` for the states that need them. Reads only; no external call.
async function footerPersonView(env,nowMs){
 const now=new Date(nowMs).toISOString();
 let inputs={sharedLane:null,tickProgressAt:null};
 try{inputs=await CatalogEnrichmentStore.readPersonStatusInputs(env,{now});}catch{/* the lane stays unread: typed unknown below, never healthy */}
 return {status:await PersonEnrichmentStatus.readPersonEnrichmentStatus(env,{now,sharedLane:inputs.sharedLane,tickProgressAt:inputs.tickProgressAt,tickClosedAt:inputs.tickClosedAt??null,deep:false}),tickProgressAt:inputs.tickProgressAt,tickClosedAt:inputs.tickClosedAt??null};
}
// The footer's one Producer read: the shared Monitor reader (three indexed D1 statements, nothing while the delivery hold is on) with the clock the Monitor
// stored on its D1 control row, judged by the reader verdict of the same policy. The clock is only read, never written, and a read never dates progress by
// itself: a missing, stale or unreadable clock cannot renew the no-progress window or restore a first-tick grace (MonitorPolicy.canonicalProducerClock,
// readOnly). Answers undefined where the Producer, the Monitor or D1 is not part of this Worker (the row is then absent).
async function footerProducerView(env,readMonitorState,now){
 const state=await Promise.resolve().then(readMonitorState).then(doc=>({readable:true,doc}),()=>({readable:false,doc:null}));
 const stored=state.doc?.canonicalProducer&&typeof state.doc.canonicalProducer==='object'?state.doc.canonicalProducer:null;
 const facts=await Monitor.canonicalProducerFacts(env,now,stored,{readOnly:true,previousReadable:state.readable});
 if(facts===null)return undefined;
 return {facts,now,verdict:facts.error?null:MonitorPolicy.evaluateCanonicalProducerReader(facts,now)};
}
// Owner rule of 27 Dec 2026 (ADR 0302 amendment 2): the footer warns only when an automation has stopped and cannot progress by itself. A failed attempt
// that the next scheduled start or retry repeats is a wait while the last success is inside the staleness limit; past it the same failure is shown.
// Watchlist and Ratings run four times a day (Letterboxd Sync slots), so their failed attempts are shown after 12 hours without a success (owner decision of 27 Dec 2026).
const LETTERBOXD_RETRY_MS=12*3600000;
function integrationRetried(entry,now,windowMs=INTEGRATION_STALE_MS){
 const at=Date.parse(entry.lastSuccessAt||'');
 return ['failed','degraded'].includes(entry.state)&&Number.isFinite(at)&&now-at<=windowMs?{...entry,state:'waiting'}:entry;
}
function integrationHealth({producer,person,enrichment=null,sync,ratings,enabled,report,continuation,discoveryStatus,discoveryQueue=null,run,live,now,watchlistIngest,watchlistMembership=null,ratingsRun=null,ratingsBlocked=null,ratingsUnread=false,recentRuns=null,queue=null,predictionClock=null,slices=null,queueNotRead=false}){
 const age=value=>{const at=integrationTime(value);return at?now-Date.parse(at):null;};
 const fresh=value=>age(value)>INTEGRATION_STALE_MS?'stale':'healthy',freshCode=value=>fresh(value)==='stale'?'stale':'ok';
 const watchlistSuccess=[sync?.stage==='complete'&&!sync.error?integrationTime(sync.updatedAt):null,integrationTime(report?.watchlistUpdatedAt),integrationTime(watchlistIngest?.lastSuccessAt)].filter(Boolean).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1)||null;
 const watchlistFailure=integrationTime(watchlistIngest?.failedAt);
 const watchlist=(()=>{
  // Under D1 Watchlist authority the snapshot pointer is the success clock. EPG sync.updatedAt is a different pipeline and must not make a failed or skipped scan look current.
  if(watchlistMembership&&watchlistMembership.authority!=='epg'&&watchlistMembership.authority!=='legacy'){
   if(watchlistMembership.authority!=='d1')return integrationEntry('letterboxd_watchlist','source','unknown',watchlistMembership.authority==='held'?'watchlist_held':watchlistMembership.authority==='malformed'?'watchlist_unavailable':'no_data',null,null);
   const success=integrationTime(watchlistMembership.lastSuccessAt),attemptAt=integrationTime(watchlistMembership.lastAttemptAt),attempt=watchlistMembership.lastAttemptOutcome,reason=watchlistMembership.lastAttemptReason;
   const ok=attempt==='committed'||attempt==='no_change';
   if(attempt&&!ok&&attemptAt&&(!success||Date.parse(attemptAt)>Date.parse(success))){
    const code=attempt==='rate_limited'?(reason==='upstream_cooldown'?'watchlist_cooldown':reason==='http_429'?'watchlist_http_429':'watchlist_rate_limited'):attempt==='unavailable'?(reason==='challenge'?'watchlist_challenge':'watchlist_unavailable'):attempt==='incomplete'?'watchlist_incomplete':'watchlist_failed';
    return integrationRetried(integrationEntry('letterboxd_watchlist','source',attempt==='rate_limited'||attempt==='incomplete'?'degraded':'failed',code,success,attemptAt),now,LETTERBOXD_RETRY_MS);
   }
   if(!success)return integrationEntry('letterboxd_watchlist','source','unknown','no_data',null,null);
   return integrationEntry('letterboxd_watchlist','source',fresh(success),freshCode(success),success,null);
  }
  if(watchlistFailure&&(!watchlistSuccess||Date.parse(watchlistFailure)>Date.parse(watchlistSuccess)))return integrationRetried(integrationEntry('letterboxd_watchlist','source','failed','watchlist_failed',watchlistSuccess,watchlistFailure),now,LETTERBOXD_RETRY_MS);
  if(sync?.error&&/watchlist/i.test(sync.error))return integrationRetried(integrationEntry('letterboxd_watchlist','source','failed','watchlist_failed',integrationTime(report?.watchlistUpdatedAt)||watchlistSuccess,integrationTime(sync.updatedAt)),now,LETTERBOXD_RETRY_MS);
  if(sync?.stage==='complete'&&!sync.error)return integrationEntry('letterboxd_watchlist','source',fresh(sync.updatedAt),freshCode(sync.updatedAt),integrationTime(sync.updatedAt),null);
  if(sync&&['metadata','epg'].includes(sync.stage)&&!sync.error){const elapsed=age(sync.updatedAt);return elapsed!=null&&elapsed<15*60000?integrationEntry('letterboxd_watchlist','source','running','running',watchlistSuccess,null):integrationEntry('letterboxd_watchlist','source','degraded','watchlist_stuck',watchlistSuccess,integrationTime(sync.updatedAt));}
  if(sync?.error){const prior=integrationTime(report?.watchlistUpdatedAt);if(!prior)return integrationEntry('letterboxd_watchlist','source','unknown','no_data',null,null);return integrationEntry('letterboxd_watchlist','source',fresh(prior),freshCode(prior),prior,null);}
  return integrationEntry('letterboxd_watchlist','source','unknown','no_data',null,null);
 })();
 // Current ratings health comes from the Diary run when the separate pipeline is on, otherwise from the routine EPG commit's sync.json fields.
 // The retired ratings-only refresh document is not part of the current footer (AIR-951); the stored document is left in place.
 const ratingEvents=[],ratingPending=sync?.stage==='complete'&&Array.isArray(sync.ratingPending)&&sync.ratingPending.length>0;
 if(integrationTime(sync?.ratingObservedAt))ratingEvents.push({at:integrationTime(sync.ratingObservedAt),ok:true});
 if(typeof sync?.ratingError==='string'&&sync.ratingError&&integrationTime(sync.updatedAt))ratingEvents.push({at:integrationTime(sync.updatedAt),ok:false,code:ratingsMessageCode(sync.ratingError)});
 ratingEvents.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)||(a.ok===b.ok?0:a.ok?-1:1));
 const latestRating=ratingEvents.at(-1),ratingSuccess=ratingEvents.filter(item=>item.ok).at(-1)?.at||null,ratingFailureAt=ratingEvents.filter(item=>!item.ok).at(-1)?.at||null;
 const ratingsSource=(()=>{
  const entry=(state,code,success,failure,extra={})=>({...integrationEntry('letterboxd_ratings','source',state,code,success,failure),...extra,manualRefreshEnabled:!!enabled});
  const pendingSince=integrationTime(sync?.updatedAt);
  // Under the permanent separate pipeline (ADR 0074) the ratings run record decides once migration is complete.
  // An incomplete migration is fail-closed: the EPG commit's old rating fields do not stand in for a Diary read.
  if(ratingsUnread||ratingsBlocked?.storage==='unavailable')return entry('unknown','ratings_unreadable',null,null,{pipeline:'blocked',storage:ratingsBlocked?.storage||'unavailable'});
  if(ratingsBlocked?.storage==='held')return entry('degraded','ratings_held',null,null,{pipeline:'blocked',storage:'held'});
  if(ratingsBlocked)return entry('degraded','ratings_storage_unsupported',null,null,{pipeline:'blocked',storage:ratingsBlocked.storage});
  if(ratingsRun){
   if(ratingsRun.state==='ok')return entry(fresh(ratingsRun.lastSuccessAt),freshCode(ratingsRun.lastSuccessAt),ratingsRun.lastSuccessAt,ratingsRun.lastFailureAt,{pipeline:'separate'});
   const run=entry(ratingsRun.state,ratingsRun.code,ratingsRun.lastSuccessAt,ratingsRun.lastFailureAt,{pipeline:'separate'});
   // `ratings_pending` is an isolated or abandoned run: it needs the owner, so it is never a wait.
   return ratingsRun.code==='ratings_pending'?run:integrationRetried(run,now,LETTERBOXD_RETRY_MS);
  }
  if(ratingPending&&(!latestRating||latestRating.ok&&(!pendingSince||Date.parse(latestRating.at)<=Date.parse(pendingSince))))return entry('degraded','ratings_pending',ratingSuccess,ratingFailureAt,{pendingSince});
  if(!latestRating)return entry('unknown','no_data',null,null);
  if(!latestRating.ok)return integrationRetried(entry(latestRating.code==='ratings_failed'?'failed':'degraded',latestRating.code,ratingSuccess,ratingFailureAt),now,LETTERBOXD_RETRY_MS);
  return entry(fresh(ratingSuccess),freshCode(ratingSuccess),ratingSuccess,ratingFailureAt);
 })();
 const epgPublication=epgPublicationState(sync,report),epgSuccess=epgPublication.publishedAt,epgAttempt=epgPublication.attempt;
 const epg=(()=>{
  const entry=(...args)=>({...integrationEntry('epg','source',...args),runId:epgPublication.runId});
  if(epgAttempt.outcome==='complete')return entry(fresh(epgSuccess),freshCode(epgSuccess),epgSuccess,null);
  if(epgAttempt.outcome==='recovered')return {...entry(fresh(epgSuccess),freshCode(epgSuccess),epgSuccess,null),lastAttempt:{outcome:'recovered',code:epgAttempt.code}};
  if(epgAttempt.outcome==='failed')return entry('failed',epgAttempt.code,epgSuccess,epgAttempt.at);
  if(epgAttempt.outcome==='running'){const elapsed=age(sync.updatedAt);return elapsed!=null&&elapsed<15*60000?entry('running','running',epgSuccess,null):entry('degraded','epg_failed',epgSuccess,integrationTime(sync.updatedAt));}
  if(epgAttempt.outcome==='unproven')return entry('unknown','epg_unproven',epgSuccess,null);
  return entry('unknown','no_data',epgSuccess,null);
 })();
 const reportRunId=report?.runId||null,resolverConfirmed=[];
 if(discoveryStatus?.stage==='complete'&&!discoveryStatus.error){const at=integrationTime(discoveryStatus.finishedAt||discoveryStatus.at);if(at)resolverConfirmed.push({at,current:resolverMatches(discoveryStatus.programmeRunId,reportRunId)});}
 if(continuation?.stage==='complete'){const at=integrationTime(continuation.at);if(at)resolverConfirmed.push({at,current:resolverMatches(continuation.programmeRunId,reportRunId)});}
 const byTime=(a,b)=>Date.parse(a)-Date.parse(b),priorResolverSuccess=resolverConfirmed.map(item=>item.at).sort(byTime).at(-1)||null;
 const resolverProgress=()=>{const elapsed=age(continuation?.at);return integrationEntry('resolver','source',elapsed>INTEGRATION_STALE_MS?'stale':'running',elapsed>INTEGRATION_STALE_MS?'stale':'running',priorResolverSuccess,null);};
 // A chunk_budget backlog (the shared classification says work is owed) is a discovery wait gate, not a live writer. Waiting is not attention. The stall code
 // means a same-generation batch was stored and none newer than the gate was. A missing status, an unusable
 // checkpoint or batch time, or a batch from another generation is unknown evidence, not that code, and the
 // code never asserts an external usage quota or a ChatGPT Task miss. AIR-598: whether work is owed and eligible comes only from the shared
 // classification (`discoveryQueue`), never from a ledger count: a series proven drained never reaches this function.
 const q=discoveryQueue&&typeof discoveryQueue==='object'?discoveryQueue:null;
 const chunkBudgetRecognition=()=>{
  const skew=5*60*1000,skewed=value=>Number.isFinite(value)&&value>now+skew;
  const checkpoint=integrationTime(continuation?.at),checkpointMs=checkpoint?Date.parse(checkpoint):NaN,gate=integrationTime(continuation?.nextCatchUpAt),gateMs=gate?Date.parse(gate):NaN;
  const batchAt=integrationTime(discoveryStatus?.finishedAt),batchMs=batchAt?Date.parse(batchAt):NaN;
  const pinned=continuation?.programmeRunId,published=reportRunId,sameGeneration=!!(pinned&&published&&pinned===published);
  const statusGeneration=discoveryStatus?.programmeRunId,batchSameGeneration=!!(statusGeneration&&pinned&&published&&statusGeneration===pinned&&statusGeneration===published);
  const later=(a,b)=>[a,b].filter(Boolean).sort((x,y)=>Date.parse(x)-Date.parse(y)).at(-1)||null;
  const success=later(priorResolverSuccess,checkpoint&&!skewed(checkpointMs)?checkpoint:null);
  const entry=(state,code,extra={})=>({...integrationEntry('resolver','source',state,code,success,null),lastBatchAt:batchSameGeneration&&batchAt&&!skewed(batchMs)?batchAt:null,...extra});
  if(continuation?.retryAt&&Date.parse(continuation.retryAt)>now)return integrationRetried(integrationEntry('resolver','source','degraded','resolver_backoff',success,checkpoint),now);
  if(skewed(checkpointMs)||skewed(batchMs))return entry('unknown','no_data');
  if(continuation?.remainingChunks>0)return resolverProgress();
  const epgSettled=['complete','recovered'].includes(epgAttempt.outcome),exhausted=continuation?.remainingChunks===0;
  if(!sameGeneration||!epgSettled||!exhausted||!Number.isFinite(gateMs))return entry('waiting','resolver_waiting');
  if(gateMs>now)return entry('waiting','resolver_waiting',{gateAt:gate});
  const graceEnd=resolverProgressGraceEnd(gateMs);
  if(graceEnd==null||now<=graceEnd)return entry('waiting','resolver_waiting',{gateAt:gate});
  if(batchSameGeneration&&Number.isFinite(batchMs)&&batchMs>gateMs)return entry('waiting','resolver_waiting',{gateAt:gate});
  if(!Number.isFinite(checkpointMs)||!batchSameGeneration||!Number.isFinite(batchMs))return entry('unknown','no_data');
  if(q?.eligible!==true)return entry('waiting','resolver_waiting',{gateAt:gate});
  return entry('degraded','resolver_no_recent_progress',{gateAt:gate});
 };
 // AIR-598: the row maps the shared classification (src/discovery.js `discoveryQueueState`, the same one the Monitor, the Events report and the operational
 // status use) to its presentation. A queue proven empty reads «очередь пуста» with the time of its proof, whatever gate the drained continuation still carries;
 // the EPG-priority pause and a generation handoff are waits; an unconfirmed state is unknown, never empty and never a backlog.
 const resolverEntry=(state,code,success,failure,extra={})=>({...integrationEntry('resolver','source',state,code,success,failure),lastBatchAt:null,queueState:q?.state??null,queueReason:q?.reason??null,...extra});
 const resolver=(()=>{
  if(!q)return resolverEntry('unknown','no_data',null,null);
  if(q.state==='empty'){const at=integrationTime(q.provenAt)||integrationTime(q.lastChunkAt)||integrationTime(q.checkpointAt);return resolverEntry('healthy','queue_empty',at,null,{provenAt:at,proof:q.proof});}
  // A writer with no proven owed work (the idle handoff settle on a drained series) is at work: the age of the untouched continuation says nothing about it.
  if(q.state==='running'&&q.owed!==true)return resolverEntry('running','running',priorResolverSuccess,null);
  if(q.state==='running')return {...resolverProgress(),queueState:q.state,queueReason:q.reason};
  if(q.state==='paused')return resolverEntry('waiting','resolver_epg_priority',priorResolverSuccess,null);
  if(q.state==='failed')return resolverEntry('failed','resolver_failed',priorResolverSuccess,integrationTime(continuation?.at));
  if(q.state==='blocked')return q.reason==='missing_secret'?resolverEntry('degraded','resolver_unconfigured',priorResolverSuccess,null):resolverEntry('failed','resolver_failed',priorResolverSuccess,integrationTime(continuation?.at));
  if(q.state==='backlog'){
   if(q.reason==='backoff')return integrationRetried(resolverEntry('degraded','resolver_backoff',priorResolverSuccess,integrationTime(continuation?.at)),now);
   if(q.reason==='chunk_budget')return {...chunkBudgetRecognition(),queueState:q.state,queueReason:q.reason};
   return {...resolverProgress(),queueState:q.state,queueReason:q.reason};
  }
  if(['authority_loading','generation_mismatch','generation_handoff','gate_generation_moved'].includes(q.reason))return resolverEntry('waiting','resolver_handoff',priorResolverSuccess,null);
  return resolverEntry('unknown','resolver_unconfirmed',priorResolverSuccess,null);
 })();
 const predictions=predictionCapabilityHealth({run,live,now,recentRuns,queue,clock:predictionClock,slices,queueNotRead});
 const sources=[watchlist,ratingsSource,epg,resolver,...(producer===undefined?[]:[producerIntegration(producer)]),...(person===undefined?[]:[personIntegration(person,now)]),...(enrichment?[enrichment]:[]),predictions];
 const failed=sources.filter(item=>item.state==='failed').length,attention=sources.filter(item=>!['healthy','off','running','waiting'].includes(item.state)).length;
 return {aggregate:failed?'failed':attention?'attention':'healthy',attentionCount:attention,failedCount:failed,sources};
}
// AIR-1157 (ADR 0303, ADR 0302 decision 3): which pause holds each footer source. `enrichment` has no row of its own: only «stop all» holds it. A source
// that is not listed is not a process and is never marked.
const FOOTER_PAUSE_PROCESS=Object.freeze({letterboxd_watchlist:'letterboxd',letterboxd_ratings:'letterboxd',epg:'epg',resolver:'discovery',canonical_producer:'producer',person_enrichment:'people',catalog_enrichment:'enrichment',predictions:'predictions'});
// The footer rows under the owner's pause. `read` is the answer of BackgroundPause.readBackgroundPause, or null when the read failed or timed out. A held row that
// was calm is `off`/`background_paused`; a failed, degraded, stale or unknown row keeps its state and code and is also marked `paused`, so a pause never hides
// that something is broken. A row already off keeps its own reason.
// An unread pause takes every calm state away. No table (0110 not applied): nothing is held, as the Worker behaves.
function footerPauseHeld(read,id){
 const process=FOOTER_PAUSE_PROCESS[id],rows=read?.rows;
 return !!process&&(rows?.all?.paused===true||rows?.[process]?.paused===true);
}
function footerPausedIntegrations(integrations,read){
 const unread=read===null,stoppedAll=read?.rows?.all?.paused===true;
 const sources=integrations.sources.map(source=>{
  if(!FOOTER_PAUSE_PROCESS[source.id]||source.state==='off')return source;
  if(footerPauseHeld(read,source.id)){const {nextAttemptAt:_next,...row}=source;return ['healthy','running','waiting'].includes(source.state)?{...row,state:'off',code:'background_paused',paused:true}:{...row,paused:true};}
  return unread&&['healthy','running','waiting'].includes(source.state)?{...source,state:'unknown',code:'background_pause_unreadable'}:source;
 });
 const failed=sources.filter(item=>item.state==='failed').length,attention=sources.filter(item=>!['healthy','off','running','waiting'].includes(item.state)).length;
 return {...integrations,aggregate:integrations.aggregate==='unknown'?'unknown':failed?'failed':attention?'attention':'healthy',attentionCount:integrations.attentionCount===null?null:attention,failedCount:integrations.failedCount===null?null:failed,sources,...(stoppedAll?{stoppedAll:true}:{})};
}
// No planned time for a held row: nothing starts it. An unread pause holds every start (ADR 0303), so no time is promised then.
function footerPausedSchedule(next,read,sources){
 if(read===null)return {};
 const keys={watchlist:'letterboxd_watchlist',ratings:'letterboxd_ratings',epg:'epg',resolver:'resolver',producer:'canonical_producer',metadata:'catalog_enrichment'};
 const out=Object.fromEntries(Object.entries(next).filter(([key])=>!footerPauseHeld(read,keys[key])));
 // The «Метаданные» card mixes Films and people: with people held, the Films' time would read as the whole card's.
 if((sources||[]).find(source=>source.id==='person_enrichment')?.paused)delete out.metadata;
 // The Producer's fallback time is the next EPG publication: a held programme brings none.
 if(footerPauseHeld(read,'epg')&&!(sources||[]).find(source=>source.id==='canonical_producer')?.nextAttemptAt)delete out.producer;
 return out;
}
// A source the footer reads. The footer is a dashboard of many sources and must stay readable when one of them is not: a read that fails or does not answer
// in time leaves that source `null` and is named in `degraded`, and everything that needs it becomes unknown (null, shown as «нет данных»), never 0. Without
// the guard one closed source (for example the Discovery ledger while its transfer is `loading`, which fails closed with `discovery_incomplete` by design)
// turned the whole route into the Worker's generic 502.
const FOOTER_SOURCE_TIMEOUT_MS=10000;
// ADR 0315: the hourly summary writer has no visitor waiting, and its sources take longer while the tick runs. A visitor's limit is unchanged.
const DISPLAY_SOURCE_TIMEOUT_MS=60000;
const FOOTER_NOTE_CLASS=/^(timeout|unavailable|held|unsupported|film_person_unavailable|film_person_generation_moved|failed)$/;
// AIR-993. Why a source failed, as fixed vocabulary only: without it a failed source cannot be told apart from an overloaded D1 or an exhausted
// per-invocation limit. No text of a message reaches the log (a JSON parse error quotes the stored record): only a class and the first code-like token.
const FOOTER_CAUSES=[['json',/JSON|Unexpected (token|end|non-whitespace)/],['invocation_limit',/too many (api requests|subrequests|queries)/i],['d1_overloaded',/overloaded|too many requests|queued for too long/i],['memory',/exceeded.*memory|memory limit/i],['timeout',/timed? ?out|timeout|exceeded.*(time|limit)/i],['connection',/network connection lost|connection (lost|reset|closed)/i],['sql',/no such (table|column)|syntax error|SQLITE_|too many SQL variables|statement too long|too big/i]];
function footerFailureCause(error){
 try{
  const texts=[],codes=[];
  for(let at=error,depth=0;at&&depth++<4;at=at.cause){
   texts.push(at?.name==='SyntaxError'?'JSON':String(at?.message??at));
   if(typeof at?.code==='string'&&/^[a-z][a-z0-9_]{0,40}$/.test(at.code))codes.push(at.code);
  }
  const text=texts.join(' < ');
  return {cause:FOOTER_CAUSES.find(([,pattern])=>pattern.test(text))?.[0]??'other',...(codes.length?{code:codes[0]}:{})};
 }catch{return {cause:'other'};}
}
function footerSourceNote(source,kind,started,stage,error){
 const name=/^[a-z_]{1,40}$/.test(String(source))?source:'source';
 const failure=FOOTER_NOTE_CLASS.test(kind)?kind:'failed';
 const place=/^(opening|closing|storage|guard)$/.test(stage)?stage:'guard';
 try{console.log(JSON.stringify({event:'footer_source_degraded',source:name,class:failure,stage:place,elapsedMs:Math.max(0,Date.now()-(started||Date.now())),...(error?footerFailureCause(error):{})}));}catch{/* a log line is never part of the answer */}
}
function footerGuard(env,degraded,stages={},atLeast=0){
 const limit=Math.max(atLeast,Number(env?.FOOTER_SOURCE_TIMEOUT_MS)>0?Number(env.FOOTER_SOURCE_TIMEOUT_MS):FOOTER_SOURCE_TIMEOUT_MS);
 return async(name,load)=>{
  let timer=null;
  const started=Date.now();
  try{
   const pending=Promise.resolve().then(load);
   if(typeof setTimeout!=='function')return await pending;
   return await Promise.race([pending,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('footer_source_timeout')),limit);
    // A host without clearTimeout (a test context that exposes only setTimeout) must not be kept alive by a timer nobody can clear.
    if(typeof clearTimeout!=='function'&&timer&&typeof timer.unref==='function')timer.unref();
   })]);
  }catch(error){
   const kind=error?.code==='footer_source_timeout'||error?.message==='footer_source_timeout'?'timeout':(typeof error?.code==='string'&&/^[a-z][a-z0-9_]{0,40}$/.test(error.code)?error.code:'failed');
   footerSourceNote(name,kind,started,'guard',error);
   // A transient Film/Person storage fault is one source. It must not blank the rest of the footer, and it must not be read from the frozen R2 mirrors. A structural refusal still fails the route closed.
   if(error?.temporary===true&&['film_person_unavailable','canonical_read_unavailable'].includes(error?.code)){if(!degraded.includes(name))degraded.push(name);return null;}
   if(['film_person_held','film_person_unavailable','film_person_generation_moved','canonical_read_unavailable','canonical_read_not_authoritative'].includes(error?.code))throw error;
   if(!degraded.includes(name))degraded.push(name);return null;
  }
  finally{stages[name]=Date.now()-started;if(timer!==null&&typeof clearTimeout==='function')clearTimeout(timer);}
 };
}
// The published programme and watchlist of a D1 generation, read with SELECTs only and fenced at the pinned generation. `loadJSON` reads the same documents
// without writing; R2 compatibility mirrors are reconciled by the EPG writer, not by a status GET.
// `sealed` skips the completed read (the shows Discovery assigned to the run): for a reader of the stored counters only.
async function footerPublishedDocument(pinned,key,{sealed=false}={}){
 if(pinned.epgPin?.authority==='d1'&&typeof PublishedEpg!=='undefined'){
  const run=pinned.epgPin.programmeRunId;
  if(!run)return null;
  return PublishedEpg[sealed?'readSealedDocumentAt':'readDocumentAt'](pinned,run,key==='watchlist.json'?'watchlist':'programme',pinned.epgPin.generation);
 }
 return loadJSON(pinned,key);
}
function canonicalCatalogReadRefusal(error){
 return ['film_person_held','film_person_unavailable','film_person_generation_moved','canonical_read_unavailable','canonical_read_not_authoritative'].includes(error?.code)
  ?json({error:'storage_unavailable',reason:error.code},503):null;
}
function canonicalIdentityIds(values){
 const ids=new Set();
 const add=id=>{if(id!=null&&id!=='')ids.add(String(id));};
 for(const value of values||[]){
  if(!value||typeof value!=='object')continue;
  if(Array.isArray(value.films)){for(const film of value.films)add(film?.id);continue;}
  for(const [key,item] of Object.entries(value)){
   add(key);
   if(item&&typeof item==='object'&&!Array.isArray(item))add(item.id);
  }
 }
 return [...ids];
}
// AIR-994. The ids the footer asks the canonical Film/Person reader to identify. The footer reads the metadata only through catalogLidTmdb, which bridges a Letterboxd id to a TMDB id (and honours a blocked
// identity); every consumer resolves a `tmdb_<n>` id from the id itself (footerIdentity, catalogMatchedTmdb) and never reads its metadata record. A `tmdb_<n>` id adds nothing but the alias of a Letterboxd id that
// is itself asked (and is resolved by its own claim), so it is not requested: the set is bounded by the Letterboxd-keyed records, not by the whole catalog (the legacy index adds every Personal key on top of 18,800
// catalog ids, which crossed TITLE_READ_MAX_FILMS at ~20,400 unique ids while the same data answered 200 on the film_id route).
const FOOTER_TMDB_KEY=/^tmdb_[1-9]\d*$/;
function footerMetadataIds(values){return canonicalIdentityIds(values).filter(id=>!FOOTER_TMDB_KEY.test(id));}
// AIR-519. The footer reads the four large documents (view index, catalog, programme, watchlist) one after another and keeps of each only the fields its
// blocks read, so at most one of them is held whole at a time. Read together and kept whole they were about 60 MB of heap per request; overlapping
// requests of the same isolate then exceeded the Worker memory limit. A projection keeps every value it copies unchanged: the counts are the same.
const FOOTER_INDEX_FIELDS=['id','watched','actualRating','watchlist','prediction','fingerprintHash','impactFeatures'];
const FOOTER_FILM_FIELDS=['id','tmdbId','canonicalIdentity','catalogOnly','genres','epgLastAiring'];
function footerPick(value,fields){
 if(!value||typeof value!=='object'||Array.isArray(value))return value;
 const out={};
 for(const field of fields)if(Object.hasOwn(value,field))out[field]=value[field];
 return out;
}
// The view index: the facts and the prediction the collection, recommendation and coverage blocks read (fingerprint text, mood facets and the like are not).
function footerIndexProjection(index){
 if(!footerPlainObject(index))return index;
 const out={};
 for(const [id,item] of Object.entries(index))out[id]=footerPick(item,FOOTER_INDEX_FIELDS);
 return out;
}
// A catalog or programme film: identity, the genres the freshness rule reads and its showings. Under the completed-only rule (an authoritative D1 run)
// the coverage takes the showings of a catalog film from the programme, never from the record, so the record's own showings are not kept.
// A showing is read only by filmIsHot, which reads only its `start`, so a projected showing keeps `start` alone.
function footerShows(shows){return Array.isArray(shows)?shows.map(show=>show&&typeof show==='object'?{start:show.start}:show):shows;}
function footerFilmProjection(film,keepShows){
 const out=footerPick(film,FOOTER_FILM_FIELDS);
 if(out&&typeof out==='object'&&keepShows&&Object.hasOwn(film,'shows'))out.shows=footerShows(film.shows);
 return out;
}
function footerCatalogProjection(catalog,keepShows){
 if(!footerPlainObject(catalog))return catalog;
 const out={};
 for(const [id,film] of Object.entries(catalog))out[id]=footerFilmProjection(film,keepShows);
 return out;
}
// The programme: its counters and stats, member films with their showings and non-member showings. Titles, people and posters are not read.
function footerProgrammeProjection(report){
 if(!footerPlainObject(report))return report;
 const out={...report};
 if(Array.isArray(report.films))out.films=report.films.map(film=>footerFilmProjection(film,true));
 if(Array.isArray(report.catalogFilms))out.catalogFilms=report.catalogFilms.map(film=>{const kept=footerPick(film,['id','tmdbId','shows']);if(kept&&typeof kept==='object'&&Object.hasOwn(kept,'shows'))kept.shows=footerShows(kept.shows);return kept;});
 return out;
}
function footerWatchlistProjection(watchlist){
 if(!footerPlainObject(watchlist)||!Array.isArray(watchlist.films))return watchlist;
 return {...watchlist,films:watchlist.films.map(film=>footerPick(film,['id','tmdbId']))};
}
// D1 metadata: the footer bridges a Letterboxd id to a TMDB id and honours a blocked identity (catalogLidTmdb); posters, titles and urls are not read.
function footerMetadataProjection(metadata){
 if(!footerPlainObject(metadata))return metadata;
 const out={};
 for(const [id,record] of Object.entries(metadata))out[id]=footerPick(record,['id','tmdbId','identityBlocked']);
 return out;
}
// The view index the footer reads: what loadJSON answers for it (the R2 object, then the D1 forecasts and the D1 ratings laid over it), reduced to
// FOOTER_INDEX_FIELDS. The R2 object is read member by member and each entry projected as it is parsed, so the whole object (11 MB of JSON, about
// three times that parsed) is never held; at the d1 authorities its forecast and rating facts are replaced anyway. The overlays are the same calls
// loadJSON makes, without the mood facet the footer does not read; projection commutes with them because they only set or drop the projected fields.
// When a d1 authority owns a fact, its overlay drops that fact from every R2 entry and lays the D1 value over it, so the R2 copy is not kept at all
// (prediction facts while predictions are d1; watched, rating and watchlist while ratings are ready). The authority is read again after the overlays:
// one that moved in between fails the read (the index is then unknown, never counted from a half-dropped copy).
async function footerViewIndex(env,docs){
 // ADR 0183 / AIR-558: the index is always derived from D1 and the raw object is never read. The authority is checked again after the read.
 // Live Ratings overlay: PK IN of the published keys that were actually read (overlayFindsRatings), then
 // overlayFactView of the fact-bearing Personal rows so collection totals stay live when the EPG pin
 // failed and programme/watchlist are absent. A world without viewItems keeps derivedViewIndex.
 let derived;
 if(docs&&typeof overlayFindsRatings==='function'&&typeof findsRatingsOverlayReady==='function'&&findsRatingsOverlayReady()){
  // The footer keeps only FOOTER_INDEX_FIELDS, so no mood facet is derived for it.
  derived=await overlayFindsRatings(env,{catalog:docs.catalog,programme:docs.report,watchlist:docs.watchlist,metadata:docs.metadata},{moodFacet:null});
  if(typeof RatingsD1!=='undefined'&&typeof RatingsD1.overlayFactView==='function')derived=await RatingsD1.overlayFactView(env,derived);
 }else{
  derived=await derivedViewIndex(env,{moodFacet:null});
 }
 const stillOpen=(await PredictionD1.readPredictionAuthority(env?.DB??null,env))?.mode==='d1'&&(await RatingsD1.readRatingsAuthority(env?.DB??null,env))?.ready===true;
 if(!stillOpen){const error=new Error('footer_index_authority_moved');error.code='footer_index_authority_moved';throw error;}
 return footerIndexProjection(Object.fromEntries(Object.entries(derived).map(([id,item])=>[id,footerPick(item,FOOTER_INDEX_FIELDS)])));
}
// The Personal keys and facts of the `film_id` readers (footer index, enrichment view): the watched and rated Films of the relational Personal facts under their trusted keys, from the reader the legacy footer uses
// (`RatingsD1.overlayFactView`, pages of 300). `derivedViewIndex({ratingsOnly:true})` holds no fact: it is the gate, asked before and after the pages, so a Ratings domain that is not open or a recorded Stage A
// flip that is not open refuses with its typed code and is never counted as "no facts".
async function personalFactIndex(env,keys=null){
 const base=await derivedViewIndex(env,{ratingsOnly:true});
 const index=keys?await RatingsD1.factViewOfKeys(env,base,keys):await RatingsD1.overlayFactView(env,base);
 await derivedViewIndex(env,{ratingsOnly:true});
 return index;
}
// AIR-921 (ADR 0245 P17e): the footer's view index at the `film_id` route. The candidates are the published programme, catalog and watchlist ids (with each catalog Film's TMDB key) and every Personal key;
// their prediction facts are read through the view scope (the shared identity proof, the 0064 tables by canonical film.id, one route observation) and the Personal facts come from the Ratings domain. A key with
// neither fact is not listed. The projection is the legacy footer projection, so every block reads the same fields on both routes.
async function canonicalFooterIndex(env,scope,documents,stages=null){
 const started=Date.now(),timings={};
 const personal=await personalFactIndex(env);
 if(stages)stages.index_personal=Date.now()-started;
 const keys=new Set([...canonicalIdentityIds(documents),...Object.keys(personal||{})]);
 for(const doc of documents)if(doc&&typeof doc==='object'&&!Array.isArray(doc.films))for(const item of Object.values(doc))if(/^[1-9]\d{0,11}$/.test(String(item?.tmdbId??'')))keys.add('tmdb_'+item.tmdbId);
 for(const doc of documents)if(Array.isArray(doc?.films))for(const film of doc.films)if(/^[1-9]\d{0,11}$/.test(String(film?.tmdbId??'')))keys.add('tmdb_'+film.tmdbId);
 const answer=await scope.read([...keys],null,timings,{setWise:true});
 if(stages){stages.index_keys=keys.size;for(const [name,ms] of Object.entries(timings))stages['index_'+name]=ms;}
 const index={};
 for(const key of keys){
  const entry=answer.byKey[key]?.entry??null,own=personal?.[key];
  if(entry||own)index[key]=footerPick({...(entry||{}),...(own||{})},FOOTER_INDEX_FIELDS);
 }
 return footerIndexProjection(index);
}
// A block computed from sources that were read: a malformed stored record (a queue without `pending`, a run without `selectedIds`) leaves that block
// unknown and names it in `degraded`; it does not turn the whole footer into a 502.
function footerCompute(degraded,name,compute,fallback){
 try{return compute();}
 catch{if(!degraded.includes(name))degraded.push(name);return fallback;}
}
// AIR-1152: the «Фильмы из „Находок“» funnel of the footer details, from the one ledger pass the recognition part already makes. Every number counts the
// active ledger, without the archive (`active`: the archive block's `activeItems`, or the total of a ledger that has no archive). Null is unknown, never zero.
function footerFinds(counts,statuses){
 if(!counts)return null;
 return {active:counts.archive?.activeItems??counts.ledgerTotal,recognized:statuses?.verified??0,ready:counts.readyNow,retry:counts.retryBackoff,ambiguous:counts.ambiguous,notFound:counts.terminalNoMatch};
}
// AIR-1152: the next planned start of each automation, only where one is known from a fixed schedule or a stored time. An automation without one has no key.
// Predictions start from external Scheduled Tasks the Worker does not observe, so they have none. Reads: one Letterboxd mode row, the EPG mode and control records.
const FOOTER_ENRICHMENT_MINUTES=[11,26,41,56];
const FOOTER_HOURLY_TICK_MS=8*60000;
async function footerSchedule(env,{now,sources,continuation}){
 const next={},byId=Object.fromEntries((sources||[]).map(source=>[source.id,source]));
 const set=(key,value)=>{const ms=typeof value==='number'?value:Date.parse(value);if(Number.isFinite(ms)&&ms>now)next[key]=new Date(ms).toISOString();};
 if(typeof LetterboxdSync!=='undefined'&&typeof LetterboxdSlots!=='undefined'&&env?.DB){
  try{const mode=await LetterboxdSync.readMode(env);
   if(mode.mode==='cloudflare'&&!mode.quarantine&&!mode.malformed&&!String(mode.drain||'').startsWith('canary:')){const at=LetterboxdSlots.nextSlot(LetterboxdSlots.latestDueSlot(now).key).dueAt;set('watchlist',at);set('ratings',at);}
  }catch{/* unknown: no row */}
 }
 if(typeof EpgOrchestration!=='undefined'&&typeof OrchestrationPolicy!=='undefined'&&env?.DB){
  try{const [mode,control]=await Promise.all([EpgOrchestration.readMode(env),EpgOrchestration.readControl(env)]);
   if(mode.schema&&!mode.malformed&&mode.record?.mode==='cloudflare'&&!control.malformed&&!control.record?.quarantine){
    const schedule=OrchestrationPolicy.EPG_SCHEDULE,{dueAt}=OrchestrationPolicy.dailyDue(now,schedule);
    // A due publication that is not done yet has no planned time: it is running or late.
    // AIR-993: the start is taken by the hourly tick, eight minutes past the due hour.
    if(now<dueAt+FOOTER_HOURLY_TICK_MS)set('epg',dueAt+FOOTER_HOURLY_TICK_MS);else if(Date.parse(byId.epg?.lastSuccessAt)>=dueAt)set('epg',OrchestrationPolicy.nextDailyDue(now,schedule)+FOOTER_HOURLY_TICK_MS);
   }
  }catch{/* unknown: no row */}
 }
 set('resolver',continuation?.retryAt&&Date.parse(continuation.retryAt)>now?continuation.retryAt:continuation?.nextCatchUpAt);
 const producer=byId.canonical_producer;
 set('producer',producer?.nextAttemptAt||(producer?.status==='current'?next.epg:null));
 if(['healthy','running','degraded'].includes(byId.catalog_enrichment?.state)){
  const minute=Math.floor(now/60000)*60000;
  for(let step=1;step<=60;step++){const at=minute+step*60000;if(FOOTER_ENRICHMENT_MINUTES.includes(new Date(at).getUTCMinutes())){set('metadata',at);break;}}
 }
 return next;
}
// AIR-1152: the Catalog Enrichment row, from the control row, the latest run and the Monitor's open incidents (its verdict, not a second one). Without the
// Monitor nothing observes a stall, so an active control reads as unknown. Undefined where the schema or the control row is absent: no source.
function catalogEnrichmentIntegration(facts,monitorOn){
 if(facts===undefined)return null;
 const entry=(state,code,success=null)=>integrationEntry('catalog_enrichment','capability',state,code,integrationTime(success),null);
 if(facts===null)return entry('unknown','no_data');
 if(facts.state!=='active')return entry('off','enrichment_off',facts.finishedAt);
 if(!monitorOn)return entry('unknown','no_data',facts.finishedAt);
 if(facts.incidents>0)return entry('degraded','enrichment_attention',facts.finishedAt);
 // One run that ended early is not a stop: the next start takes the work, and a lane that stops advancing opens the Monitor incident above.
 if(facts.tickState==='started')return entry('running','running',facts.finishedAt);
 return entry(facts.tickState?'healthy':'unknown',facts.tickState?'ok':'no_data',facts.finishedAt);
}
// AIR-993 (owner decision): the footer is read in three parts, so the fast lines are not held by the slow ones. A part reads only the sources its own
// lines need and answers only its own fields: `state` (health, queue, runs, profile, EPG horizon), `recognition` (the Discovery ledger) and `index`
// (collection and coverage: the catalog and the view index). No part is the whole answer.
const FOOTER_PARTS={state:['profile','integrations','schedule','predictions','watchlist','lastRun','epgTmdb'],recognition:['epgTmdb'],index:['collection','coverage','epgTmdb']};
const FOOTER_PART_EPG={state:['epgStart','epgEnd','channels','checkedTransmissions'],recognition:['recognizedFilms','pendingRecognition','historicalUnresolved','ledgerTotal'],index:['confirmedMovies','cacheOffWindow']};
function footerPartAnswer(part,full){
 if(!part)return full;
 const answer={schemaVersion:full.schemaVersion,generatedAt:full.generatedAt,part};
 for(const key of FOOTER_PARTS[part])answer[key]=key==='epgTmdb'?footerPick(full.epgTmdb,FOOTER_PART_EPG[part]):full[key];
 return full.degraded?{...answer,degraded:full.degraded}:answer;
}
// ADR 0315. `part=index` from the stored summary. Null while the table or its row is absent: the computation on read answers then, as before.
async function storedFooterIndex(env){
 const stored=await DisplayCounts.readCatalogueCounts(env);
 if(stored.state==='absent'||stored.state==='empty')return null;
 const known=stored.state==='ok',c=known?stored.counts:{};
 const value=name=>known?c[name]:null,windowCurrent=known?c.windowTotal-c.windowWithoutPrediction:null;
 const profile=known?await Promise.resolve().then(()=>loadJSON(env,profileKey)).catch(()=>null):null;
 const answer=footerPartAnswer('index',{schemaVersion:1,generatedAt:new Date().toISOString(),
  collection:{state:known?'ok':'unknown',total:value('total'),watched:value('watched'),rated:value('rated'),watchlist:value('watchlist')},
  coverage:{confirmedFilmsTotal:value('confirmedFilms'),currentPredictionsTotal:value('currentPredictions'),windowFilmsTotal:value('windowTotal'),windowCurrentPredictions:windowCurrent,cacheOffWindowTotal:value('offWindowTotal'),pendingOffWindowTotal:value('offWindowPending'),localPercent:DisplayCounts.displayPercent(value('currentPredictions'),value('confirmedFilms')),windowPercent:DisplayCounts.displayPercent(windowCurrent,value('windowTotal')),windowPendingTotal:value('windowWithoutPrediction')},
  epgTmdb:{confirmedMovies:value('confirmedFilms'),cacheOffWindow:value('offWindowTotal')},
  ...(known?{}:{degraded:['summary']})});
 // An unknown current profile version leaves the mark unknown too.
 return {...answer,summary:known?{computedAt:stored.computedAt,stale:stored.stale,profileVersion:stored.profileVersion,previousProfile:Number.isInteger(profile?.version)&&Number.isInteger(stored.profileVersion)?profile.version!==stored.profileVersion:null}:{computedAt:null,stale:null,profileVersion:null,previousProfile:null}};
}
// ADR 0315 decision 3: the only writer of the summary, run by the scheduled handler. It counts with the footer's own `part=index` computation; anything unread keeps the previous row and its time.
async function refreshDisplayCounts(env,{now=Date.now()}={}){
 if(typeof DisplayCounts==='undefined'||!(await DisplayCounts.displayCountsInstalled(env)))return {written:false,reason:'table_absent'};
 const tally={},report=result=>{console.log(JSON.stringify({event:'display_counts',group:'catalogue',...result,ms:Date.now()-now}));return result;};
 try{
  const {collection,coverage,degraded}=await footerStatus(env,'index',false,{tally});
  if(degraded?.length||collection?.state!=='ok'||!Number.isInteger(coverage?.confirmedFilmsTotal))return report({written:false,reason:'unread',...(degraded?.length?{degraded}:{})});
  await DisplayCounts.writeCatalogueCounts(env,{computedAt:new Date(now).toISOString(),profileVersion:tally.profileVersion,counts:{total:collection.total,watched:collection.watched,rated:collection.rated,watchlist:collection.watchlist,
   confirmedFilms:coverage.confirmedFilmsTotal,currentPredictions:coverage.currentPredictionsTotal,stalePredictions:tally.stalePredictions,noPrediction:coverage.confirmedFilmsTotal-coverage.currentPredictionsTotal-tally.stalePredictions,
   windowTotal:coverage.windowFilmsTotal,windowWithoutPrediction:coverage.windowFilmsTotal-coverage.windowCurrentPredictions,offWindowTotal:coverage.cacheOffWindowTotal,offWindowPending:coverage.pendingOffWindowTotal}});
  return report({written:true});
 }catch(error){return report({written:false,reason:'failed',error:String(error?.code||error?.message||'error').slice(0,80)});}
}
// `compute` is the summary writer: it forces the computation on read and collects what only the summary stores.
async function footerStatus(env,part=null,backlogCapped=false,compute=null){
 if(part==='index'&&!compute&&typeof DisplayCounts!=='undefined'){const stored=await storedFooterIndex(env);if(stored)return stored;}
 const stateRead=!part||part==='state',recognitionRead=!part||part==='recognition',indexRead=!part||part==='index';
 // AIR-993: how long each source of this read took (source names and milliseconds only), so the next saving is chosen by measurement. Sources read together overlap.
 const degraded=[],stages={},startedAt=Date.now(),guard=footerGuard(env,degraded,stages,compute?DISPLAY_SOURCE_TIMEOUT_MS:0);
 let filmPersonGate=null,filmPersonRefused=false;
 if(indexRead&&typeof CanonicalCatalogReader!=='undefined'){
  const filmPersonStarted=Date.now();
  try{filmPersonGate=await CanonicalCatalogReader.catalogReaderGate(env);}
  catch(error){
   if(error?.temporary===true&&error?.code==='film_person_unavailable'){degraded.push('film_person');footerSourceNote('film_person','film_person_unavailable',filmPersonStarted,'opening');}
   else throw error;
  }
 }
 const pinned=await guard('publication',()=>pinEpg(env))||env;
 // Owner 20 Dec 2026: a failed EPG pin stays HTTP 200 and stubs only EPG documents. Do not re-enter
 // currentGeneration via loadJSON of programme/watchlist (that re-pin would fail the rest of the assembly).
 const publicationFailed=degraded.includes('publication');
 const ratingsPresent=stateRead&&typeof LetterboxdRatings!=='undefined';
 const ratingsState=ratingsPresent?await guard('ratings',async()=>{const started=Date.now();const state=await LetterboxdRatings.storageState(env);if(state.supported)return {run:LetterboxdRatings.health(await LetterboxdRatings.readRun(env),Date.now())};const storage=state.authority==='held'?'held':state.authority==='unavailable'?'unavailable':'unsupported';footerSourceNote('ratings',storage,started,'storage');return {blocked:{storage}};}):null;
 const ratingsUnread=ratingsPresent&&!ratingsState;
 const ratingsRun=ratingsState?.run??null,ratingsBlocked=ratingsState?.blocked??null;
 // AIR-344: the ledger is streamed and counted once, without keeping its items, before the other records are read.
 const authority=recognitionRead&&typeof DiscoveryAuthority!=='undefined'?await guard('discovery_authority',()=>DiscoveryAuthority.readAuthority(env)):null;
 const decisions=!recognitionRead||authority?.ready?{}:await guard('decisions',()=>loadJSON(env,'epg/discovery-resolution.json'));
 const ledgerBudget=Date.now()+(Number(env?.FOOTER_SOURCE_TIMEOUT_MS)>0?Number(env.FOOTER_SOURCE_TIMEOUT_MS):FOOTER_SOURCE_TIMEOUT_MS);
 const ledger=!recognitionRead?null:await guard('ledger',()=>ledgerStatusAggregates(pinned,decisions||{},Date.now(),{deadline:ledgerBudget}));
 // The small records are read together; the four large documents are then read one at a time and projected as each arrives (AIR-519).
 // AIR-1157: the owner's pauses, one statement over at most nine rows, in the `state` part only. Undefined: no pause module here. Null: not read.
 const [profile,queueLoad,run,lease,sync,ratings,discoveryRead,watchlistIngest,predictionRuns,pause]=await Promise.all([
  (stateRead||indexRead)&&guard('profile',()=>loadJSON(env,profileKey)),
  stateRead&&guard('queue',()=>footerQueueLoad(env)),stateRead&&guard('run',()=>loadJSON(env,ENRICHMENT_KEY+'latest-run.json')),stateRead&&guard('lease',()=>loadJSON(env,RUNNER_LEASE_KEY)),stateRead&&guard('sync',()=>loadJSON(env,'sync.json')),stateRead&&guard('ratings_status',()=>loadJSON(env,RATINGS_STATUS_KEY)),
  // AIR-598: the Discovery records of one consistent snapshot through the shared reader, classified once (src/discovery.js `readDiscoveryQueue`).
  stateRead&&guard('discovery_queue',()=>readDiscoveryQueue(env)),stateRead&&guard('watchlist_ingest',()=>loadJSON(env,'watchlist-ingest.json')),
  stateRead&&guard('prediction_runs',()=>predictionRunHistory(env,8)),
  stateRead&&typeof BackgroundPause!=='undefined'?guard('background_pause',()=>BackgroundPause.readBackgroundPause(env)):undefined
 ]);
 const discoveryStatus=discoveryRead?.evidence?.records?.status??null,continuation=discoveryRead?.evidence?.records?.continuation??null,discoveryQueue=discoveryRead?.queue??null;
 const completedOnly=pinned?.epgPin?.authority==='d1';
 const viewScope=!indexRead||typeof PredictionViewRead==='undefined'?null:await guard('index_route',()=>PredictionViewRead.select(env));
 const canonicalIndex=!!viewScope&&!viewScope.legacy;
 if(indexRead&&!viewScope&&typeof PredictionViewRead!=='undefined'&&!degraded.includes('index'))degraded.push('index');
 // A D1 catalog is projected film by film as its rows are parsed (DiscoveryAuthority `project`); an R2 catalog is projected once read.
 const catalog=!indexRead?null:await guard('catalog',async()=>footerCatalogProjection(await loadJSON(pinned,'epg/discovered-films.json',{project:film=>footerFilmProjection(film,!completedOnly),fields:completedOnly?FOOTER_FILM_FIELDS:[...FOOTER_FILM_FIELDS,'shows']}),!completedOnly));
 const report=publicationFailed||!(stateRead||indexRead)?null:await guard('programme',async()=>footerProgrammeProjection(await footerPublishedDocument(pinned,'programme.json',{sealed:!indexRead})));
 // AIR-389 / AIR-499: the watchlist is still one published object.
 const watchlist=publicationFailed||!indexRead?null:await guard('watchlist',async()=>footerWatchlistProjection(await footerPublishedDocument(pinned,'watchlist.json')));
 if(publicationFailed){
  if((stateRead||indexRead)&&!degraded.includes('programme'))degraded.push('programme');
  if(indexRead&&!degraded.includes('watchlist'))degraded.push('watchlist');
 }
 let index=!indexRead||canonicalIndex||(typeof PredictionViewRead!=='undefined'&&!viewScope)?null:await guard('index',()=>footerViewIndex(env,{catalog,report,watchlist,metadata:{}}));
 if(canonicalIndex)index=await guard('index',()=>canonicalFooterIndex(env,viewScope,[report,catalog,watchlist],stages));
 // AIR-819: the identity metadata is canonical D1 only, read after the large documents name the ids. Without it (the local stand-in, a refused or failed read) it is unknown, never empty.
 let metadata=null;
 if(filmPersonGate?.mode==='d1'){
  const metadataStarted=Date.now();
  try{metadata=footerMetadataProjection(await CanonicalCatalogReader.catalogMetadataFromD1(env,footerMetadataIds([report,catalog,watchlist,index]),filmPersonGate,{identityOnly:true}));stages.canonical_metadata=Date.now()-metadataStarted;}
  catch(error){
   if(error?.temporary===true&&['film_person_unavailable','canonical_read_unavailable'].includes(error?.code)){metadata=null;if(!degraded.includes('metadata'))degraded.push('metadata');}
   else throw error;
  }
 }
 const freshness=!indexRead?null:await guard('freshness',async()=>canonicalIndex?predictionFreshnessWith(await viewScope.recovery(),profile):predictionFreshness(env,profile));
 // The route, identity and recovery observations of the index close before any block is computed from it: movement leaves the index unknown, never counted.
 if(viewScope&&!degraded.includes('index')&&!(await guard('index_still',()=>viewScope.still()))){index=null;degraded.push('index');}
 // ADR 0272: the two clocks the Monitor stores, one indexed D1 row shared by the Producer (AIR-593) and the predictions (AIR-596); no write. An unreadable
 // state rejects, so both clocks read as unreadable.
 let monitorClockRead=null;
 const readMonitorState=()=>monitorClockRead||(monitorClockRead=typeof Monitor==='undefined'||!env?.DB?Promise.resolve(null):Monitor.footerClocks(env));
 // AIR-593: the canonical Producer, three indexed D1 statements through the Monitor's own reader; a failed read is unknown, never healthy.
 const producerBundled=stateRead&&typeof CanonicalProducerWorkflow!=='undefined'&&typeof Monitor!=='undefined'&&typeof MonitorPolicy!=='undefined'&&!!env?.DB;
 const producer=producerBundled?await guard('canonical_producer',()=>footerProducerView(env,readMonitorState,Date.now())):undefined;
 // AIR-981 U2: Person Enrichment, shallow and bounded; absent only where the module or D1 is not part of this Worker. A failed read is `null` and shows as unknown, never healthy.
 const personBundled=stateRead&&typeof PersonEnrichmentStatus!=='undefined'&&typeof CatalogEnrichmentStore!=='undefined'&&!!env?.DB;
 const person=personBundled?await guard('person_enrichment',()=>footerPersonView(env,Date.now())):undefined;
 // AIR-1152: undefined is no Catalog Enrichment here (no source); a failed read is `null` and shows as unknown.
 const enrichmentFacts=stateRead&&typeof CatalogEnrichmentStore!=='undefined'&&!!env?.DB?await guard('catalog_enrichment',()=>CatalogEnrichmentStore.readFooterFacts(env)):undefined;
 // AIR-596: the Monitor's stored prediction progress clock (same row, no extra read). Unreadable is simply absent: the history and the queue still decide.
 const predictionClock=!stateRead?null:await Promise.resolve().then(readMonitorState).then(doc=>doc?.predictions&&typeof doc.predictions==='object'?doc.predictions:null,()=>null);
 if(filmPersonGate){
  const stillStarted=Date.now();
  try{await CanonicalCatalogReader.catalogReaderStill(env,filmPersonGate);}
  catch(error){
   // A generation move is a fence: the route stays a typed 503. A transient re-read cannot prove the Film/Person facts already taken, so those facts are dropped and the sections that do not depend on them still answer.
   if(error?.code==='film_person_generation_moved'){footerSourceNote('film_person','film_person_generation_moved',stillStarted,'closing');throw error;}
   if(error?.temporary===true&&error?.code==='film_person_unavailable'){
    footerSourceNote('film_person','film_person_unavailable',stillStarted,'closing');
    metadata=null;index=null;
    for(const name of ['film_person','metadata','index'])if(!degraded.includes(name))degraded.push(name);
   }else throw error;
  }
 }
 // Coverage needs the programme, the catalog, the view index and the freshness rule. If any of them could not be read the numbers are unknown, not zero or 100%.
 // A programme or catalog object that is simply absent (the read answered null) is as unreadable as one that failed: it is not an empty collection with 100% coverage.
 if((stateRead||indexRead)&&!footerPlainObject(report)&&!degraded.includes('programme'))degraded.push('programme_missing');
 if(indexRead&&!footerPlainObject(catalog)&&!degraded.includes('catalog'))degraded.push('catalog_missing');
 // An absent view index or taste profile is not a measured 0 current predictions either: without them the coverage is unknown.
 if(indexRead&&!footerPlainObject(index)&&!degraded.includes('index'))degraded.push('index_missing');
 if((stateRead||indexRead)&&!footerPlainObject(profile)&&!degraded.includes('profile'))degraded.push('profile_missing');
 const showings=indexRead&&completedOnly?await guard('showings',()=>coverageShowings(pinned,Date.now())):null;
 const coverageReadable=indexRead&&!['programme','catalog','index','profile','freshness','showings','programme_missing','catalog_missing','index_missing','profile_missing'].some(name=>degraded.includes(name))&&!!freshness;
 const unknownCoverage={confirmedFilmsTotal:null,currentPredictionsTotal:null,windowFilmsTotal:null,windowCurrentPredictions:null,cacheOffWindowTotal:null,pendingOffWindowTotal:null};
 const coverage=coverageReadable?footerCompute(degraded,'coverage',()=>canonicalCoverageSummary(report,catalog,index,profile,Date.now(),freshness,completedOnly,canonicalIndex,compute?.tally,showings),null)||unknownCoverage:unknownCoverage;
 const coverageKnown=coverage!==unknownCoverage;
 if(compute)compute.tally.profileVersion=profile?.version??null;
 const filmIdQueue=typeof PredictionComputedDiagnostics!=='undefined'&&queueLoad?.computed!==false;
 const queueNotRead=filmIdQueue&&queueLoad?.refused==='queue_census_not_computed';
 if(filmIdQueue&&queueLoad?.refused&&!queueNotRead&&!degraded.includes('queue'))degraded.push('queue');
 const storedQueue=filmIdQueue?null:queueLoad?.raw??null,queue=filmIdQueue?(queueLoad?.status??null):footerCompute(degraded,'queue_view',()=>queueStatusView(storedQueue),null),slices=filmIdQueue?(queueLoad?.slices??{hotPending:null,coldPending:null,outstanding:null,eligibleNow:null,deferredByRetry:null,retryExhausted:null,nextRetryAt:null}):footerCompute(degraded,'queue_view',()=>predictionQueueSlices(storedQueue),predictionQueueSlices(null));
 const collection=!indexRead?null:footerCompute(degraded,'collection',()=>footerCollection({report,catalog,watchlist,index,metadata}),{state:'unknown',total:null,watched:null,rated:null,watchlist:null});
 const recognized=ledger?.recognized??null,counts=ledger?.counts??null;
 const pendingRecognition=counts?counts.currentUnresolved:null,historicalUnresolved=counts?counts.historicalUnresolved+counts.expiredInactive:null;
 const difference=(total,current)=>Number.isInteger(total)&&Number.isInteger(current)?total-current:null;
 const shown=queueLoad?.summary??null,shownMarks=shown?queueSummaryMarked(queueLoad.view,profile):null;
 const live=run?.status==='running'&&lease?.runId===run.runId&&lease.expiresAt>Date.now(),summary=run?footerCompute(degraded,'run',()=>runSummary(run),null):null;
 const runStatus=!run?'idle':live?'running':run.status==='running'?'blocked':run.status==='partial'?'blocked':run.status==='complete'?'completed':run.status||'idle';
 const rawReason=run?.stopReason||run?.reason,reason=['queue_empty','eligible_queue_empty','retry_backoff'].includes(rawReason)?rawReason:safePredictionReason(rawReason);
 let watchlistMembership=null;
 if(stateRead&&typeof WatchlistD1!=='undefined'&&typeof WatchlistD1.membershipFreshness==='function'){
  watchlistMembership=await guard('watchlist_membership',()=>WatchlistD1.membershipFreshness(env));
  if(!watchlistMembership)watchlistMembership={authority:'unreadable'};
 }
 const answer=footerPartAnswer(part,{schemaVersion:1,generatedAt:new Date().toISOString(),profile:profile?{version:profile.version,updatedAt:profile.updatedAt}:null,collection,coverage:coverageKnown?{...coverage,localPercent:coveragePercent(coverage.currentPredictionsTotal,coverage.confirmedFilmsTotal),windowPercent:coveragePercent(coverage.windowCurrentPredictions,coverage.windowFilmsTotal),windowPendingTotal:coverage.windowFilmsTotal-coverage.windowCurrentPredictions}:{...coverage,localPercent:null,windowPercent:null,windowPendingTotal:null},predictions:{pendingHot:shown?shown.hotPending:filmIdQueue?(queue?.hotRemaining??null):(queue?.hotRemaining??difference(coverage.windowFilmsTotal,coverage.windowCurrentPredictions)),pendingCold:shown?shown.coldPending:filmIdQueue?(queue?.coldRemaining??null):(queue?.coldRemaining??coverage.pendingOffWindowTotal),outstanding:(shown??slices).outstanding,eligibleNow:(shown??slices).eligibleNow,deferredByRetry:(shown??slices).deferredByRetry,retryExhausted:(shown??slices).retryExhausted,nextRetryAt:(shown??slices).nextRetryAt,pendingOffWindow:coverage.pendingOffWindowTotal,currentBatch:live?{size:run.batchSize??run.selectedIds?.length??null}:null,nextBatchSize:filmIdQueue?null:(queue?.adaptiveBatch?.batchSize??0),nextScheduledRun:null,...(shown?{summary:{computedAt:shownMarks.computedAt??null,stale:shownMarks.stale??null,profileVersion:shownMarks.profileVersion??null,previousProfile:shownMarks.previousProfile}}:{})},epgTmdb:{recognizedFilms:recognized?recognized.size:null,pendingRecognition,historicalUnresolved,ledgerTotal:counts?counts.ledgerTotal:null,confirmedMovies:coverage.confirmedFilmsTotal,cacheOffWindow:coverage.cacheOffWindowTotal,epgStart:report?.stats?.epgStart??null,epgEnd:report?.stats?.epgEnd??null,channels:report?.stats?.channels??null,checkedTransmissions:report?.stats?.scanned??null},watchlist:{films:report?(report.watchlistCount??report.films?.length??0):null,updatedAt:report?.watchlistUpdatedAt||report?.updatedAt||null,titleMissing:report?.stats?.titleMissing??0,titleProvisional:report?.stats?.titleProvisional??0,metadataMissing:report?.stats?.metadataMissing??0},lastRun:run?{status:runStatus,reason,startedAt:run.createdAt||null,finishedAt:run.completedAt||null,added:summary?summary.added:null,failed:summary?summary.failed:null}:null,integrations:!stateRead?null:footerCompute(degraded,'integrations',()=>integrationHealth({queueNotRead,producer,person,enrichment:catalogEnrichmentIntegration(enrichmentFacts,env?.MONITOR==='on'),sync,ratings,enabled:false,report,continuation,discoveryStatus,discoveryQueue,run,live,now:Date.now(),watchlistIngest,watchlistMembership,ratingsRun,ratingsBlocked,ratingsUnread,recentRuns:predictionRuns,queue:filmIdQueue?{lastBatch:null}:storedQueue,slices:filmIdQueue?slices:null,predictionClock}),{aggregate:'unknown',attentionCount:null,failedCount:null,sources:[]}),...(degraded.length?{degraded:[...degraded]}:{})});
 if(stateRead&&answer.integrations)answer.integrations=footerPausedIntegrations(answer.integrations,pause);
 // AIR-1152: the planned starts ride in their own field of the `state` part.
 if(stateRead){const started=Date.now();answer.schedule=await footerSchedule(env,{now:started,sources:answer.integrations?.sources,continuation});answer.schedule=footerPausedSchedule(answer.schedule,pause,answer.integrations?.sources);stages.schedule=Date.now()-started;}
 // ADR 0302 amendment 1 (Proposed): the drain's last Person measurement is read only with the details, and only when the page saw its own Person count capped.
 if(recognitionRead&&typeof PersonFooterCounts!=='undefined'&&!!env?.DB){const people=await guard('person_counts',()=>PersonFooterCounts.readPersonFooterCounts(env));if(people)answer.people=people;if(degraded.includes('person_counts'))answer.degraded=[...degraded];}
 if(part==='recognition'&&backlogCapped&&!answer.people&&typeof CatalogEnrichmentStore!=='undefined'&&!!env?.DB){answer.personBacklog=await guard('person_backlog',()=>CatalogEnrichmentStore.readFooterPersonBacklog(env))??null;if(degraded.includes('person_backlog'))answer.degraded=[...degraded];}
 if(recognitionRead&&answer.epgTmdb)answer.epgTmdb.finds=footerFinds(counts,ledger?.statuses);
 // AIR-993: the line also names what the answer shows as unknown (source and block names only), so «нет данных» on a page has a cause in the logs.
 const unknownBlocks=[collection&&collection.state!=='ok'&&'collection',indexRead&&!coverageKnown&&'coverage'].filter(Boolean);
 stages.total=Date.now()-startedAt;
 try{console.log(JSON.stringify({event:'footer_stages',...(part?{part}:{}),...stages,...(degraded.length?{degraded}:{}),...(unknownBlocks.length?{unknown:unknownBlocks}:{})}));}catch{/* a log line is never part of the answer */}
 return answer;
}
function queueLaneIds(queue,exclude=new Set()){
 const skip=id=>exclude.has(id)||retryBudgetExhausted(queue.retries?.[id]);
 const hot=(queue.hotPending||[]).filter(id=>!skip(id));
 if(hot.length)return hot;
 return (queue.coldPending||queue.pending||[]).filter(id=>!skip(id));
}
function queueReadyIds(queue,now=Date.now(),exclude=new Set()){return queueLaneIds(queue,exclude).filter(id=>!(queue.retries?.[id]?.retryAt>now));}
const RUN_DIAGNOSTICS_PREFIX=ENRICHMENT_KEY+'run-diagnostics/';
function diagnosticKey(id,at){return RUN_DIAGNOSTICS_PREFIX+String(9999999999999-Date.parse(at)).padStart(13,'0')+'-'+id+'.json';}
// AIR-748: the diagnostics row takes two counters of the queue (`priorityCount`, `coldRemaining`). A caller that already holds the queue it is working on (the stage drain, which saves the run twice per held row) names it here, so
// each save does not decode the whole stored queue again. Read nowhere else; absent, the row reads the stored queue as before.
const QUEUE_COUNTS_HINT=Symbol.for('iptv.prediction.queueCountsHint');
async function diagnosticCheckpoint(env,run,patch={}){
 if(run.runId.startsWith('blocked-'))return null; // Aggregate stop Events are not additional trigger attempts.
 const at=run.diagnosticStartedAt||run.createdAt,key=diagnosticKey(run.runId,at),old=await loadJSON(env,key),queue=env?.[QUEUE_COUNTS_HINT]||await loadJSON(env,predictionQueueKey),lease=await loadJSON(env,RUNNER_LEASE_KEY),summary=runSummary(run);
 const value={runId:run.runId,trigger:run.trigger==='scheduled'?'scheduled':'manual',startedAt:at,endedAt:run.completedAt||null,state:run.status==='complete'?'completed':run.status==='partial'?'blocked':run.status||'running',startResult:old?.startResult||run.startResult||'running',stopReason:run.stopReason||run.reason||null,leaseAcquiredAt:old?.leaseAcquiredAt||run.leaseAcquiredAt||null,leaseExpiredAt:lease?.runId===run.runId?new Date(lease.expiresAt||Date.parse(old?.leaseExpiredAt||at)).toISOString():old?.leaseExpiredAt||null,lastHeartbeatAt:run.lastHeartbeatAt||old?.lastHeartbeatAt||null,firstNextAt:run.firstNextAt||old?.firstNextAt||null,firstSubmitAt:run.firstSubmitAt||old?.firstSubmitAt||null,added:summary.added,updated:summary.updated,failed:summary.failed,hotRemaining:queue?.priorityCount??run.hotRemaining??null,coldRemaining:queue?.coldRemaining??run.coldRemaining??null,batchesProcessed:Math.max(0,(run.batchCount||1)-1)+(run.selectedIds?.length&&run.selectedIds.every(id=>run.results?.[id])?1:0),...patch,steps:Array.isArray(old?.steps)?old.steps.slice(-8):[],lastAttemptedStep:old?.lastAttemptedStep||null,lastCompletedStep:old?.lastCompletedStep||null,serverFault:old?.serverFault||null,callerFault:run.callerFault||old?.callerFault||null,itemValidation:run.itemValidation||old?.itemValidation||null,delivery:'unconfirmed'};
 await saveJSON(env,key,value);return value;
}
function leaseExpiredDiagnostic(row,now=Date.now()){
 return !!(row&&row.state==='running'&&row.leaseExpiredAt&&Date.parse(row.leaseExpiredAt)<=now);
}
function projectedDiagnostic(row,now=Date.now()){
 if(!leaseExpiredDiagnostic(row,now))return row;
 return {...row,state:'interrupted',stopReason:row.leaseAcquiredAt?'lease_expired':'runner_aborted',endedAt:row.endedAt||row.leaseExpiredAt};
}
// The run history `predictionRunEvidence` judges. In D1 authority the run records themselves (every runner writes them; the film_id runner writes no R2
// diagnostic, so the diagnostics would hide every success but the latest run's). Only the R2 stand-in outside D1 authority still reads the diagnostics.
async function predictionRunHistory(env,limit){
 const stored=typeof PredictionD1==='undefined'?null:await PredictionD1.recentRuns(env,limit);
 return stored?.handled?stored.value:(await diagnosticHistory(env,limit)).runs;
}
async function diagnosticHistory(env,limit=10){
 const page=await env.BUCKET.list({prefix:RUN_DIAGNOSTICS_PREFIX,limit}),rows=[];
 for(const item of page.objects||[]){const row=await loadJSON(env,item.key);if(row)rows.push(projectedDiagnostic(row));}
 return {runs:rows.sort((a,b)=>Date.parse(b.startedAt)-Date.parse(a.startedAt)||b.runId.localeCompare(a.runId)).slice(0,limit).map(presentDiagnostic)};
}
// AIR-417 / AIR-424. While an EPG publication holds or loads the Discovery authority, the catalog cannot be read and the queue cannot be rebuilt.
// That is a wait, not a storage failure: start answers 503 blocked `prediction_catalog_held`, keeps no lease and writes no stop Event.
// next, submit and complete of an owned run answer the same 503, keep the lease and do not stop. `cause` is the Discovery code that refused the read.
const CATALOG_HELD_CODES=['discovery_fence','discovery_incomplete'];
// ---- Batch runner v2: batch_start (ADR 0122 + ADR 0136). One request returns one self-sufficient manifest of at most the client-requested manifestSize (default and ceiling BATCH_RUNNER.maxManifestFilms). ----
// It shares the queue, runner lease, retry records and persistence of the retired v5 runner (ADR 0167), whose stored runs it still recognizes. `batch_submit` is a separate delivery.
const BATCH_PROTOCOL='batch_v2';
const BATCH_V2_PRESENTATION='batch_v2_terminal';
const BATCH_MANIFEST_FORMAT='compact-1';
function isBatchV2Run(run){return run?.protocol===BATCH_PROTOCOL;}
function batchV2EventFields(run){return isBatchV2Run(run)?{protocol:BATCH_PROTOCOL,presentation:BATCH_V2_PRESENTATION}:{};}
// Compact named-film rows for the one terminal Event. Snapshotted on the run at submit of this version, never rebuilt from a later latest prediction.
function eventFilmIdentity(meta,filmId){
 const title=typeof meta?.title==='string'&&meta.title.trim()?meta.title.trim().slice(0,200):(typeof meta?.original==='string'&&meta.original.trim()?meta.original.trim().slice(0,200):null);
 const year=Number.isInteger(meta?.year)?meta.year:null,out={filmId:String(filmId)};
 if(title)out.title=title;if(year!==null)out.year=year;return out;
}
function halfStarRating(value){return typeof value==='number'&&Number.isFinite(value)&&value>=.5&&value<=5&&value*2%1===0?value:null;}
function compactEventSource(assessment){
 const listed=Array.isArray(assessment?.sources)?assessment.sources:(Array.isArray(assessment?.callerReported?.sources)?assessment.callerReported.sources:[]);
 const sources=listed.filter(s=>s&&typeof s==='object'),kinds=[],seen=new Set(),accesses=[],authors=[],authorSeen=new Set();
 for(const s of sources){
  if(!['metadata','model_knowledge','web_research'].includes(s.kind))continue;
  if(!seen.has(s.kind)){seen.add(s.kind);kinds.push(s.kind);}
  if(s.kind==='web_research'&&['full_text','partial_text','search_snippet'].includes(s.access)&&!accesses.includes(s.access))accesses.push(s.access);
 }
 const conflicts=Array.isArray(assessment?.conflicts)?assessment.conflicts:(Array.isArray(assessment?.callerReported?.conflicts)?assessment.callerReported.conflicts:[]);
 for(const c of conflicts){
  for(const pos of Array.isArray(c?.positions)?c.positions:[]){
   const src=Number.isInteger(pos?.source)?sources[pos.source]:null;
   if(!src||src.kind!=='web_research'||!['full_text','partial_text'].includes(src.access))continue;
   const name=typeof pos.author==='string'?pos.author.trim().slice(0,80):'';
   if(!name)continue;
   const key=name.toLowerCase();if(authorSeen.has(key))continue;authorSeen.add(key);authors.push(name);
   if(authors.length>=3)break;
  }
  if(authors.length>=3)break;
 }
 const out={};if(kinds.length)out.kinds=kinds;if(accesses.length)out.accesses=accesses;if(authors.length)out.authors=authors;return out;
}
function rememberBatchEventFilm(run,id,source,extra){
 if(!isBatchV2Run(run))return;
 run.eventFilms||={success:{},failure:{}};
 const identity=eventFilmIdentity(source?.[id],id);
 if(extra.group==='success'){
  const existing=run.eventFilms.success[id],hasBody=existing&&(existing.rating!=null||(existing.source&&(existing.source.kinds||existing.source.authors)));
  if(hasBody)return;
  const rating=halfStarRating(extra.rating),row={...identity,status:extra.status,source:extra.source&&typeof extra.source==='object'?extra.source:{}};
  if(rating!==null)row.rating=rating;run.eventFilms.success[id]=row;
 }else if(extra.group==='failure'){
  const row={...identity,kind:typeof extra.kind==='string'?extra.kind:null};
  if(Number.isInteger(extra.attempts)&&extra.attempts>=1)row.attempts=extra.attempts;
  run.eventFilms.failure[id]=row;
 }
}
function applyRetrySnapshot(run,queue){
 if(!isBatchV2Run(run))return;
 for(const [id,failure] of Object.entries(run.failures||{})){
  const queued=queue?.retries?.[id];if(!queued)continue;
  const attempts=Math.max(Number.isInteger(failure.attempts)?failure.attempts:0,Number.isInteger(queued.attempts)?queued.attempts:0);
  if(attempts>=1)failure.attempts=attempts;
  if(Number.isFinite(queued.retryAt))failure.retryAt=Math.max(failure.retryAt||0,queued.retryAt);
 }
}
async function recoverBatchEventFilms(env,run,source,states){
 if(!isBatchV2Run(run))return;
 for(let i=0;i<(run.selectedIds||[]).length;i++){
  const id=run.selectedIds[i],status=run.results?.[id];
  if(status!=='created'&&status!=='recalculated')continue;
  const existing=run.eventFilms?.success?.[id];
  if(existing&&existing.rating!=null&&existing.source&&(existing.source.kinds||existing.source.authors))continue;
  const p=states[i]?.predictions?.current;if(!p||p.runId!==run.runId)continue;
  let assessment=null;
  if(typeof p.contentSha256==='string')try{assessment=await loadJSON(env,predictionAssessmentKey(id,p.contentSha256));}catch{assessment=null;}
  if(assessment?.confirmed?.runId&&assessment.confirmed.runId!==run.runId)assessment=null;
  rememberBatchEventFilm(run,id,source,{group:'success',status,rating:p.predictedRating,source:compactEventSource(assessment)});
 }
}
function batchProcessedCount(run){
 const ids=new Set();
 for(const [id,status] of Object.entries(run.results||{}))if(['created','recalculated','already_current','failed'].includes(status))ids.add(id);
 for(const id of Object.keys(run.failures||{}))ids.add(id);
 return ids.size;
}
function batchV2EventDetails(run,source){
 const success=[],failure=[],ids=Array.isArray(run.selectedIds)?run.selectedIds:[];
 for(const id of ids){
  const outcome=run.results?.[id];
  if(outcome==='created'||outcome==='recalculated'){
   const snap=run.eventFilms?.success?.[id];
   success.push(snap&&snap.filmId?snap:{...eventFilmIdentity(source?.[id],id),status:outcome,source:{}});
  }else if(outcome==='failed'||run.failures?.[id]){
   const rec=run.failures[id]||{},snap=run.eventFilms?.failure?.[id]||eventFilmIdentity(source?.[id],id);
   const attempts=Number.isInteger(rec.attempts)?rec.attempts:(Number.isInteger(snap.attempts)?snap.attempts:undefined);
   const row={filmId:snap.filmId||String(id),kind:typeof rec.kind==='string'?rec.kind:(typeof snap.kind==='string'?snap.kind:null)};
   if(snap.title)row.title=snap.title;if(Number.isInteger(snap.year))row.year=snap.year;
   if(Number.isInteger(attempts)&&attempts>=1)row.attempts=attempts;
   if(retryBudgetExhausted({...rec,...(attempts!==undefined?{attempts}:{})}))row.exhausted=true;
   const claimed=rec.validation?.claimed?.reason;if(typeof claimed==='string'&&CALLER_FAILURE_REASONS.includes(claimed))row.claimed=claimed;
   failure.push(row);
  }
 }
 return {processed:batchProcessedCount(run),success,failure};
}
function withBatchV2EventDetails(event,run,source){
 if(!isBatchV2Run(run)||!event)return event;
 return {...event,details:batchV2EventDetails(run,source||{})};
}
const BATCH_RUNNER={version:2,maxManifestFilms:100,maxManifestBytes:256*1024,generationSizeDefault:10,generationSizeRange:[1,10],submitMaxItems:10,submitMaxBodyBytes:56*1024,callBudgetMs:25000};
const BATCH_STAGE_KEY=ENRICHMENT_KEY+'batch-stage.json';
const batchBlocked=(code,extra={})=>json({status:'blocked',reason:code,code,...extra,...scheduledRunFields()},409);
const batchLimits=()=>({maxManifestFilms:BATCH_RUNNER.maxManifestFilms,maxManifestBytes:BATCH_RUNNER.maxManifestBytes,generationSizeDefault:BATCH_RUNNER.generationSizeDefault,generationSizeRange:BATCH_RUNNER.generationSizeRange,submitMaxItems:BATCH_RUNNER.submitMaxItems,submitMaxBodyBytes:BATCH_RUNNER.submitMaxBodyBytes,callBudgetMs:BATCH_RUNNER.callBudgetMs});
// Client-requested selection cap (ADR 0136). Omitted → server ceiling 100. Not an integer in 1..maxManifestFilms → 400, no writes. generationSize / submitBatchSize stay client/prompt parameters and are never derived from this.
function resolveManifestSize(body){
 if(!isObject(body)||body.manifestSize===undefined)return {size:BATCH_RUNNER.maxManifestFilms};
 if(!Number.isInteger(body.manifestSize)||body.manifestSize<1||body.manifestSize>BATCH_RUNNER.maxManifestFilms)return {error:json({error:'Invalid manifestSize'},400)};
 return {size:body.manifestSize};
}
function validateBatchStartBody(body){
 if(!isObject(body)||body.scope!=='watchlist_all'||(body.mode!==undefined&&body.mode!=='queued'))return json({error:'Invalid scope or mode'},400);
 if(body.trigger!==undefined&&body.trigger!=='scheduled'&&body.trigger!=='manual')return json({error:'Invalid trigger'},400);
 if(body.capacity!==undefined&&(!isObject(body.capacity)||body.capacity.remainingPercent!==undefined&&(!Number.isFinite(body.capacity.remainingPercent)||body.capacity.remainingPercent<0||body.capacity.remainingPercent>100)))return json({error:'Invalid capacity'},400);
 if(body.dryRun!==undefined&&typeof body.dryRun!=='boolean')return json({error:'Invalid dryRun'},400);
 if(body.invocationKey!==undefined&&(typeof body.invocationKey!=='string'||!INVOCATION_KEY_PATTERN.test(body.invocationKey)))return json({error:'Invalid invocationKey'},400);
 // ADR 0193 is retired (AIR-835): a stray caller gets a typed refusal, never a silent synchronous start.
 if(body.deferred!==undefined&&(typeof body.deferred!=='boolean'||body.deferred===true))return json({error:'The deferred start is retired; use the Task label start (ADR 0195)',code:'deferred_start_retired'},400);
 // AIR-588 (C, ADR 0205): the shape of a real start's answer. `full` (the default, every caller before this) is the whole manifest; `envelope` is the compact ready envelope of the SAME stored
 // manifest, whose parts the caller reads with prediction_batch_manifest. A dry run stores nothing to read back, so it does not take it.
 if(body.answer!==undefined&&body.answer!=='full'&&body.answer!=='envelope')return json({error:'Invalid answer',code:'invalid_answer'},400);
 if(body.answer==='envelope'&&body.dryRun===true)return json({error:'answer envelope needs a real, synchronous start whose manifest is stored',code:'envelope_needs_stored_manifest'},400);
 if(body.taskId!==undefined){
  // ADR 0195: a Task label belongs to a scheduled start only, never to a manual one. With the keyed protocols of ADR 0188 / 0193 it is only a correlation (the key still decides the join).
  if(!isTaskId(body.taskId))return json({error:'Invalid taskId',code:'invalid_task_id'},400);
  if(body.trigger!=='scheduled')return json({error:'taskId is accepted only with trigger scheduled',code:'task_id_requires_scheduled'},400);
 }
 const size=resolveManifestSize(body);if(size.error)return size.error;
 if(body.pin!==undefined){
  if(body.dryRun!==true)return json({error:'pin is accepted only with dryRun'},400);
  // pin.filmIds must not silently truncate to manifestSize: more pinned ids than the requested (or default) size is an invalid request.
  if(!isObject(body.pin)||!Array.isArray(body.pin.filmIds)||!body.pin.filmIds.length||body.pin.filmIds.length>size.size||body.pin.filmIds.some(id=>!isText(id,100)))return json({error:'Invalid pin'},400);
 }
 return null;
}
// The prediction authority marker must be d1: the per-film commit of batch_submit is one guarded D1 batch (ADR 0122), so v2 does not run on the object mode.
async function batchRequiresD1(env){
 const authority=typeof PredictionD1==='undefined'?null:await PredictionD1.readPredictionAuthority(env?.DB,env);
 return authority?.mode==='d1'?null:batchBlocked('batch_runner_requires_d1');
}
// The contract block of a batch answer, shared by the legacy manifest and the film.id runtime (AIR-891).
async function batchContractBlock(schema,registryDigest){
 const fp=schema.fingerprint||{};
 return {fingerprintSchemaVersion:FINGERPRINT_SCHEMA_VERSION,fingerprintPromptVersion:FINGERPRINT_PROMPT_VERSION,predictionPromptVersion:PREDICTION_PROMPT_VERSION,registryDigest,schema:{schemaDigest:await contentHash(schema),contract:schema.contract,fingerprint:{fingerprintSchemaVersion:fp.fingerprintSchemaVersion,plotMechanics:fp.plotMechanics,execution:fp.execution,requiredExecution:fp.requiredExecution,moodLabels:fp.moodLabels}}};
}
const BATCH_START_KEY_ORDER=['status','runId','protocol','dryRun','lease','limits','manifestFormat','manifestHash','manifestSize','filmsSelected','films','profile'];
function batchStartAnswer(fields){
 const out={};
 for(const key of BATCH_START_KEY_ORDER)if(key in fields)out[key]=fields[key];
 for(const [key,value] of Object.entries(fields))if(!(key in out)&&key!=='contract')out[key]=value;
 if('contract' in fields)out.contract=fields.contract;
 return out;
}
const batchBytes=value=>new TextEncoder().encode(JSON.stringify(batchStartAnswer(value))).length;
// ADR 0188. A keyed real start (invocationKey present, not a dry run) claims the runner lease before its heavy preflights and joins its own live run when the same invocation repeats the
// start. A start without a key, and every dry run, takes the unchanged path. The key is reduced to a hash here and never travels further: no log, row or diagnostic carries it.
const startArgsOf=body=>({scope:body.scope,mode:body.mode||'queued',trigger:body.trigger==='scheduled'?'scheduled':'manual',manifestSize:resolveManifestSize(body).size,capacity:body.capacity||null});
const claimConverted=(env,claim)=>runnerLeaseEdit(env,claim.runId,claim.epoch,(old,now)=>old.phase==='claim'?{value:{...old,phase:'run',heartbeatAt:new Date(now).toISOString(),expiresAt:now+RUNNER_LEASE_TTL}}:{refuse:{status:'owned'}});
// ADR 0193 retired (AIR-835 / P14, ADR 0245 decision 10). The deferred start, its receipts and its Workflow preparation no longer exist: nothing creates an instance of
// `iptv-prediction-start`. The Workflow class and binding stay only because deleting a Cloudflare Workflow definition is a separate owner-gated operation; this entry is an inert tombstone with no
// reads, no writes and no lease. Historical receipts are never read or deleted by the Worker.
async function runPredictionStartWorkflow(env,payload,step){
 void env;void payload;void step;
 return {retired:true,reason:'deferred_start_retired'};
}
// ---- Batch runner v2: batch_submit (ADR 0122). One call settles 1 to 10 films of a run's manifest; the validation is made once, here, per film. ----
const BATCH_GATE_TTL_MS=60000;
const BATCH_COMMIT_GUARD=Symbol.for('iptv.prediction.commitGuard');
const COMMIT_EXTRA_KEY=Symbol.for('iptv.prediction.commitExtra');
const BATCH_MODEL_FIELDS=['predictedRating','probability4Plus','confidence','matchSignals','mainRisk','moodLabels'];
const BATCH_ITEM_KEYS=['filmId','fingerprint','prediction','failure','inputHash','assessment'];
// AIR-472: the optional, caller-supplied account of why a film is reported as failed. Closed vocabulary, bounded, never free text. It is a client claim (reportedBy=caller), not Worker telemetry:
// the Worker did not necessarily see the preflight the caller echoes, and it never validates a candidate through this branch.
const CALLER_FAILURE_REASONS=['preflight_validation_failed','insufficient_evidence','json_unparseable','request_too_large'];
const CALLER_ASSESSMENT_PATHS=['assessment','assessment.assessmentVersion','assessment.ratingBasis','assessment.probability4PlusBasis','assessment.tasteSignals','assessment.tasteSignals.signal','assessment.tasteSignals.anchor','assessment.tasteSignals.direction','assessment.risks','assessment.risks.risk','assessment.risks.severity','assessment.uncertainties','assessment.research','assessment.research.status','assessment.research.attempts','assessment.research.attempts.ref','assessment.research.attempts.outcome','assessment.research.attempts.note','assessment.sources','assessment.sources.kind','assessment.sources.ref','assessment.sources.access','assessment.sources.usedFor','assessment.conflicts','assessment.conflicts.topic','assessment.conflicts.handling','assessment.conflicts.positions','assessment.conflicts.positions.source','assessment.conflicts.positions.author','assessment.conflicts.positions.stance','assessment.model','assessment.model.status','assessment.model.id','assessment.model.version','assessment.model.effort'];
let callerFailurePaths=null;
// The paths the Worker's own validators can report, built from the contract constants: a path outside this set is not a preflight path and is never stored or shown.
function callerFailurePathAllowed(path){
 if(typeof path!=='string')return false;
 if(!callerFailurePaths){
  const set=new Set(['fingerprint','prediction','fingerprint.evidence','fingerprint.evidence.plotMechanics','fingerprint.evidence.execution',...CALLER_ASSESSMENT_PATHS]);
  for(const key of Object.keys(FINGERPRINT_RULES))set.add('fingerprint.'+key);
  for(const key of Object.keys(EXECUTION)){set.add('fingerprint.execution.'+key);set.add('fingerprint.evidence.execution.'+key);}
  for(const key of MECHANICS)set.add('fingerprint.evidence.plotMechanics.'+key);
  for(const key of BATCH_MODEL_FIELDS)set.add('prediction.'+key);
  callerFailurePaths=set;
 }
 return callerFailurePaths.has(path);
}
function callerFailureIssues(failure){
 if(!isObject(failure))return [{path:'failure',code:'invalid_type'}];
 const issues=[];
 for(const key of Object.keys(failure))if(!['kind','reason','preflight'].includes(key)&&issues.length<MAX_ISSUES)issues.push({path:'failure.'+key.replace(/[^A-Za-z0-9_]/g,'_').slice(0,40),code:'unknown_field'});
 if(failure.reason===undefined)issues.push({path:'failure.reason',code:'required'});
 else if(!CALLER_FAILURE_REASONS.includes(failure.reason))issues.push({path:'failure.reason',code:typeof failure.reason==='string'?'invalid_enum':'invalid_type'});
 if(failure.preflight!==undefined){
  const p=failure.preflight;
  if(!isObject(p))issues.push({path:'failure.preflight',code:'invalid_type'});
  else{
   for(const key of Object.keys(p))if(key!=='issues'&&issues.length<MAX_ISSUES)issues.push({path:'failure.preflight.'+key.replace(/[^A-Za-z0-9_]/g,'_').slice(0,40),code:'unknown_field'});
   if(!Array.isArray(p.issues))issues.push({path:'failure.preflight.issues',code:p.issues===undefined?'required':'invalid_type'});
   else if(p.issues.length>MAX_ISSUES)issues.push({path:'failure.preflight.issues',code:'too_many'});
   else p.issues.forEach((issue,i)=>{
    if(!isObject(issue)||Object.keys(issue).some(key=>key!=='path'&&key!=='code')){issues.push({path:'failure.preflight.issues['+i+']',code:'invalid_type'});return;}
    if(!callerFailurePathAllowed(issue.path))issues.push({path:'failure.preflight.issues['+i+'].path',code:'invalid_ref'});
    if(!ISSUE_CODES.includes(issue.code))issues.push({path:'failure.preflight.issues['+i+'].code',code:'invalid_enum'});
   });
  }
 }
 return issues.slice(0,MAX_ISSUES);
}
// Canonical form of a valid claim: issues sorted by path then code and deduplicated, so equal claims hash and compare equal. Null only for a historical kind-only item (new submits require reason).
function callerFailureClaim(failure){
 if(!isObject(failure)||failure.reason===undefined&&failure.preflight===undefined)return null;
 const list=Array.isArray(failure.preflight?.issues)?failure.preflight.issues:[],seen=new Set(),issues=[];
 for(const issue of [...list].sort((a,b)=>String(a.path).localeCompare(String(b.path))||String(a.code).localeCompare(String(b.code)))){const key=issue.path+' '+issue.code;if(!seen.has(key)){seen.add(key);issues.push({path:issue.path,code:issue.code});}}
 return {...(failure.reason!==undefined?{reason:failure.reason}:{}),...(failure.preflight!==undefined?{preflightIssues:issues}:{})};
}
const batchPick=(value,keys)=>Object.fromEntries(keys.filter(key=>isObject(value)&&value[key]!==undefined).map(key=>[key,value[key]]));
// Edits the runner lease value under its own compare-and-swap. The caller's `edit(old,now)` returns {value} to write or {refuse} to answer without writing. The lease must still name this
// run and epoch and be alive; a lost swap is read again (RUNNER_LEASE_ATTEMPTS) and ends as `busy / lease_contention` while the run still owns the lease, never as `lease_lost`.
async function runnerLeaseEdit(env,runId,epoch,edit){
 for(let attempt=1;;attempt++){
  const head=typeof PredictionD1==='undefined'?null:await PredictionD1.openLease(env,RUNNER_LEASE_KEY),object=head?head.object:await env.BUCKET.get(RUNNER_LEASE_KEY),old=head?head.value:(object?await object.json():null),now=Date.now();
  if(!old||old.runId!==runId||old.expiresAt<=now)return {status:'lease_lost',runId:old?.runId||null};
  if(previousEpochOf(old)!==epoch)return {status:'lease_lost',runId:old.runId,reason:'epoch'};
  const decided=edit(old,now);if(decided.refuse)return decided.refuse;
  const saved=head?await PredictionD1.writeLease(env,head,decided.value):await env.BUCKET.put(RUNNER_LEASE_KEY,JSON.stringify(decided.value),{onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}});
  if(saved===null){
   if(attempt<RUNNER_LEASE_ATTEMPTS)continue;
   const current=await loadJSON(env,RUNNER_LEASE_KEY);
   if(current?.runId===runId&&current.expiresAt>Date.now()&&previousEpochOf(current)===epoch)return {status:'busy',reason:'lease_contention',runId};
   return {status:'lease_lost',runId:current?.runId||null};
  }
  return {status:'owned',value:decided.value};
 }
}
// The gate is owned by a **token the Worker generates for each call**, never by the caller-supplied X-Request-Id: the id is kept only for the logs. While any gate is live, no
// second acquisition succeeds, whatever its id or body; renew, clear and the D1 commit guard all compare the token, so a superseded handler can neither commit nor clear the
// gate of its replacement.
const batchGateSet=(env,runId,epoch,token,requestId,bodyHash,internal=false)=>runnerLeaseEdit(env,runId,epoch,(old,now)=>{
 if(old.prep)return {refuse:legacyPreparationRefusal(old,runId)};
 const gate=old.submitGate;
 if(gate&&gate.expiresAt>now)return {refuse:{status:'in_flight',retryAfterMs:Math.max(1000,gate.expiresAt-now)}};
 const at=new Date(now).toISOString();
 // ADR 0188: the first genuine client submit closes the join window, once and for good. Heartbeat, renewals and the internal staged drain never set the marker.
 return {value:{...old,...(internal||old.clientSubmitAt?{}:{clientSubmitAt:at}),heartbeatAt:at,expiresAt:now+leaseTtlOf(old),submitGate:{token,requestId:String(requestId||'').slice(0,100),bodyHash,startedAt:at,expiresAt:now+BATCH_GATE_TTL_MS}}};
});
const batchGateClear=(env,runId,epoch,token)=>runnerLeaseEdit(env,runId,epoch,(old,now)=>{
 if(old.submitGate?.token!==token)return {refuse:{status:'owned'}};
 const {submitGate,...rest}=old;
 return {value:{...rest,heartbeatAt:new Date(now).toISOString(),expiresAt:now+leaseTtlOf(old)}};
});
// batch_start is observed like next and submit (one `prediction_step_timing` line) but runs without the per-request authority and object scope those two use: a start
// writes a run, a lease and a queue, and the scope's reuse of identical reads assumes a step that already holds the lease.
// ---- AIR-891 (ADR 0245 P11a W5): the batch tools at the `film_id` route. The route is the persisted serving marker (the ONE seam of src/film-prediction-wiring.js); while it is absent or `legacy` none of
// this runs. The run, its manifest and its commits are the film.id runner's (src/film-prediction-runner.js); the runner lease, its epoch and its submit gate stay the ones of the legacy runner above.
// A canonical Film id has colons, which the published tool schemas do not accept, so the wire spelling is `--` for `:` and nothing else changes for the caller.
const filmWireId=id=>String(id).replaceAll(':','--'),filmCanonicalId=id=>String(id).replaceAll('--',':');
const filmRefusalAnswer=(out,extra={})=>json({status:'blocked',reason:out.refusal,code:out.refusal,detail:out.detail??null,...extra,...scheduledRunFields()},409);
async function filmServing(env){
 if(typeof PredictionWiring==='undefined'||typeof FilmPredictionRuntime==='undefined')return null;
 const route=await PredictionWiring.route(env);
 if(route.problem)return {refused:json({status:'blocked',error:'The prediction route cannot be read',code:'prediction_route_unreadable',reason:'prediction_route_unreadable',retryable:true},503,{'Retry-After':'60'})};
 return route.route==='film_id'?{refused:null}:null;
}
// The one dispatch of the run tools. They serve the `film_id` route only: with the marker absent or `legacy` there is no runner to hand the call to (the legacy runner and its queue were removed, AIR-892).
async function filmRoutedStep(env,film){
 const serving=await filmServing(env);
 if(!serving)return json({status:'blocked',error:'The prediction runner serves the film.id route only',code:'prediction_film_id_required',reason:'prediction_film_id_required',...scheduledRunFields()},409);
 if(serving.refused)return serving.refused;
 try{return await film();}
 catch(error){
  if(!['FilmRuntimeError','RunnerError','RunnerProviderError'].includes(error?.name))throw error;
  return json({status:'blocked',error:'The film.id prediction runtime is not available',code:error.code,reason:error.code,retryable:true},503,{'Retry-After':'60'});
 }
}
async function filmRuntime(env){
 const profile=await loadJSON(env,profileKey);
 if(!profile)throw new FilmPredictionRuntime.FilmRuntimeError('profile_not_configured');
 const contracts={fingerprintIssues,predictionIssues,assessmentIssues,pickPrediction,deriveFingerprintSource,callerFailureIssues,callerFailureClaim,assessPredictionConfidence};
 const presentation={titles:ids=>CanonicalReadModel.displayTitles(env,ids),source:compactEventSource};
 const runtime=await FilmPredictionRuntime.createFilmRuntime(env,{contracts,presentation,profile,rule:FilmPredictionRunnerProviders.workerFingerprintRule(),verdictRule:()=>predictionFreshnessWith(NO_RECOVERY_OVERLAY,profile,{excluded:true})});
 return {...runtime,profile};
}
async function filmContract(){return batchContractBlock(enrichmentSchemaDocument(),(await fingerprintRegistryDigests()).registry);}
// The model-facing parts of a stored run manifest, in the shape of the legacy answer: canonical ids in their wire spelling, the input digest kept by the Worker.
async function filmModelView(runtime){
 const view=FilmPredictionModelView.createModelView({readProfile:runtime.repository.readProfile,readGeneration:runtime.reads.repository.readGeneration,contract:await filmContract()});
 return async(manifest,name,filmId)=>{
  const out=await view.part(manifest,name,filmId);
  if(out.ok&&out.part.film){const {inputDigest,...film}=out.part.film,id=filmWireId(film.filmId);out.part.film={...film,filmId:id,modelMetadata:{...film.modelMetadata,id}};}
  return out;
 };
}
// A failed film_id start and the cleanup after it (lease release, gate clear) are one payload-free line each: ids, stage, error name, code and class. Never a message, an argument or a row.
function filmFailureLog(event,{requestId,runId,stage,error,attempts}){
 try{
  const text=String(error?.message??'')+' '+String(error?.cause?.message??''),safe=value=>SAFE_LOG_ID.test(String(value))?String(value):null;
  console.log(JSON.stringify({event,requestId:safe(requestId),runId:safe(runId),stage,name:safe(error?.name),code:safe(error?.code),class:/overloaded|too many requests|queued for too long/i.test(text)?'d1_overloaded':/D1_|\bD1\b|SQLITE|database/i.test(text)?'d1_error':'other',...(attempts?{attempts}:{})}));
 }catch{/* a log never changes the outcome */}
}
// One cleanup step of the film_id runner: retried a bounded number of times while it throws or is contended, then logged and left to the TTL. It never throws, so it never replaces the outcome or the error of the call.
const FILM_CLEANUP_DELAYS_MS=[100,500,1500];
async function filmCleanup(ids,stage,step){
 for(let attempt=1;;attempt++){
  let error;
  try{const out=await step();if(out?.status!=='busy')return;error={code:'lease_contention'};}catch(caught){error=caught;}
  if(attempt>FILM_CLEANUP_DELAYS_MS.length){filmFailureLog('film_batch_cleanup_failed',{...ids,stage,error,attempts:attempt});return;}
  await new Promise(resolve=>setTimeout(resolve,FILM_CLEANUP_DELAYS_MS[attempt-1]));
 }
}
// The lease gate of one hold, submit or complete: the runner's writes are fenced on its token.
async function filmGated(env,{runId,epoch,requestId},work){
 const token=crypto.randomUUID(),gate=await batchGateSet(env,runId,epoch,token,requestId,'film_id',true);
 if(gate.status!=='owned')return json(leaseRefusalAnswer(gate),409);
 try{return await work({runId,epoch,token});}
 // a gate that cannot be cleared expires by itself (BATCH_GATE_TTL_MS): it must not turn a committed call into an error
 finally{await filmCleanup({requestId,runId},'gate_clear',()=>batchGateClear(env,runId,epoch,token));}
}
// AIR-416 at `film_id`: an authorized start delivers the Events an earlier call could not (the drain and quarantine of the legacy start). It never fails the start.
// At most FILM_START_DRAIN rows (and as many compactions) per start, oldest first: the start already spends most of its D1 statement budget on itself; a backlog drains over the next starts.
const FILM_START_DRAIN=5;
async function filmDeliverPending(env){
 try{await auxDeliverPending(env,await auxAuthority(env),Date.now(),{outboxOnly:true,limit:FILM_START_DRAIN});}catch{/* the rows stay pending for the next start */}
}
// The stored manifest of a run, only for the Task label that started it.
async function filmManifest(env,runId,taskId){
 if(taskId!==undefined&&!isTaskId(taskId))return {refused:json({error:'Invalid taskId',code:'invalid_task_id'},400)};
 const manifest=await PredictionAux.readManifest(auxDb(env),runId);
 if(!manifest||manifest.keyScheme!=='film_id')return {refused:json({error:'Unknown run',code:'unknown_run'},404)};
 if(manifest.invocation?.task!==(taskId??'manual'))return {refused:taskOwnerRefusal('task00',undefined,runId)};
 return {manifest};
}
// The stored manifest of a run in the legacy start shape. An answer that cannot be shown whole (a part that is not readable, or over the manifest budget) is the envelope: every part is read by prediction_batch_manifest.
// Films left out because their eligibility cannot be decided (at most `size` of them): the caller sees them instead of a silently shorter or empty batch.
const filmUnknownEligibility=ids=>Array.isArray(ids)&&ids.length?{unknownEligibility:ids.map(filmWireId)}:{};
async function filmStartAnswer(runtime,manifest,{lease,size,envelope,drained=null}){
 const part=await filmModelView(runtime);
 const [profilePart,contractPart,...filmParts]=await Promise.all([part(manifest,'profile'),part(manifest,'contract'),...manifest.films.map(entry=>part(manifest,'film',entry.filmId))]);
 const films=filmParts.filter(film=>film.ok).map(film=>film.part.film);
 const head={...(drained?{drained}:{}),status:'running',runId:manifest.runId,protocol:BATCH_PROTOCOL,dryRun:false,lease:{expiresAt:lease.expiresAt,ttlMs:RUNNER_LEASE_TTL,epoch:lease.epoch},limits:batchLimits(),manifestFormat:BATCH_MANIFEST_FORMAT,manifestHash:manifest.manifestHash,manifestSize:size,filmsSelected:manifest.films.length,...filmUnknownEligibility(manifest.selection?.unknownEligibility)};
 const answer=batchStartAnswer({...head,films,...(profilePart.ok?{profile:profilePart.part.profile}:{}),...(contractPart.ok?{contract:contractPart.part.contract}:{})});
 const whole=profilePart.ok&&contractPart.ok&&films.length===manifest.films.length&&!envelope&&batchBytes(answer)<=BATCH_RUNNER.maxManifestBytes;
 return json(whole?answer:{...head,kind:'envelope',parts:[{kind:'profile'},{kind:'contract'},...manifest.films.map(entry=>({kind:'film',filmId:filmWireId(entry.filmId)}))]});
}
// ADR 0180 at `film_id`: a real start turned away by a live runner lease answers `already_running` (HTTP 200) and leaves the neutral skipped Event of the blocking run.
// The evidence is D1 only (the `skipped` outbox row and its Event) plus the step-timing note. No R2 run diagnostic (the film_id runner writes none) and no `prediction_run` row:
// the Footer and the Monitor read the newest run rows as progress evidence, and a row per refusal would push real runs out of that bounded window.
async function filmTurnedAway(env,body,requestId,holder,{atAcquire=false,reason=null}={}){
 noteStep(env,()=>{const age=leaseAgeMs(holder);return {leaseRefused:1,...(atAcquire?{leaseRefusedAtAcquire:1}:{}),...(Number.isFinite(age)?{liveLeaseAgeMs:Math.max(0,age)}:{})};});
 await recordSkippedStart(env,{requestId,body,holder});
 return json({status:'already_running',runId:holder.runId,...(holder.expiresAt===undefined?{}:{expiresAt:holder.expiresAt}),...(reason?{reason}:{})});
}
// ADR 0188/0195 at `film_id`: a repeat of the live run's start (the same Task label, or the same invocation key) with the same arguments gets that run again; other arguments are refused; nothing is written.
async function filmRejoin(env,ids,{size,envelope,body,requestId}){
 const live=await loadJSON(env,RUNNER_LEASE_KEY);
 if(!live?.runId||!(Number(live.expiresAt)>Date.now()))return null;
 const same=ids.taskId?live.taskId===ids.taskId:!!ids.keyHash&&live.keyHash===ids.keyHash;
 if(!same)return null;
 if(live.argsHash!==ids.argsHash){
  // ADR 0188: a keyed repeat with other arguments is `already_running` with its reason; a Task's (ADR 0195) is an explicit refusal.
  if(!ids.taskId)return filmTurnedAway(env,body,requestId,live,{reason:'key_args_mismatch'});
  return json({status:'blocked',reason:'task_args_mismatch',code:'task_args_mismatch',runId:live.runId,epoch:live.epoch??null,...scheduledRunFields()},409);
 }
 const manifest=await PredictionAux.readManifest(auxDb(env),live.runId);
 // a run with nothing to generate only commits held results and closes itself: there is no manifest to hand out
 if(!manifest||manifest.keyScheme!=='film_id'||!manifest.films.length)return json({status:'start_pending',runId:live.runId,epoch:live.epoch??null,retryAfterMs:2000,...scheduledRunFields()});
 return filmStartAnswer(await filmRuntime(env),manifest,{lease:live,size,envelope});
}
async function filmBatchStart(env,body,requestId){
 const bad=validateBatchStartBody(body);if(bad)return bad;
 const notD1=await batchRequiresD1(env);if(notD1)return notD1;
 const sized=resolveManifestSize(body);if(sized.error)return sized.error;
 // the film.id planner has no pinned selection: refused, never silently ignored
 if(body.pin!==undefined)return json({error:'A pinned dry run is not served at this route',code:'pin_not_served'},400);
 const dryRun=body.dryRun===true,trigger=body.trigger==='scheduled'?'scheduled':'manual',envelope=body.answer==='envelope';
 const ids=dryRun?null:{taskId:body.taskId,keyHash:body.taskId!==undefined?await taskKeyHashOf(body.taskId):body.invocationKey!==undefined?await contentHash({purpose:'iptv-batch-start-key',key:body.invocationKey}):undefined,argsHash:await contentHash(startArgsOf(body))};
 const rejoin={size:sized.size,envelope,body,requestId};
 if(ids?.keyHash){const joined=await filmRejoin(env,ids,rejoin);if(joined)return joined;}
 // a live lease answers first, before an idle outcome (a repeat of its own run was answered above)
 if(!dryRun){const live=await loadJSON(env,RUNNER_LEASE_KEY);if(live?.runId&&Number(live.expiresAt)>Date.now()&&!(ids.keyHash&&(ids.taskId?live.taskId===ids.taskId:live.keyHash===ids.keyHash)))return filmTurnedAway(env,body,requestId,live);}
 // no model capacity left: the ordinary idle outcome, no lease and no run
 if(capacityExhausted(body.capacity))return json({status:'blocked',reason:'quota',code:'quota',runId:null,protocol:BATCH_PROTOCOL,filmsSelected:0,films:[],...scheduledRunFields()});
 const runId=crypto.randomUUID(),runtime=await filmRuntime(env),{runner,repository,context,profile}=runtime;
 const pin={hash:profile.profileHash,version:profile.version};
 const invocation={task:body.taskId??'manual',argumentHash:await contentHash(startArgsOf(body)),parts:{index:1,total:1},readiness:'ready'};
 const args={runId,size:sized.size,context,profile:pin,trigger,invocation};
 if(dryRun){
  const out=await runner.start({...args,dryRun:true});
  if(!out.ok)return filmRefusalAnswer(out);
  return json({status:'dry_run',dryRun:true,protocol:BATCH_PROTOCOL,filmsSelected:out.manifest.films.length,films:out.manifest.selectedIds.map(filmId=>({filmId:filmWireId(filmId)})),skipped:out.manifest.skipped.length,ending:out.manifest.ending,...filmUnknownEligibility(out.manifest.selection?.unknownEligibility)});
 }
 // Every write of this call is fenced on the lease of this fresh run id, so releasing that lease (and only it, at its epoch when known) also stops a late commit of this call.
 let lease=null,started=false,stage='lease_acquire',drainOnly=false;
 const cleanupIds={requestId,runId},release=()=>filmCleanup(cleanupIds,'lease_release',()=>runnerLease(env,runId,'release',null,lease?.epoch??null));
 // A failed step may still have committed. Only a run record that a repeat of this very start can join (a Task label or an invocation key) keeps the lease. Otherwise it is released: with no run record
 // there is nothing to hold, and a committed run that nobody can join (or that cannot be read now) is closed by the next start (recoverPredecessor).
 const abandon=async()=>{
  let joinable=false;
  // a run with nothing to generate cannot be joined: it is released, and the next start closes it
  if(ids.keyHash&&!drainOnly&&(stage==='runner_start'||stage==='answer'))await filmCleanup(cleanupIds,'run_probe',async()=>{joinable=(await runtime.runner.readRun(runId))?.status==='running';});
  if(!joinable)await release();
 };
 try{
  const taken=await runnerLease(env,runId,'acquire',ids.keyHash?ids:null);
  if(taken.status!=='owned'){
   const joined=ids.keyHash&&await filmRejoin(env,ids,rejoin);if(joined)return joined;
   return taken.status==='already_running'&&taken.runId?filmTurnedAway(env,body,requestId,taken,{atAcquire:true}):json(leaseRefusalAnswer(taken));
  }
  lease=taken;
  // a correlated acquire is a short claim: it becomes the run's lease (same epoch) before anything is written
  if(ids.keyHash){stage='claim_convert';const converted=await claimConverted(env,{runId,epoch:lease.epoch});if(converted.status!=='owned'){await release();return json(leaseRefusalAnswer(converted),409);}lease.expiresAt=Date.now()+RUNNER_LEASE_TTL;}
  stage='profile_record';
  const aux=await auxAuthority(env);
  await FilmPredictionRuntime.ensureProfileRecord(repository,profile,{journalActive:aux.journalActive===true});
  stage='gate_set';
  let refused=false;
  const answer=await filmGated(env,{runId,epoch:lease.epoch,requestId:requestId||runId},async held=>{
   stage='runner_start';
   let out;
   // after the runner's start, so the close of a dead run it has just recovered goes out with this same start
   try{out=await runner.start({...args,lease:held});}finally{await filmDeliverPending(env);}
   // the runner answers a storage failure as a refusal: it is a failed start like a thrown one
   if(!out.ok){refused=true;filmFailureLog('film_batch_start_failed',{requestId,runId,stage,error:{name:'refusal',code:out.refusal,message:String(out.detail??'')}});return filmRefusalAnswer(out,{runId});}
   if(out.status!=='started')return json({status:'idle',reason:out.reason,runId,protocol:BATCH_PROTOCOL,filmsSelected:0,films:[],...filmUnknownEligibility(out.unknownEligibility),...scheduledRunFields()});
   stage='answer';drainOnly=!out.manifest.films.length;
   const drained=await filmDrain(runner,out.manifest,held);
   // nothing to generate: the run only committed held results, so it is closed here and the answer is the ordinary empty one
   if(drainOnly){
    const closed=await runner.complete({runId,lease:held});
    if(!closed.ok)return filmRefusalAnswer(closed,{runId});
    await filmFlushStop(env,runId);
    return json({status:'idle',reason:drained?'held_drained':'held_drain_failed',runId,protocol:BATCH_PROTOCOL,filmsSelected:0,films:[],...(drained?{drained}:{}),...scheduledRunFields()});
   }
   started=true;
   return filmStartAnswer(runtime,out.manifest,{lease,size:sized.size,envelope,drained});
  });
  if(refused)await abandon();else if(!started)await release();
  return answer;
 }catch(error){
  filmFailureLog('film_batch_start_failed',{requestId,runId,stage,error});
  await abandon();
  throw error;
 }
}
// AIR-891: the held results this start took over are committed here, without a new generation. A failure does not fail the start: the rows stay held for the next one.
async function filmDrain(runner,manifest,lease){
 let results={};
 const log=(event,fields)=>console.log(JSON.stringify({event,runId:manifest.runId,...fields}));
 if(manifest.drain?.length){
  try{
   const out=await runner.submit({runId:manifest.runId,lease,useHeld:true});
   results=out.results||{};
   if(!out.ok)log('prediction_held_drain_failed',{code:String(out.refusal||'refused').slice(0,60)});
  }
  catch(error){log('prediction_held_drain_failed',{code:String(error?.code||'error').slice(0,60)});}
 }
 const committedIds=[],droppedReasons=(manifest.droppedStage||[]).map(row=>({filmId:filmWireId(row.filmId),reason:row.reason}));
 for(const [id,r] of Object.entries(results)){
  if(r.status==='created'||r.status==='already_current'){committedIds.push(filmWireId(id));continue;}
  log('prediction_held_drain_refused',{filmId:filmWireId(id),status:r.status,...(r.refusal?{refusal:r.refusal}:{})});
  // the verdicts on which the submit drops the held row (a moved reuse verdict keeps it)
  if(['stale_input','stale_owner','pointer_moved'].includes(r.status)&&r.detail!=='reuse_moved')droppedReasons.push({filmId:filmWireId(id),reason:r.status});
 }
 return committedIds.length||droppedReasons.length?{committed:committedIds.length,dropped:droppedReasons.length,committedIds,droppedIds:droppedReasons.map(row=>row.filmId),droppedReasons}:null;
}
async function filmFlushStop(env,runId){const aux=await auxAuthority(env);await auxFlushRow(env,aux,await PredictionAux.readOutboxRow(auxDb(env),PredictionAux.outboxKey('stop',runId)));}
async function filmManifestPart(env,runId,{part='envelope',filmId,taskId}={}){
 const found=await filmManifest(env,runId,taskId);
 if(found.refused){
  // the live holder's start may still be preparing (the `start_pending` answer points here): not stored yet is `manifest_pending`, not an unknown run
  const holder=found.refused.status===404?await loadJSON(env,RUNNER_LEASE_KEY):null;
  if(holder?.runId===runId&&Number(holder.expiresAt)>Date.now()&&(holder.taskId??'manual')===(taskId??'manual'))return {status:409,body:{error:'manifest_pending',code:'manifest_pending',retryAfterMs:START_POLL_MS}};
  return {status:found.refused.status,body:await found.refused.json()};
 }
 const {manifest}=found,live=await loadJSON(env,RUNNER_LEASE_KEY);
 if(live?.runId!==runId||!(Number(live.expiresAt)>Date.now()))return {status:409,body:{error:'The run no longer holds the lease',code:'lease_lost',runId}};
 if(part==='hold'){const stage=await PredictionAux.readStage(auxDb(env));return {status:200,body:{kind:'hold',runId,filmIds:stage.items.filter(item=>manifest.selectedIds.includes(item.filmId)).map(item=>filmWireId(item.filmId))}};}
 if(part==='item')return {status:409,body:{error:'Held items of this run are committed with useHeld',code:'item_not_served',runId}};
 const runtime=await filmRuntime(env),out=await (await filmModelView(runtime))(manifest,part,filmId===undefined?undefined:filmCanonicalId(filmId));
 if(!out.ok)return {status:409,body:{error:out.refusal,code:out.refusal,runId}};
 if(part==='envelope')out.part.parts=out.part.parts.map(entry=>entry.filmId?{...entry,filmId:filmWireId(entry.filmId)}:entry);
 return {status:200,body:out.part};
}
const filmSubmitted=(item,manifest)=>{
 if(!isObject(item))return item;
 const filmId=filmCanonicalId(item.filmId),entry=manifest.films.find(film=>film.filmId===filmId);
 return {...item,filmId,inputDigest:entry?.inputDigest};
};
const filmResults=results=>(Array.isArray(results)?results:Object.entries(results||{}).map(([filmId,value])=>({filmId,...value}))).map(({inputDigest,itemDigest,...value})=>({...value,filmId:value.filmId===null?null:filmWireId(value.filmId)}));
// The dry run of a submit: reads only. No lease, gate, run or storage write; each item is checked by the same validators against the stored manifest of the run, and `liveInput` says whether the Film's input is still the manifest's.
async function filmSubmitDryRun(env,body){
 if(body.taskId!==undefined&&!isTaskId(body.taskId))return json({error:'Invalid taskId',code:'invalid_task_id'},400);
 const manifest=await PredictionAux.readManifest(auxDb(env),body.runId);
 if(!manifest||manifest.keyScheme!=='film_id')return json({error:'Unknown run',code:'unknown_run'},404);
 if(body.taskId!==undefined&&manifest.invocation?.task!==body.taskId)return taskOwnerRefusal('task00',undefined,body.runId);
 if(body.manifestHash!==undefined&&body.manifestHash!==manifest.manifestHash)return json({error:'Manifest changed',code:'manifest_conflict'},409);
 const registry=(await fingerprintRegistryDigests()).registry;
 if(body.contract&&(body.contract.fingerprintSchemaVersion!==FINGERPRINT_SCHEMA_VERSION||(body.contract.fingerprintPromptVersion??1)!==FINGERPRINT_PROMPT_VERSION||body.contract.predictionPromptVersion!==PREDICTION_PROMPT_VERSION||body.contract.registryDigest!==registry))return contractChangedResponse();
 const items=(Array.isArray(body.items)?body.items:[]).map(item=>filmSubmitted(item,manifest));
 const {runner}=await filmRuntime(env),run=await runner.readRun(body.runId),live=await FilmPredictionRuntime.liveInputDigests(auxDb(env),items.map(item=>item.filmId).filter(id=>manifest.selectedIds.includes(id)));
 const results=items.map(item=>{
  const entry=manifest.films.find(film=>film.filmId===item.filmId),sent=item.assessment!==undefined;
  const done=(status,extra={})=>({filmId:filmWireId(item.filmId),status,...extra,assessment:!sent?'not_sent':status==='would_write'?'would_write':'not_applicable',dryRun:true});
  if(!entry)return done('not_in_manifest',{liveInput:'not_eligible'});
  if(run?.results?.[entry.filmId])return done('already_current',{liveInput:'not_eligible'});
  const liveInput=live.get(entry.filmId)===entry.inputDigest?'same':'changed',invalid=(stage,reportedBy,issues,claimed)=>done('validation_failure',{error:'parse_error',validation:{stage,reportedBy,issues,...(claimed?{claimed}:{})},liveInput});
  if(item.failure)return invalid('caller_reported','caller',[],callerFailureClaim(item.failure));
  if(entry.fingerprintMode!=='reuse'){
   if(!item.fingerprint)return invalid('fingerprint_missing','worker',[{path:'fingerprint',code:'required'}]);
   const found=fingerprintIssues(deriveFingerprintSource(item.fingerprint,entry.modelMetadata),entry.modelMetadata);if(found.length)return invalid('fingerprint_schema','worker',found);
  }
  const prediction=predictionIssues(item.prediction);if(prediction.length)return invalid('prediction_schema','worker',prediction);
  const assessment=assessmentIssues(item.assessment,entry.modelMetadata);if(assessment.length)return invalid('assessment_schema','worker',assessment);
  return done('would_write',{liveInput});
 });
 return json({status:'dry_run',dryRun:true,runId:body.runId,manifestHash:manifest.manifestHash,profile:{version:manifest.profile.version,hash:manifest.profile.hash},results,...scheduledRunFields()});
}
async function filmBatchWrite(env,body,requestId,kind){
 if(!isObject(body)||!isText(body.runId,100)||!Number.isInteger(body.epoch)||body.epoch<1)return json({error:'Invalid runId or epoch'},400);
 if(kind==='submit'&&body.dryRun===true)return filmSubmitDryRun(env,body);
 const found=await filmManifest(env,body.runId,body.taskId);if(found.refused)return found.refused;
 const {manifest}=found,{runner}=await filmRuntime(env);
 return filmGated(env,{runId:body.runId,epoch:body.epoch,requestId},async lease=>{
  const items=(Array.isArray(body.items)?body.items:[]).map(item=>filmSubmitted(item,manifest));
  const out=kind==='hold'?await runner.hold({runId:body.runId,lease,items}):await runner.submit({runId:body.runId,lease,...(body.useHeld===true?{useHeld:true}:{items})});
  if(!out.ok&&!out.results)return filmRefusalAnswer(out,{runId:body.runId,epoch:body.epoch});
  // held Films the start took over (`manifest.drain`) were never asked of the Task: they are not its pending work
  const run=await runner.readRun(body.runId),taken=new Set((manifest.drain||[]).map(film=>film.filmId)),pending=manifest.selectedIds.filter(id=>!taken.has(id)&&!run?.results?.[id]&&!run?.failures?.[id]);
  const stopped=run?.systemicStopReason||null;
  // the hold contract of ADR 0157 and the installed Task prompt: `status: held` and the Films of this request that are held
  if(kind==='hold'&&out.ok){const filmIds=out.results.filter(r=>r.status==='held').map(r=>filmWireId(r.filmId));return json({status:'held',runId:body.runId,epoch:body.epoch,manifestHash:manifest.manifestHash,filmIds,counts:{held:filmIds.length},results:filmResults(out.results),pendingFilmIds:pending.map(filmWireId),mustComplete:!!stopped,...(stopped?{stopReason:stopped}:{})});}
  return json({status:out.ok?'running':'blocked',...(out.ok?{}:{reason:out.refusal,code:out.refusal}),runId:body.runId,epoch:body.epoch,results:filmResults(out.results),pendingFilmIds:pending.map(filmWireId),mustComplete:!!stopped,...(stopped?{stopReason:stopped}:{})},out.ok?200:409);
 });
}
// AIR-1232 (ADR 0318): what the Worker executor uses of this module: the batch API itself, and for the shadow run the read-only selection with its model view and the submit's pure validators.
// enough to see past a few Scheduled Task runs
const EXECUTOR_HISTORY=12;
function predictionExecutorPorts(env){
 const post=async(path,body)=>{
  const url=new URL('https://executor.internal'+path),response=await enrichmentRoute(new Request(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),env,url);
  return response.json();
 };
 const shadowPlan=async(size,offset=0)=>{
  const serving=await filmServing(env);
  if(!serving||serving.refused)return {status:'blocked',reason:'route_unavailable'};
  const runtime=await filmRuntime(env),{runner,context,profile}=runtime;
  const out=await runner.start({runId:crypto.randomUUID(),size:offset+size,context,profile:{hash:profile.profileHash,version:profile.version},trigger:'scheduled',invocation:{task:'manual',argumentHash:await contentHash({shadow:size,offset}),parts:{index:1,total:1},readiness:'ready'},dryRun:true});
  if(!out.ok)return {status:'blocked',reason:out.refusal};
  const part=await filmModelView(runtime),parts=await Promise.all(out.manifest.films.slice(offset,offset+size).map(entry=>part(out.manifest,'film',entry.filmId)));
  return {status:'dry_run',profile:{version:profile.version,hash:profile.profileHash,body:profile.profile},films:parts.filter(entry=>entry.ok).map(entry=>entry.part.film)};
 };
 // AIR-1233: the named Films for a manual shadow run, whether or not they already have a prediction; read only, in the given order.
 const shadowFilms=async ids=>{
  const serving=await filmServing(env);
  if(!serving||serving.refused)return {status:'blocked',reason:'route_unavailable'};
  const {profile}=await filmRuntime(env),canonical=ids.map(filmCanonicalId),records=await FilmPredictionRunnerProviders.createInputReader(auxDb(env))(canonical),films=[],skipped=[];
  for(const id of canonical){
   const record=records.get(id),filmId=filmWireId(id);
   if(record?.state!=='ready'){skipped.push({filmId,failed:'input_unavailable'});continue;}
   const metadata=Object.fromEntries(Object.entries(record.modelMetadata).filter(([,value])=>value!==null&&value!==undefined));
   films.push({filmId,plan:'fingerprint_and_prediction',modelMetadata:{...metadata,id:filmId}});
  }
  return {status:'dry_run',profile:{version:profile.version,hash:profile.profileHash,body:profile.profile},films,skipped};
 };
 const validate=(item,film)=>[
  ...(item.fingerprint?fingerprintIssues(deriveFingerprintSource(item.fingerprint,film.modelMetadata),film.modelMetadata):[]),
  ...predictionIssues(item.prediction),...assessmentIssues(item.assessment,film.modelMetadata)];
 // whether a run holds the lease, and how the latest run ended: what the executor's tick needs, from records that already exist
 const activity=async now=>{
  const [lease,history]=await Promise.all([loadJSON(env,RUNNER_LEASE_KEY),predictionRunHistory(env,EXECUTOR_HISTORY)]);
  const busy=!!lease?.runId&&Number(lease.expiresAt)>now;
  // AIR-1246: a run of a standing Scheduled Task is not the executor's: it neither holds the start nor cancels the executor's own wait, so it is skipped
  const ofTask=async run=>isTaskId(run.taskId??(run.runId?(await PredictionAux.readManifest(auxDb(env),run.runId))?.invocation?.task:null));
  const stopOf=run=>run.stopReason??run.reason??((run.status??run.state)==='running'?'crashed':null);
  // runs in a row that committed nothing and ended abnormally: the tier of the next wait
  let latest=null,streak=0;
  for(const run of history){
   if(await ofTask(run))continue;
   latest??=run;
   const stop=stopOf(run);
   if(!(PredictionExecutor.INTERRUPTED_STOPS.has(stop)||PredictionExecutor.OUTAGE_STOPS.has(stop))||Object.keys(run.results||{}).length)break;
   if(++streak>=PredictionExecutor.RETRY_MINUTES.length)break;
  }
  if(!latest)return {busy,stop:null,endedAt:null};
  // a run still open without a live lease: its instance died; it ended when its lease ran out
  if(!busy&&(latest.status??latest.state)==='running'){
   const expired=lease?.runId===latest.runId&&Number(lease.expiresAt)>0?Number(lease.expiresAt):Date.parse(latest.createdAt??latest.startedAt)+RUNNER_LEASE_TTL;
   return {busy,stop:'crashed',runId:latest.runId,streak,endedAt:Number.isFinite(expired)?new Date(expired).toISOString():null};
  }
  return {busy,runId:latest.runId,streak,stop:latest.stopReason??latest.reason??null,endedAt:latest.completedAt??latest.endedAt??null};
 };
 return {post,shadowPlan,shadowFilms,validate,activity};
}
async function filmHeartbeat(env,body){
 const found=await filmManifest(env,body?.runId,body?.taskId);if(found.refused)return found.refused;
 const {runner}=await filmRuntime(env),run=await runner.readRun(body.runId);
 if(!run||run.status!=='running')return json({error:'Unknown or completed run'},409);
 const lease=await runnerLease(env,run.runId);
 if(lease.status!=='owned')return json(leaseRefusalAnswer(lease),409);
 if(lease.epoch!==run.epoch)return json({status:'lease_lost',runId:run.runId},409);
 return json({status:'running',runId:run.runId,protocol:BATCH_PROTOCOL,epoch:lease.epoch,expiresAt:lease.expiresAt});
}
async function filmComplete(env,body,requestId){
 const found=await filmManifest(env,body?.runId,body?.taskId);if(found.refused)return found.refused;
 const {runner}=await filmRuntime(env),run=await runner.readRun(body.runId);
 if(!run)return json({error:'Unknown run'},404);
 const reason=typeof body.reason==='string'&&!NORMAL_COMPLETE.includes(body.reason)?systemicReason(body.reason):null;
 const counts=state=>{const values=Object.values(state.results||{});return {created:values.filter(v=>v.kind==='created').length,recalculated:values.filter(v=>v.kind==='recalculated').length,failed:Object.keys(state.failures||{}).length,pending:(state.selectedIds||[]).filter(id=>!state.results?.[id]&&!state.failures?.[id]).length};};
 const finish=async lease=>{
  const out=await runner.complete({runId:run.runId,lease,reason});
  if(!out.ok)return filmRefusalAnswer(out,{runId:run.runId});
  await filmFlushStop(env,run.runId);
  return json({runId:run.runId,status:out.status,...(out.stopReason?{stopReason:out.stopReason}:{}),counts:counts(await runner.readRun(run.runId))});
 };
 if(run.status!=='running')return finish({runId:run.runId,epoch:run.epoch,token:'terminal'});
 const answer=await filmGated(env,{runId:run.runId,epoch:run.epoch,requestId},finish);
 if(answer.status===200)await runnerLease(env,run.runId,'release');
 return answer;
}
async function timedBatchStep(env,step,body,requestId,work){
 let timer=null,timed=env;
 try{timer=createStepTimer();timed=stepTimedEnv(env,timer);if(timer&&typeof timer.identify==='function')timer.identify({requestId});}catch{timer=null;timed=env;}
 // The authority marker only, never the object scope: reads in this request reuse the marker until the request's own database writes (the lease acquire is the first), so the post-lease preflight reads it afresh.
 try{if(typeof PredictionD1!=='undefined'&&typeof PredictionD1.scopeRequest==='function')timed=PredictionD1.scopeRequest(timed);}catch{/* an unscoped start reads the marker every time */}
 let status=null;
 try{const response=await work(timed);status=response&&typeof response.status==='number'?response.status:null;return response;}
 catch(error){status=0;throw error;}
 finally{try{if(timer){const id=typeof requestId==='string'&&SAFE_LOG_ID.test(requestId)?requestId:null,run=typeof body?.runId==='string'&&SAFE_LOG_ID.test(body.runId)?body.runId:null;console.log(JSON.stringify(timer.summary(step,{requestId:id,runId:run,status})));}}catch{/* logging never changes the outcome */}}
}
// The document GET /api/enrichment/schema serves; the batch manifest carries the same one, so a model needs no further read.
function enrichmentSchemaDocument(){return {profile:{schemaVersion:1,required:['ratingScale','positiveSignals','negativeSignals','characterLogic','pace','payoffEnding','genrePreferences','comedyPreferences','horrorPreferences','scifiAdventurePreferences','actionPreferences','anchorFilms','hardSkips','calibration'],textFields:['ratingScale','characterLogic','pace','payoffEnding','genrePreferences','comedyPreferences','horrorPreferences','scifiAdventurePreferences','actionPreferences','calibration'],listFields:['positiveSignals','negativeSignals','hardSkips'],anchorFilms:{title:'string',rating:'0.5…5.0 in 0.5 steps',reason:'string'}},fingerprint:{fingerprintSchemaVersion:FINGERPRINT_SCHEMA_VERSION,plotMechanics:MECHANICS,execution:EXECUTION,requiredExecution:GENERAL_EXECUTION,moodLabels:'2–4 short labels, preferably canonical vocabulary labels; raw input preserved and mapped at write',moodVocabulary:MOOD_LABELS,moodMapping:{version:MOOD_MAPPING_VERSION,groups:MOOD_GROUPS},strengths:'short string array',risks:'short string array',confidence:CONFIDENCE,sourceBasis:SOURCE_BASIS,sourceRefs:'URL or model_knowledge',evidence:'optional; see contract.fingerprint.evidence. Omitting the key keeps a legacy fingerprint'},prediction:{predictedRating:'0.5…5.0 in 0.5 steps',probability4Plus:'number 0…1',confidence:CONFIDENCE,matchSignals:'0–3 short strings',mainRisk:'one short string or null',moodLabels:'2–4 short labels, preferably canonical vocabulary labels; raw input preserved and mapped at write',moodVocabulary:MOOD_LABELS,moodMapping:{version:MOOD_MAPPING_VERSION,groups:MOOD_GROUPS}},contract:schemaContract(),rules:['Do not infer execution quality from premise alone; use unknown if evidence is insufficient','Do not use or request actual user rating for the target film','Check the fingerprint and prediction against contract before prediction_batch_submit: every required execution dimension present, every enum value from its list (payoff and ending_quality use weak, mixed, strong, unknown, not medium; hero_vulnerability uses low, mixed, high, unknown), moodLabels 2–4 labels. A rejected item returns results[].validation.issues with the field path and code.']};}
// GET /api/enrichment/runner (and the enrichment_runner MCP tool): the live runner contract. Since ADR 0167 batch runner v2 is the only protocol; the one-film
// v5 start/next/submit routes and tools are retired. pipelineVersion stays the stored run format of the shared run records, unchanged by the retirement.
function predictionRunnerContract(){return {pipelineVersion:5,protocol:BATCH_PROTOCOL,retiredProtocols:['v5'],leaseTtlMs:RUNNER_LEASE_TTL,heartbeat:'/api/enrichment/heartbeat',complete:'/api/enrichment/complete',read:'/api/enrichment/runner',itemFailures:{reportVia:'batch submit items[].failure {kind, reason}',allowedKinds:['parse_error','validation_error'],retryable:true,retryBaseMs:3600000,validation:{preflight:'prediction_batch_validate (read-only) or GET /api/enrichment/schema contract',reportedVia:'batch submit results[].validation {stage, reportedBy, issues[{path, code}]}',issueCodes:ISSUE_CODES}},batchRunner:{version:BATCH_RUNNER.version,protocol:BATCH_PROTOCOL,start:'/api/enrichment/batch/start',submit:'/api/enrichment/batch/submit',hold:'/api/enrichment/batch/hold',manifestFormat:BATCH_MANIFEST_FORMAT,...batchLimits(),requires:{predictionAuthority:'d1'}},instructions:['Batch start returns already_running: exit immediately, do not adopt its runId.','One batch start returns the whole manifest with the profile, schema and metadata; generate, validate, hold and submit its films in groups of at most 10 with the runId and lease epoch.','Lease TTL is 12 minutes. Heartbeat before model calls and at least every 5 minutes during long calls; every start, hold and submit also renews it.','Malformed or invalid per-film output: submit {filmId,failure:{kind,reason}} and continue. Never complete for one item failure.','Complete with reason manifest_spent once every manifest film is settled while ready films remain in the queue; omit reason when the queue is empty; otherwise pass the real systemic stop reason.','A formed response does not prove the client received it. Send or read X-Request-Id. On an external or systemic stop, complete may include fault {origin, failedStep, providerErrorCode, httpStatus, receivedRequestId}. Omit fault when the cause is unknown. A fault on a normal completion is rejected.']};}
function runSummary(r){return {runId:r.runId,processed:Object.values(r.results||{}).filter(x=>x!=='failed').length,batchCount:r.batchCount||1,lastHeartbeatAt:r.lastHeartbeatAt||null,hotRemaining:r.hotRemaining??null,coldRemaining:r.coldRemaining??null,stopReason:r.stopReason||null,sourceProgrammeRunId:r.sourceProgrammeRunId,tasteProfileVersion:r.tasteProfileVersion,tasteProfileHash:r.tasteProfileHash,fingerprintSchemaVersion:r.fingerprintSchemaVersion,predictionPromptVersion:r.predictionPromptVersion,eligibleCount:r.eligibleCount,selectedCount:r.selectedIds.length,batchSize:r.batchSize??r.selectedIds.length,adaptivePlan:r.adaptivePlan||null,deadlineAt:r.deadlineAt||null,status:r.status,trigger:r.trigger||'manual',startedAt:r.createdAt,finishedAt:r.completedAt||null,checked:Object.keys(r.results||{}).length,added:Object.values(r.results||{}).filter(x=>runOutcome(x)==='created').length,updated:Object.values(r.results||{}).filter(x=>runOutcome(x)==='recalculated').length,failed:Object.keys(r.failures||{}).length,hotProcessed:Object.entries(r.results||{}).filter(([id,status])=>['created','recalculated'].includes(status)&&r.selectionKind?.[id]==='hot').length,coldProcessed:Object.entries(r.results||{}).filter(([id,status])=>['created','recalculated'].includes(status)&&r.selectionKind?.[id]==='cold').length};}
async function checkedRun(env,id){if(!isText(id,100))return null;return loadJSON(env,runKey(id));}
function parseBatchStartToolText(text){
 if(typeof text!=='string'||!text)return {ok:false,code:'truncated_manifest'};
 try{
  const value=JSON.parse(text);
  return usableBatchManifest(value)?{ok:true,manifest:value}:{ok:false,code:'incomplete_manifest'};
 }catch{return {ok:false,code:'truncated_manifest'};}
}
function batchManifestPartBody(stored,part,filmId){
 if(part==='envelope')return batchManifestEnvelope(stored);
 if(part==='profile')return {kind:'profile',runId:stored.runId,manifestHash:stored.manifestHash,profile:stored.profile};
 if(part==='contract')return {kind:'contract',runId:stored.runId,manifestHash:stored.manifestHash,contract:stored.contract};
 if(part==='film'){
  const film=(stored.films||[]).find(item=>item.filmId===filmId);
  if(!film)return null;
  return {kind:'film',runId:stored.runId,manifestHash:stored.manifestHash,film};
 }
 return undefined;
}
function heldItemBody(item){return batchPick(item,BATCH_ITEM_KEYS);}
function assembleOwnedBatchManifest(envelope,profilePart,contractPart,filmParts){
 if(!isObject(envelope)||envelope.kind!=='envelope'||!Array.isArray(envelope.parts))return {ok:false,code:'incomplete_manifest'};
 if(!isObject(profilePart)||profilePart.kind!=='profile'||profilePart.manifestHash!==envelope.manifestHash)return {ok:false,code:'incomplete_manifest'};
 if(!isObject(contractPart)||contractPart.kind!=='contract'||contractPart.manifestHash!==envelope.manifestHash)return {ok:false,code:'incomplete_manifest'};
 const wanted=envelope.parts.filter(part=>part.kind==='film');
 if(!Array.isArray(filmParts)||filmParts.length!==wanted.length)return {ok:false,code:'incomplete_manifest'};
 const byId=new Map(filmParts.filter(part=>isObject(part)&&part.kind==='film'&&part.manifestHash===envelope.manifestHash&&isObject(part.film)).map(part=>[part.film.filmId,part.film]));
 const films=[];
 for(const part of wanted){const film=byId.get(part.filmId);if(!film)return {ok:false,code:'incomplete_manifest'};films.push(film);}
 const {kind,parts,...rest}=envelope;
 const manifest={...rest,profile:profilePart.profile,contract:contractPart.contract,films};
 return usableBatchManifest(manifest)?{ok:true,manifest}:{ok:false,code:'incomplete_manifest'};
}
// A part readback writes nothing, so it runs as a timed step with the per-request authority marker scope (the markers are read once for the request, not once per key) and its own `prediction_step_timing` line.
// A refusal of the auxiliary D1 authority (closed, unavailable, a moved generation) is a typed answer, never a pending wait and never the raw error text: the durable store, not the run, is the cause.
async function ownedBatchManifest(env,runId,opts={}){
 try{return await timedBatchStep(env,'batch_manifest',{runId},null,async timed=>{
  const serving=await filmServing(timed);
  if(!serving)return {status:409,body:{error:'The prediction runner serves the film.id route only',code:'prediction_film_id_required',reason:'prediction_film_id_required'}};
  return serving.refused?{status:503,body:await serving.refused.json()}:filmManifestPart(timed,runId,opts);
 });}
 catch(error){
  const code=typeof error?.code==='string'?error.code:'';
  if(!code.startsWith('prediction_aux_'))throw error;
  const typed=code==='prediction_aux_closed'||code==='prediction_aux_cas'?code:'prediction_aux_unavailable';
  return {status:503,body:{...PredictionAux.auxRefusal(typed),code:typed}};
 }
}
const contractChangedResponse=()=>json({error:'Contract changed; start a new run',code:'contract_changed'},409);
async function enrichmentStatus(env){const recent=(await diagnosticHistory(env,20)).runs;const [profile,run,report,queue,discoveryRead,lease,eventOutbox]=await Promise.all([loadJSON(env,profileKey),loadJSON(env,ENRICHMENT_KEY+'latest-run.json'),loadJSON(env,'programme.json'),queueStatus(env),loadJSON(env,'epg/discovery-status.json').then(value=>({value}),()=>({value:null,unavailable:true})),loadJSON(env,RUNNER_LEASE_KEY),eventOutboxStatus(env)]);const summary=run?runSummary(run):null,state=run?.status==='running'?(lease?.runId===run.runId&&lease.expiresAt>Date.now()?'running':'blocked'):run?.status==='partial'?'blocked':run?.status==='complete'?'completed':'idle',live={state,runId:run?.runId||null,startedAt:run?.createdAt||null,lastHeartbeatAt:state==='running'&&lease&&lease.runId===run?.runId?lease.heartbeatAt:run?.lastHeartbeatAt||null,added:summary?.added||0,failed:summary?.failed||0,hotRemaining:queue?.hotRemaining??null,coldRemaining:queue?.coldRemaining??null,currentBatchSize:state==='running'?run.batchSize??null:null};return {...live,diagnostics:compactDiagnostics(recent.find(row=>row.runId===run?.runId)||recent[0]||null),live,currentRun:state==='running'?live:null,recentRuns:recent.filter(r=>r.state!=='running').slice(0,10),profileVersion:profile?.version||null,fingerprintSchemaVersion:FINGERPRINT_SCHEMA_VERSION,fingerprintPromptVersion:FINGERPRINT_PROMPT_VERSION,predictionPromptVersion:PREDICTION_PROMPT_VERSION,compatibility:{profileMode:PREDICTION_PROFILE_MODE,fingerprintMode:PREDICTION_FINGERPRINT_MODE},lastRun:run?{...runSummary(run),counts:run.counts||null,failures:run.failures,reason:run.reason||null,completedAt:run.completedAt||null}:null,selectedCount:queue?(queue.computed?null:(queue.hotCount||0)+(queue.coldCount||0)):report?eligibleEnrichmentFilms(report).length:0,pendingCount:queue?.pendingCount??null,discovery:discoveryRead.value||null,...(discoveryRead.unavailable?{discoveryStatus:'unavailable'}:{}),queue,eventOutbox};}
// AIR-586. The view needs a catalog film only for `allEnrichmentFilms` (its id, its TMDB identity and the policy verdict) and the freshness rule (`indexed`
// reads `id` and `genres`). Identity SEARCH of the on-screen ids (`readAdmissionsById`) feeds this projection; the GET does not dump `epg/discovered-films.json`
// or the completed programme `catalogFilms`.
// The verdict is taken on the whole stored film, a film it excludes is left out, and the rest keep `id`, `tmdbId`, `genres` and
// `genreIds`: on those fields alone the policy can only answer what it answered on the whole film or a verdict that does not exclude (documentary is decided
// by the genres, concert needs a title, an overview or a category), so `allEnrichmentFilms` keeps exactly the films it kept before.
const GENRE_CATALOG_PROJECTION={project:film=>{
 if(!film||typeof film!=='object')return film;
 if(policyExcludedEnrichmentFilm(film))return undefined;
 const out={id:film.id,tmdbId:film.tmdbId};
 if(Object.hasOwn(film,'genres'))out.genres=film.genres;
 if(Object.hasOwn(film,'genreIds'))out.genreIds=film.genreIds;
 return out;
}};
function projectGenreCatalog(catalog){
 if(!catalog||typeof catalog!=='object'||Array.isArray(catalog))return catalog;
 const out={};
 for(const [id,film] of Object.entries(catalog)){const value=GENRE_CATALOG_PROJECTION.project(film);if(value!==undefined)out[id]=value;}
 return out;
}
// AIR-697: a Watchlist member keyed by its Letterboxd id shows the forecast already stored under the verified canonical movie spelling. Read-time only. The copy is the whole immutable tuple (prediction, fingerprint, hash, impact facet) or nothing: a member that already has a prediction or a fingerprint keeps its own facts, and a partial source is not reused. actualRating and watched stay the member's. Membership is the current lid set (or the published watchlist document when the Watchlist marker is not live), so an addition after the last EPG publication is included and a removed member is not.
function forecastTuple(item){
 const hash=item?.fingerprintHash;
 const impact=item?.impactFeatures;
 if(!item?.prediction||!hash||!item.fingerprint||item.fingerprint.fingerprintHash!==hash||!impact||impact.fingerprintHash!==hash)return null;
 if(item.prediction.fingerprintHash!=null&&item.prediction.fingerprintHash!==hash)return null;
 return item;
}
function filmContext(films,holders,id){
 const spec=holders.get(id);
 if(!spec)return films?.get(id)||null;
 const own=films?.get(spec.genreId)||null,holder=films?.get(spec.holder)||null;
 return {...(holder||{}),...(own||{}),id:spec.holder,genres:own?.genres||holder?.genres};
}
async function watchlistPredictionAliases(env,index,{programme,watchlist,memberIds,box}={}){
 const source=index&&typeof index==='object'&&!Array.isArray(index)?index:{};
 const pin=box&&typeof box==='object'?box:{};
 let raw=[],films=[];
 try{
  if(programme==null||watchlist==null){
   const [loadedProgramme,loadedWatchlist]=await Promise.all([loadJSON(env,'programme.json'),loadJSON(env,'watchlist.json')]);
   if(programme==null)programme=loadedProgramme;
   if(watchlist==null)watchlist=loadedWatchlist;
  }
  raw=[...(Array.isArray(programme?.films)?programme.films:[]),...(Array.isArray(watchlist?.films)?watchlist.films:[])];
  const ids=Array.isArray(memberIds)?memberIds:(watchlist?.films||[]).map(film=>film&&film.id!=null?String(film.id):null).filter(Boolean);
  films=ids.map(id=>({id}));
 }catch(error){if(error?.code==='watchlist_authority_moved')throw error;return {index:source,box:null};}
 const typed=new Map();
 for(const film of films)if(film&&film.id!=null)typed.set(String(film.id),{movie:null,refuse:false});
 const note=film=>{
  if(!film||film.id==null)return;
  const id=String(film.id),row=typed.get(id);
  if(!row)return;
  const link=film.tmdbLink;
  if(link?.status==='resolved'&&link.link?.type==='tv')row.refuse=true;
  if(link?.status==='resolved'&&link.link?.type==='movie'){
   const mid=String(link.link.id);
   if(row.movie&&row.movie!==mid)row.refuse=true;
   if(film.tmdbId!=null&&String(film.tmdbId)!==mid)row.refuse=true;
   row.movie=mid;
  }
 };
 for(const film of raw)note(film);
 for(const film of films)note(film);
 const lids=[...typed.keys()].filter(id=>id&&!id.startsWith('tmdb_')&&!typed.get(id).refuse&&!source[id]?.prediction&&!source[id]?.fingerprint&&!source[id]?.fingerprintHash);
 if(!lids.length||typeof CanonicalCatalogReader==='undefined'||typeof CanonicalCatalogReader.verifiedLetterboxdMovies!=='function')return {index:source,box:pin.gate?pin:null};
 let verified=[];
 try{verified=await CanonicalCatalogReader.verifiedLetterboxdMovies(env,lids);}
 catch(error){const code=String(error?.code||'');if(code.startsWith('film_person_')||code==='canonical_read_unavailable')throw error;return {index:source,box:pin.gate?pin:null};}
 const next={...source};
 for(const [lid,tmdb] of verified){
  if(!/^[1-9]\d{0,11}$/.test(String(tmdb)))continue;
  const row=typed.get(lid);
  if(!row||row.refuse||(row.movie&&row.movie!==String(tmdb)))continue;
  const owned=forecastTuple(source['tmdb_'+tmdb]);
  if(!owned||next[lid]?.prediction||next[lid]?.fingerprint)continue;
  const base={...(next[lid]||{})};
  base.prediction=owned.prediction;base.fingerprint=owned.fingerprint;base.fingerprintHash=owned.fingerprintHash;base.impactFeatures=owned.impactFeatures;base.aliasHolder='tmdb_'+tmdb;
  next[lid]=base;
 }
 return {index:next,box:pin.gate?pin:null};
}
// The screen both Predictions routes answer for: the Finds page (the same input as GET /api/catalog/available) and the current Watchlist overlay. `memberIds` is their union of ids.
async function viewScreen(pinned,request,predictionScope){
 const query=typeof availablePageQuery==='function'?availablePageQuery(request):null;
 const now=Date.now();
 const wbox={};
 const pin=pinned.epgPin;
 const d1Page=pin?.authority==='d1'&&!!pin.programmeRunId&&pin.generation!=null&&typeof PublishedEpg!=='undefined'&&typeof PublishedEpg.readFindsPage==='function';
 let pageFilms=[];
 if(d1Page&&typeof pinWatchlistForFinds==='function')await pinWatchlistForFinds(pinned,wbox);
 if(!(typeof availablePageEmpty==='function'&&availablePageEmpty(query))&&d1Page){
  if(predictionScope&&query)query.staleVersions=await predictionScope.staleVersions();
  // AIR-1272: the same page as «Редкие гости» of the Finds; an unanswerable filter only widens the overlay.
  if(query?.rareOnly&&typeof AiringRarityRead!=='undefined'){const rare=await AiringRarityRead.rarityFilter(pinned,{nowMs:now});if(rare.available)query.filmPredicate=rare.where('pe.film_id');}
  // The same floor as the Finds page. Here it only picks which predictions are overlaid, so an unread setting does not fail the view.
  if(query&&typeof findsHomeRules==='function'){try{query.home=await findsHomeRules(pinned);}catch{/* the built-in floor */}}
  const page=await PublishedEpg.readFindsPage(pinned,typeof findsPageInput==='function'?findsPageInput(pin,query||{},now,predictionScope):{programmeRunId:pin.programmeRunId,generation:pin.generation,from:now-(typeof CATALOG_ARCHIVE_MS==='number'?CATALOG_ARCHIVE_MS:72*3600000),to:now+(typeof CATALOG_FUTURE_MS==='number'?CATALOG_FUTURE_MS:24*3600000),now,limit:16});
  pageFilms=typeof findsPageOverlayFilms==='function'?findsPageOverlayFilms(page):(page?.tmdbIds||[]).map(tmdb=>({id:'tmdb_'+tmdb,tmdbId:String(tmdb)}));
 }
 const watchlistOverlay=typeof viewWatchlistOverlayFilms==='function'?await viewWatchlistOverlayFilms(pinned,wbox):{films:[],lids:[]};
 const memberIds=[...new Set([
  ...pageFilms.map(film=>film&&film.id!=null?String(film.id):null).filter(Boolean),
  ...(watchlistOverlay.lids||[]).map(id=>String(id))
 ])];
 return {pageFilms,watchlistOverlay,memberIds,wbox,d1Page};
}
function viewAliasHolders(index){
 const holders=new Map();
 for(const [id,item] of Object.entries(index||{}))if(item?.aliasHolder){holders.set(id,{holder:item.aliasHolder,genreId:id});if(!holders.has(item.aliasHolder))holders.set(item.aliasHolder,{holder:item.aliasHolder,genreId:id});}
 return holders;
}
async function enrichmentView(env,request){
 const scope=typeof PredictionViewRead!=='undefined'?await PredictionViewRead.select(env):null;
 if(scope&&!scope.legacy)return canonicalEnrichmentView(env,scope,request);
 const pinned=await pinEpg(env);
 // AIR-903. Do not page prediction_fingerprint (`film_id>?`) or the whole Personal key set for this GET,
 // and do not dump epg/discovered-films.json, composeWatchlistRead, the completed programme
 // catalogFilms, sealed programme members, or overlayFactView of every fact-bearing Personal key
 // row. Overlay the filtered `readFindsPage` as GET /api/catalog/available (window, channel/genre/
 // credits, period/lastChance, Finds floor, LIMIT ~16) UNION current Watchlist lids (indexed
 // watchlist_member when D1 live, else published watchlist.json; plus verified movie TMDB holders
 // of those lids so AIR-697 alias copy still has a source). Main-grid cards read enrichment.films
 // only; GET /api/programme does not overlay viewItems. started / rewatch / minActual empty the
 // Finds slice and still overlay current lids. The footer still pages overlayFactView for
 // collection totals. Empty shells from the live overlay are dropped so the body still lists only
 // keys with a rating, watch, watchlist fact, fingerprint or prediction. Catalog-only prediction
 // keys are not listed. A world without viewItems keeps the fixture derivedViewIndex seam and
 // does not prune planted watched:null shells. Freshness genres on that seam come from
 // programme.json so a planted key is not fail-closed stale; live viewItems SEARCH the on-screen
 // ids (Finds page UNION current lids). GET writes nothing.
 const {pageFilms,watchlistOverlay,memberIds,wbox,d1Page}=await viewScreen(pinned,request,null);
 const profile=await loadJSON(pinned,profileKey);
 const programme={films:pageFilms};
 const stored=overlayRatingsSeed(typeof overlayFindsRatings==='function'&&typeof overlayViewFactPredictions==='function'?await overlayViewFactPredictions(pinned,{pageFilms,watchlistFilms:watchlistOverlay.films}):typeof overlayFindsRatings==='function'?await overlayFindsRatings(pinned,{catalog:{},programme,watchlist:{films:watchlistOverlay.films||[]},metadata:{}}):await readViewIndex(pinned));
 const alias=await watchlistPredictionAliases(pinned,stored,{programme,watchlist:{films:watchlistOverlay.films||[]},memberIds,box:wbox});
 // Empty viewItems shells are dropped only on the live overlay. The derivedViewIndex / fixture
 // seam already emits keys with facts, including planted watched:null shells that must stay.
 const liveOverlay=typeof findsRatingsOverlayReady==='function'&&findsRatingsOverlayReady();
 const index=liveOverlay?pruneEmptyViewIndex(alias.index):alias.index;
 const freshness=await predictionFreshness(pinned,profile);
 if(wbox.gate&&!alias.box)alias.box=wbox;
 // Overlay IN is the Finds page UNION current lids (or lids alone when there is no published D1
 // page / startedOnly). Genre SEARCH follows that union on the live overlay. The fixture
 // derivedViewIndex seam still lists planted keys, so it needs programme.json genres; that is
 // not a dump of every Personal key and not sealed programme members.
 const genreReport=d1Page||liveOverlay?programme:(await loadJSON(pinned,'programme.json'))||programme;
 const films=await viewGenreFilms(pinned,freshness,genreReport,index,{lids:memberIds,screenOnly:true});
 const holders=viewAliasHolders(index);
 const body=await attachEnrichmentPersonal(pinned,enrichmentViewBody(index,profile,freshness,id=>filmContext(films,holders,id)));
 if(alias.box&&typeof watchlistStill==='function')await watchlistStill(pinned,alias.box);
 if(scope?.legacy)await scope.still();
 return body;
}
async function attachEnrichmentPersonal(env,body){
 if(typeof PersonalConsumerRoute==='undefined'||typeof PersonalConsumerRoute.attachViewPersonalRoute!=='function')return body;
 const routed=await PersonalConsumerRoute.attachViewPersonalRoute(env,body.films);
 if(routed.state==='unavailable'){const error=new Error(routed.reason||'personal_unavailable');error.code='personal_unavailable';throw error;}
 if(routed.state==='ok')return {...body,films:routed.films};
 return body;
}
async function viewGenreFilms(pinned,freshness,report,index,{lids,screenOnly=false}={}){
 if(!freshness.needsGenres)return null;
 if(report==null)report=typeof viewSealedProgramme==='function'?await viewSealedProgramme(pinned):await loadJSON(pinned,'programme.json');
 const ids=new Set();
 const add=film=>{
  if(!film||typeof film!=='object')return;
  if(film.id!=null)ids.add(String(film.id));
  if(film.tmdbId!=null)ids.add('tmdb_'+String(film.tmdbId));
 };
 for(const film of report?.films||[])add(film);
 for(const id of lids||[])if(id!=null)ids.add(String(id));
 if(!screenOnly)for(const id of Object.keys(index||{}))ids.add(id);
 let catalog={};
 const wanted=[...ids];
 if(wanted.length&&typeof DiscoveryAuthority!=='undefined'&&typeof DiscoveryAuthority.readAdmissionsById==='function'){
  const routed=await DiscoveryAuthority.readAdmissionsById(pinned,wanted);
  if(routed?.handled)catalog=projectGenreCatalog(Object.fromEntries(routed.films));
 }
 if(!Object.keys(catalog).length){
  for(const film of report?.films||[]){
   const value=GENRE_CATALOG_PROJECTION.project(film);
   if(value!==undefined&&film?.id!=null)catalog[String(film.id)]=value;
  }
 }
 return new Map(allEnrichmentFilms(report||{films:[]},catalog).map(f=>[String(f.id),f]));
}
function enrichmentViewBody(index,profile,freshness,contextOf){
return {moodVocabulary:{version:MOOD_MAPPING_VERSION,labels:MOOD_LABELS,groups:MOOD_GROUPS},profile:profile?{version:profile.version,updatedAt:profile.updatedAt}:null,compatibility:{profileMode:freshness.mode,fingerprintMode:freshness.fingerprintMode,...fingerprintTarget()},films:Object.fromEntries(Object.entries(index||{}).map(([id,item])=>{const p=item.prediction,f=item.fingerprint,facet=canonicalMoodFacet(f,p);return [id,{moodIds:facet.moodIds,moodGroups:moodPresentationGroups(facet.mapping),fingerprint:f&&f.fingerprintHash===item.fingerprintHash?{plotMechanics:f.plotMechanics||[],moodIds:facet.moodIds,execution:executionFacet(f.execution)}:null,prediction:p?{predictedRating:p.predictedRating,probability4Plus:p.probability4Plus,confidence:p.confidence,matchSignals:p.matchSignals,mainRisk:p.mainRisk,moodIds:facet.moodIds,...(Object.hasOwn(p,'confidenceAssessment')?{confidenceAssessment:p.confidenceAssessment,fingerprintHash:p.fingerprintHash??null}:{}),stale:!freshness.indexed(item,contextOf(id))}:null,actualRating:item.actualRating??null,watched:item.watched===true?true:item.watched===false?false:null}];}))};
}
// AIR-921 (ADR 0245 P17e), bounded by AIR-891: `/api/enrichment/view` at the `film_id` route. The key set is the screen of the legacy route (the Finds page UNION the current Watchlist lids and their verified movie
// TMDB holders), never the whole prediction population or every Personal key. Ownership is canonical: the prediction facts come from the 0064 tables by canonical `film.id` (`scope.read`, the shared identity
// contract) and the Personal facts (watched, actual rating) of exactly those keys from the Ratings domain; neither needs the other, and a key with neither fact is not listed. Currency is the pure rule over the
// canonical recovery provider. `scope.still()` closes identity, recovery and LAST the route: any movement refuses the whole response. GET writes nothing.
async function canonicalEnrichmentView(env,scope,request){
 const pinned=await pinEpg(env);
 const {pageFilms,watchlistOverlay,memberIds,wbox}=await viewScreen(pinned,request,scope);
 const keys=findsRatingsAliasIds({},{films:pageFilms},{films:watchlistOverlay.films||[]},{});
 const [profile,personal]=await Promise.all([loadJSON(pinned,profileKey),personalViewIndex(env,keys)]);
 // Read cost (28 Dec 2026): identity is classified set-wise, as the footer does (incident of 26 December). Per key it cost a snapshot statement per few keys, read again by `scope.still()`, on every view load. A clean or
 // unclaimed key answers the same, every other key still goes through the resolver, and the closing fence classifies the set again. Nothing is kept between requests.
 const answer=await scope.read(keys,canonicalMoodFacet,null,{setWise:true});
 const stored={};
 for(const key of [...keys].sort()){
  const entry=answer.byKey[key]?.entry??null,own=personal[key];
  if(entry||own)stored[key]={...(entry||{}),...(own||{})};
 }
 const alias=await watchlistPredictionAliases(pinned,stored,{programme:{films:pageFilms},watchlist:{films:watchlistOverlay.films||[]},memberIds,box:wbox});
 const index=alias.index;
 const freshness=await predictionFreshnessWith(await scope.recovery(),profile);
 const films=await viewGenreFilms(pinned,freshness,{films:pageFilms},index,{lids:memberIds});
 // The genres of a Film may be published under only one of its keys (a `tmdb_<n>` admission of a Watchlist lid), so a key without them takes those of the same canonical Film.
 const genresOf=new Map();
 for(const key of keys){const id=answer.byKey[key]?.filmId,genres=films?.get(key)?.genres;if(id&&genres&&!genresOf.has(id))genresOf.set(id,genres);}
 const holders=viewAliasHolders(index);
 // The recovery adapter is keyed by the public key the scope proved, so the context always names it (the holder key for an AIR-697 alias copy).
 const contextOf=id=>{
  const own=filmContext(films,holders,id),key=own?.id==null?id:String(own.id),genres=own?.genres||genresOf.get(answer.byKey[key]?.filmId);
  return {...(own||{}),id:key,...(genres?{genres}:{})};
 };
 const body=await attachEnrichmentPersonal(env,enrichmentViewBody(index,profile,freshness,contextOf));
 if(alias.box&&typeof watchlistStill==='function')await watchlistStill(pinned,alias.box);
 await scope.still();
 return body;
}
// The Personal facts of the listed keys only; the ratings seed adds nothing outside them.
async function personalViewIndex(env,keys){
 const index=overlayRatingsSeed(await personalFactIndex(env,keys));
 return Object.fromEntries(keys.filter(key=>Object.hasOwn(index,key)).map(key=>[key,index[key]]));
}
const predictionBenchmarkKey=id=>ENRICHMENT_KEY+'benchmarks/'+encodeURIComponent(id)+'.json';
async function predictionBenchmarkStart(env){
 const [profile,index,report,catalog]=await Promise.all([loadJSON(env,profileKey),loadJSON(env,ENRICHMENT_KEY+'view-index.json'),loadJSON(env,'programme.json'),loadJSON(env,'epg/discovered-films.json')]);if(!profile)return json({error:'No profile'},409);
 const films=new Map(allEnrichmentFilms(report||{films:[]},catalog).map(f=>[String(f.id),f])),candidates=Object.entries(index||{}).filter(([,item])=>indexedPredictionCurrent(item,profile)).sort(([a],[b])=>a.localeCompare(b,'en')).slice(0,80),sample=[],references={};
 await withFilmStates(env,async read=>{for(const [id] of candidates){const state=await read.state(id);if(!fingerprintCurrent(state.fingerprint)||!predictionCurrent(state.predictions?.current,profile,state.fingerprint))continue;sample.push({filmId:id,fingerprint:state.fingerprint,...(films.has(id)?{metadata:modelMetadata(films.get(id))}:{})});references[id]=state.predictions.current;if(sample.length===20)break;}});
 if(sample.length<20)return json({error:'Need 20 existing current fingerprints/predictions for the isolated benchmark'},409);
 const benchmark={benchmarkId:crypto.randomUUID(),createdAt:new Date().toISOString(),profileVersion:profile.version,profileHash:profile.profileHash,profile:profile.profile,fingerprintSchemaVersion:FINGERPRINT_SCHEMA_VERSION,predictionPromptVersion:PREDICTION_PROMPT_VERSION,sample,references,trials:[],productionBatchingEnabled:false};await saveJSON(env,predictionBenchmarkKey(benchmark.benchmarkId),benchmark);
 return json({benchmarkId:benchmark.benchmarkId,profile:benchmark.profile,profileVersion:benchmark.profileVersion,profileHash:benchmark.profileHash,items:sample,sizes:[4,8,12,20],rules:['Shadow benchmark only: never send trial outputs to a prediction submit.','For each size, use the identical full taste profile/scoring instructions and first size saved fingerprints. Return a JSON array of {filmId,prediction}; no regeneration of fingerprints.','Record real model input/output tokens and elapsedMs if available. Missing telemetry remains null, never estimated as measured usage.','Existing predictions are held out as comparability references, not real outcome truth. Qualitative matchSignals/mainRisk review is required.']});
}
async function predictionBenchmarkTrial(env,body){
 const benchmark=await loadJSON(env,predictionBenchmarkKey(body.benchmarkId));if(!benchmark)return json({error:'Unknown benchmark'},404);
 if(![4,8,12,20].includes(body.size)||!Array.isArray(body.items)||body.items.length>20||!Number.isFinite(body.elapsedMs)||body.elapsedMs<0)return json({error:'Invalid benchmark trial'},400);
 const expected=benchmark.sample.slice(0,body.size).map(f=>f.filmId),seen=new Set(),parsed=[],failures=[];
 for(const item of body.items){const id=String(item?.filmId||''),error=!expected.includes(id)?'Unexpected film':seen.has(id)?'Duplicate film':validatePrediction(item.prediction);seen.add(id);if(error){failures.push({filmId:id,error});continue;}parsed.push({filmId:id,prediction:item.prediction});}
 for(const id of expected)if(!seen.has(id))failures.push({filmId:id,error:'Missing film'});
 const n=parsed.length,ratingDelta=n?parsed.reduce((sum,item)=>sum+Math.abs(item.prediction.predictedRating-benchmark.references[item.filmId].predictedRating),0)/n:null,probabilityDelta=n?parsed.reduce((sum,item)=>sum+Math.abs(item.prediction.probability4Plus-benchmark.references[item.filmId].probability4Plus),0)/n:null;
 const usage=isObject(body.usage)&&Number.isInteger(body.usage.inputTokens)&&body.usage.inputTokens>=0&&Number.isInteger(body.usage.outputTokens)&&body.usage.outputTokens>=0?{inputTokens:body.usage.inputTokens,outputTokens:body.usage.outputTokens}:null;
 const trial={size:body.size,at:new Date().toISOString(),elapsedMs:body.elapsedMs,usage,usageSource:usage?'caller_reported_model_telemetry':'unavailable',parsed:n,failed:failures.length,failures,meanRatingDelta:ratingDelta,meanProbabilityDelta:probabilityDelta,outputs:parsed,qualitativeReview:isObject(body.qualitativeReview)?{matchSignalsComparable:body.qualitativeReview.matchSignalsComparable===true,mainRiskComparable:body.qualitativeReview.mainRiskComparable===true}:null};benchmark.trials.push(trial);await saveJSON(env,predictionBenchmarkKey(benchmark.benchmarkId),benchmark);
 // Storing a benchmark cannot turn on multi-film production calls. Approval needs real comparable trials and review.
 return json({benchmarkId:benchmark.benchmarkId,trial,productionBatchingEnabled:false});
}
const RATINGS_STATUS_KEY=ENRICHMENT_KEY+'ratings/status.json';
const RATINGS_POINTER_KEY=ENRICHMENT_KEY+'ratings/published.json';
const RATINGS_PENDING_KEY=ENRICHMENT_KEY+'ratings/pending.json';
const ratingsGenerationKey=id=>ENRICHMENT_KEY+'ratings/generations/'+encodeURIComponent(id)+'.json';
// Writes the accepted content as the film's current fingerprint and returns the stored record. `produced` is 'generated',
// 'partial' (with `fields`) or 'restored'; `previous` is the record being replaced.
// `indexNow: false` (AIR-442) leaves the view-index entry to the caller, which must write it or flush `fingerprintIndexPatch(value)`; `submit` does, so one film costs one index read and write.
const fingerprintIndexPatch=value=>({fingerprintHash:value.fingerprintHash,fingerprint:fingerprintFacet(value),impactFeatures:fingerprintImpactFacet(value)});
// The stored generation records of a film with their bodies, newest first; empty for a film whose fingerprints predate the writer. The whole prefix is
// read page by page up to FINGERPRINT_GENERATION_SCAN_LIMIT records; a longer history is a storage error, never "no candidate".
const FINGERPRINT_GENERATION_SCAN_LIMIT=1000;
function predictionAssessmentKey(filmId,predictionSha256){return 'enrichment/films/'+encodeURIComponent(String(filmId))+'/predictions/assessments/'+predictionSha256+'.json';}
// The one-time materialization route of historical prediction versions is retired (ADR 0050); the plan rule stays in
// src/domain/prediction-versions.js for the offline tools.
// AIR-917: the digest of bytes the caller already holds, so a writer that has encoded a body once does not encode it again to hash it. `textSha256` is the digest of the UTF-8 bytes of a string, as before.
async function bytesSha256(bytes){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');}
async function textSha256(text){return bytesSha256(new TextEncoder().encode(text));}
function ratingsStatusView(stored,enabled){
 const empty={schemaVersion:1,state:'idle',lastSuccessAt:null,lastFailureAt:null,nextRetryAt:null,generationId:null,pages:null,watched:null,attempt:null,diary:{state:'unchecked',cause:null,error:null}};
 return {...(stored||empty),enabled:!!enabled};
}
function applyRatingsSeed(index){
 let changed=false;
 for(const [id,rating] of Object.entries(typeof INITIAL_PERSONAL_RATINGS==='undefined'?{}:INITIAL_PERSONAL_RATINGS))if(!Object.hasOwn(index[id]||{},'actualRating')){index[id]={...(index[id]||{}),actualRating:rating};changed=true;}
 return changed;
}
// viewItems / projectItems answer a slot for every requested id. On that live overlay the view body
// lists only keys that carry a rating, watch, watchlist fact, fingerprint or prediction — the same
// set derivedViewIndex used to emit. Empty programme/catalog shells must not appear as films. The
// derivedViewIndex / fixture seam is not pruned: watched:null and empty planted keys stay.
function pruneEmptyViewIndex(index){
 const next={};
 for(const [id,item] of Object.entries(index||{})){
  if(item&&(item.prediction||item.fingerprint||item.actualRating!=null||item.watched===true||item.watched===false||item.watchlist===true||item.watchlist===false))next[id]=item;
 }
 return next;
}
function overlayRatingsSeed(index){
 const next=cloneJSON(index||{});
 applyRatingsSeed(next);
 return next;
}
async function readViewIndex(env){
 return overlayRatingsSeed(await loadJSON(env,ENRICHMENT_KEY+'view-index.json'));
}
async function readableRatings(env){
 const [pointer,pending]=await Promise.all([loadJSON(env,RATINGS_POINTER_KEY),loadJSON(env,RATINGS_PENDING_KEY)]);
 const generationId=pointer?.projected===true?pointer.generationId:null;
 const pendingGenerationId=pending?.generationId&&!pending.done&&pending.generationId!==generationId?pending.generationId:null;
 return {generationId,pendingGenerationId,pointer};
}
// Read-only history of one film (contract: docs/reference/api/film-history.md). Only GET and HEAD-free reads of R2: the
// prediction bundle, the film's Letterboxd fact record through the link index, the legacy rating log, the profile, the
// Diary history and its run state, plus one read per immutable version object on the requested page. Never a write, a
// model call, a Letterboxd request, a refresh or a lease.
// AIR-475: the storage ids a Film's predictions can lie under besides the requested spelling (a canonical /film/tmdb_<n> page asks with tmdb_<n>, the versions may be stored under
// the trusted Letterboxd lid and the other way round). Only while the Film/Person marker is open, only through the D1 identity claims (src/canonical-catalog-reader.js), never a
// title, year or slug. An unreadable or held marker is {state:'unavailable'}; before open the route keeps reading the requested id alone ({state:'not_open'}).
async function filmHistoryBridge(env,filmId){
 const reader=typeof CanonicalCatalogReader==='undefined'?null:CanonicalCatalogReader;
 if(!reader)return {state:'not_open',ids:[],lid:null};
 try{
  const gate=await reader.catalogReaderGate(env);
  if(gate.mode!=='d1')return {state:'not_open',ids:[],lid:null};
  const found=await reader.catalogFilmIdentityBridge(env,filmId,{presentation:true});
  if(found.state!=='ok')return {state:found.state,ids:[],lid:null,gate};
  return {state:'ok',gate,ids:[...new Set([...(found.lid?[found.lid]:[]),...(found.tmdb?['tmdb_'+found.tmdb]:[])])].filter(id=>id!==filmId),lid:found.lid};
 }catch(error){return {state:'unavailable',ids:[],lid:null,reason:error?.code||'identity_unavailable'};}
}
// AIR-475 review: every MUTABLE source of the history is read through its own authority, never from a frozen R2 copy. The Letterboxd facts (`links.json`, `films/<factKey>.json`) and the Diary
// (`history.json`, `state.json`) belong to RatingsD1 and the prediction bundles and the taste profile to PredictionD1: while that domain is d1 and open its D1 documents are the source, a held
// d1 domain is a refusal (`ratings_domain_not_authoritative`), and an unreadable one a typed `ratings_*` / `prediction_*` error (503), never a fall back to the R2 object (a stale mirror).
// Only where a domain is not d1 (or absent, as in local stand-ins) is the R2 object read. The etag of a D1 read is its document etag, so a cursor digest covers it. Immutable version
// bodies and the legacy rating log are not owned by either domain and stay R2.
async function readFilmHistorySource(env,key,readR2){
 if(typeof RatingsD1!=='undefined'&&RatingsD1.ratingsMutableKey(key)){
  const authority=await RatingsD1.readRatingsAuthority(env?.DB,env);
  if(authority.tables&&authority.mode==='d1'&&!authority.ready){const error=new Error('ratings_domain_not_authoritative');error.code='ratings_domain_not_authoritative';throw error;}
  if(authority.ready){
   const owned=await RatingsD1.readOwned(env,key);
   return owned.value==null?{status:'missing',etag:null,value:null}:{status:'recorded',etag:'d1:'+owned.etag,value:owned.value};
  }
 }
 if(typeof PredictionD1!=='undefined'){
  const routed=await PredictionD1.routeRead(env,key);
  if(routed.handled)return routed.value?{status:'recorded',etag:'d1:'+await textSha256(JSON.stringify(routed.value)),value:routed.value}:{status:'missing',etag:null,value:null};
 }
 return readR2(key);
}
// A typed domain error is a 503, never a partial answer built from a copy the domain does not own.
async function filmHistoryRoute(env,url){
 // AIR-651: the Film/Person marker chooses the contract. Before it is open the legacy route stays. Held or unreadable refuses the whole answer
 // (503), with no legacy fallback. Open answers through the multi-alias reader; merging this path is the public switch.
 if(typeof FilmHistoryAggregate!=='undefined'&&typeof FilmHistorySources!=='undefined'&&typeof CanonicalCatalogReader!=='undefined'&&typeof FilmAggregate!=='undefined'&&typeof FilmAggregateResolver!=='undefined'&&typeof FilmPersonAuthority!=='undefined'){
  // The gate's own statements are part of this request: they are charged to the SAME ceiling the reader then continues on (REQUEST_STATEMENT_BUDGET per HTTP request, not per module).
  const requestBudget=FilmAggregateResolver.createStatementBudget(FilmAggregateResolver.REQUEST_STATEMENT_BUDGET);
  let gate;
  try{const gateDatabase=FilmPersonAuthority.database(env);gate=await CanonicalCatalogReader.catalogReaderGate(gateDatabase&&typeof gateDatabase.prepare==='function'?{...env,DB:FilmAggregate.countedDatabase(gateDatabase,requestBudget)}:env);}
  catch(error){
   const code=String(error?.code||'');
   if(code==='film_person_held'||code==='film_person_unavailable')return json({error:'identity_unavailable',reason:code},503);
   throw error;
  }
  if(gate.mode==='d1')return filmHistoryAggregateRoute(env,url,FilmAggregateResolver.REQUEST_STATEMENT_BUDGET-requestBudget.used);
 }
 try{return await filmHistoryRouteRead(env,url);}
 catch(error){
  const code=String(error?.code||'');
  if(code.startsWith('prediction_'))return json({error:'prediction_unavailable',reason:code},503);
  if(code.startsWith('ratings_'))return json({error:'ratings_unavailable',reason:code},503);
  if(code==='stage_a_unavailable')return json({error:'ratings_unavailable',reason:code},503);
  throw error;
 }
}
// While the marker is open `filmId` is any typed id of ADR 0216 decision 2, the canonical `film:...` id of the aggregate's history pointer included. The ONE resolver owns that grammar: a missing or malformed id is
// its 400 `invalid_id`, answered before any Film read, so the route keeps no second pattern that could refuse an id the pointer names.
async function filmHistoryAggregateRoute(env,url,budgetLimit=FilmAggregateResolver.REQUEST_STATEMENT_BUDGET){
 const filmId=url.searchParams.get('filmId');
 const out=await FilmHistoryAggregate.readFilmHistory(env,filmId,{limit:url.searchParams.get('limit'),cursor:url.searchParams.get('cursor'),budgetLimit,sources:FilmHistorySources.createFilmHistorySources(env,{predictionRead:predictionReadOf(env)})});
 return json(out.body,out.http);
}
async function filmHistoryRouteRead(env,url){
 const filmId=url.searchParams.get('filmId');
 if(typeof filmId!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(filmId))return json({error:'filmId must be 1–80 letters, digits, "_" or "-"'},400);
 const page=filmHistoryPageRequest(url.searchParams);if(page.error)return json({error:page.error},400);
 const readR2=async key=>{const object=await env.BUCKET.get(key);if(!object)return {status:'missing',etag:null,value:null};try{return {status:'recorded',etag:object.etag,value:await object.json()};}catch{return {status:'unreadable',etag:object.etag,value:null};}};
 const read=key=>readFilmHistorySource(env,key,readR2);
 const bundle=await read(filmKey(filmId)+'predictions.json');
 const tmdb=/^tmdb_([1-9]\d{0,11})$/.exec(filmId),alias=tmdb?'tmdb:'+tmdb[1]:'letterboxd:'+filmId;
 // A canonical tmdb_<n> permalink cannot be answered from the requested id alone while the identity cannot be verified: 503, never an empty history that reads as "nothing recorded".
 const bridge=await filmHistoryBridge(env,filmId);
 if(tmdb&&bridge.state==='unavailable')return json({error:'identity_unavailable',reason:bridge.reason},503);
 const extra=[];
 for(const id of bridge.ids)extra.push({id,bundle:await read(filmKey(id)+'predictions.json')});
 // AIR-996: this page is built from the Letterboxd documents, which are frozen at the Stage A flip and then deleted. After the flip it is refused, never answered without them.
 if(await LetterboxdFacts.stageAIsOpen(env))return json({error:'identity_unavailable',reason:'film_person_not_open'},503);
 const links=await read(LetterboxdFacts.FACTS_KEYS.links);
 let factKey=links.value?.[alias]||null,fact={status:'missing',etag:null,value:null};
 // Diary lid candidates: the requested id when it is a lid, and the lid of every fact record read (both sides of a convergence).
 const lidCandidates=tmdb?[]:[{lid:filmId,via:'requested_id'}];
 if(factKey){
  fact=await read(LetterboxdFacts.recordKey(factKey));
  if(fact.value?.redirectTo){factKey=fact.value.redirectTo;fact=await read(LetterboxdFacts.recordKey(factKey));}
  else if(fact.value?.migrating?.to){const target=await read(LetterboxdFacts.recordKey(fact.value.migrating.to));lidCandidates.push({lid:fact.value.links?.letterboxd,via:'fact_record'});fact={status:fact.status,etag:fact.etag+'+'+target.etag,value:LetterboxdFacts.overlay(fact.value,target.value)};}
 }
 const factLinks=fact.value?.links||{},filmIds=[...new Set([filmId,...bridge.ids,...(factLinks.letterboxd?[String(factLinks.letterboxd)]:[]),...(factLinks.tmdb?['tmdb_'+factLinks.tmdb]:[])])];
 if(factLinks.letterboxd)lidCandidates.push({lid:String(factLinks.letterboxd),via:'fact_record'});
 if(bridge.lid)lidCandidates.push({lid:bridge.lid,via:'d1_identity'});
 const [legacy,profile,diaryHistory,diaryState]=await Promise.all([read(ratingObservationsKey),read(profileKey),read(LetterboxdDiary.KEYS.history),read(LetterboxdDiary.KEYS.state)]);
 // The Diary history joins the digest only once it exists, so cursors of a film without one keep their earlier form.
 const digest=(await textSha256([bundle.etag,...extra.map(item=>item.bundle.etag),fact.etag,legacy.etag,...(diaryHistory.status==='missing'?[]:[diaryHistory.etag])].map(value=>value||'-').join('|'))).slice(0,16);
 if(page.digest&&page.digest!==digest)return json({error:'history_changed',detail:'The stored history changed since this cursor was issued; start again without a cursor.'},409);
 const link=diaryLink(lidCandidates);
 const diaryFilm=typeof LetterboxdDiaryFeed==='undefined'?null:(await LetterboxdDiaryFeed.filmOfId?.(env,filmId))??null;
 const built=buildFilmHistory({filmId,filmIds,bundle:bundle.value,factRecord:fact.value,legacyLog:legacy.value,profile:profile.value,diary:{history:diaryHistory.value,link,filmId:diaryFilm}});
 if(diaryHistory.status!=='recorded')built.notes.push('diary_history_'+diaryHistory.status);
 const coverage=diaryState.value?.coverage||null,diaryComplete=diaryState.value?.lastOutcome==='complete'&&coverage?.reachedEnd===true&&!diaryState.value?.resumePage;
 if(diaryHistory.status==='recorded'&&!diaryComplete)built.notes.push('diary_coverage_partial');
 const diaryEntries=Object.values(diaryHistory.value?.entries||{});
 const diaryOwn=diaryEntries.filter(entry=>link.status==='linked'&&entry?.identity?.type==='letterboxd_lid'&&entry.identity.value===link.lid||!!diaryFilm&&entry?.filmId===diaryFilm);
 built.current.diary=(link.status==='linked'||diaryOwn.length)&&diaryHistory.status==='recorded'?{lid:link.lid,...(LetterboxdDiary.summarize({entries:diaryOwn.map(entry=>({...entry,identity:{value:'film'}}))}).film||{viewingCount:0,viewingCountExact:true,lastWatchedAt:null,rewatches:0,rewatchesExact:true})}:null;
 // The versions of the bridged storage ids join as prediction events of their own, identity-prefixed by the storage id so two bundles never collide; every version is checked against
 // the id it lies under. No version is regenerated, merged by content or matched by title.
 const records=new Map([...(Array.isArray(bundle.value?.history)?bundle.value.history:[]).map((record,i)=>['prediction|history|'+i,{record,holder:filmId}]),...(bundle.value?.current?[['prediction|current|0',{record:bundle.value.current,holder:filmId}]]:[])]);
 const currents=[{holder:filmId,prediction:built.current.prediction}];
 for(const {id,bundle:other} of extra){
  const part=buildFilmHistory({filmId:id,bundle:other.value,profile:profile.value});
  for(const event of part.events){const identity=id+'|'+event.identity;built.events.push({...event,identity,storageId:id});}
  for(const [identity,record] of [...(Array.isArray(other.value?.history)?other.value.history:[]).map((record,i)=>['prediction|history|'+i,record]),...(other.value?.current?[['prediction|current|0',other.value.current]]:[])])records.set(id+'|'+identity,{record,holder:id});
  for(const note of part.notes)if(!built.notes.includes(note))built.notes.push(note);
  if(part.current.prediction)currents.push({holder:id,prediction:part.current.prediction});
 }
 if(extra.length){
  built.events.sort(compareHistoryEvents);
  const live=currents.filter(item=>item.prediction),latest=live.reduce((best,item)=>!best||String(item.prediction.generatedAt||'')>String(best.prediction.generatedAt||'')?item:best,null);
  if(live.length>1)built.notes.push('prediction_current_in_several_storage_ids');
  built.current.prediction=latest?(latest.holder===filmId?latest.prediction:{...latest.prediction,storageId:latest.holder}):null;
 }
 if(bridge.state==='conflict'||bridge.state==='retired'||bridge.state==='unavailable')built.notes.push('identity_bridge_'+bridge.state);
 const slice=built.events.slice(page.offset,page.offset+page.limit);
 for(const event of slice){
  if(event.type!=='prediction')continue;
  const held=records.get(event.identity),record=held?.record;
  if(!record?.r2Key&&!record?.contentSha256)continue;
  if(!predictionVersionLinked(record,held.holder)){event.version={status:'invalid',r2Key:historyValue(record,'r2Key'),contentSha256:historyValue(record,'contentSha256')};continue;}
  const object=await env.BUCKET.get(record.r2Key);
  const status=!object?'missing':await textSha256(await object.text())===record.contentSha256?'linked':'mismatch';
  event.version={status,r2Key:record.r2Key,contentSha256:record.contentSha256};
 }
 const partial=[bundle,...extra.map(item=>item.bundle),fact,legacy,diaryHistory].some(source=>source.status==='unreadable')||bridge.state==='unavailable'||slice.some(event=>event.type==='prediction'&&['missing','mismatch','invalid'].includes(event.version.status));
 const next=page.offset+page.limit<built.events.length?String(page.offset+page.limit)+'.'+digest:null;
 // AIR-475 review: the identity the bridge verified must still hold when the answer leaves. Every read above (bundles, facts, Diary, legacy log, immutable objects) ran after the bridge,
 // so the marker is read again: a canonical permalink or any answer that joined bridged ids is refused (503) if the state or generation moved; a lid answer that joined nothing keeps its partial policy.
 let identityMoved=false;
 if(bridge.gate){
  let moved=null;
  try{await CanonicalCatalogReader.catalogReaderStill(env,bridge.gate);}catch(error){moved=error;}
  if(moved){
   if(tmdb||bridge.ids.length)return json({error:'identity_unavailable',reason:moved.code||'film_person_generation_moved'},503);
   built.notes.push('identity_bridge_unavailable');
   identityMoved=true;
  }
 }
 return json({schemaVersion:FILM_HISTORY_SCHEMA_VERSION,filmId,readAt:new Date().toISOString(),
  snapshot:{profile:profile.value?{version:profile.value.version??null,profileHash:profile.value.profileHash??null}:null,...(bridge.state==='not_open'?{}:{identity:identityMoved?{state:'unavailable',storageIds:[]}:{state:bridge.state,storageIds:bridge.ids}}),sources:{predictions:{status:bundle.status,...(extra.length?{bridged:extra.map(item=>({id:item.id,status:item.bundle.status}))}:{})},facts:{status:factKey?fact.status:'missing',factKey},legacyRatingLog:{status:legacy.status},
   diary:{status:diaryHistory.status,link,unresolvedEntries:diaryEntries.filter(entry=>!entry?.identity).length,
    state:diaryState.value?{lastOutcome:diaryState.value.lastOutcome??null,lastSuccessAt:diaryState.value.lastSuccessAt??null,coverage,resumePage:diaryState.value.resumePage??null}:null}}},
  current:built.current,partial:partial||identityMoved,notes:built.notes,events:slice,page:{limit:page.limit,offset:page.offset,total:built.events.length,nextCursor:next}});
}
async function enrichmentRoute(request,env,url,execution){const path=url.pathname,requestId=predictionRequestId(request);let body=null;
 // Retired before any body parsing, read or write: no Letterboxd request, no lease, no stored object touched (ADR 0040).
 if(path==='/api/enrichment/ratings/refresh')return json({error:'gone',detail:'The ratings-only refresh is retired. Ratings arrive with the EPG sync and the per-film lookup; stored ratings stay readable at GET /api/enrichment/ratings/status.'},410);
 if(path==='/api/enrichment/quality')return json({error:'gone',detail:'The prediction quality report is retired (AIR-996): it read the frozen Letterboxd fact records.'},410);
 // Retired before any body parsing, read or write: the historical materialization is complete, no flag reopens it (ADR 0050).
 if(path==='/api/enrichment/predictions/materialize')return json({error:'gone',detail:'The one-time prediction version materialization is retired. New predictions are written as immutable versions on submit; historical records were materialized and reconciled.'},410);
if(['POST','PUT'].includes(request.method)){try{body=await request.json();}catch{return json({error:'Invalid JSON'},400);}if(!isObject(body))return json({error:'Invalid request'},400);}
 if(path==='/api/enrichment/ratings/status'&&request.method==='GET'){const stored=await loadJSON(env,RATINGS_STATUS_KEY),readable=await readableRatings(env);return json({...ratingsStatusView(stored,false),generationId:readable.generationId??stored?.generationId??null,pendingGenerationId:readable.pendingGenerationId});}
 if(path==='/api/enrichment/discovery/reconcile'&&request.method==='POST'){
  // AIR-220 / ADR 0034: these routes rewrite the whole ledger and are not archive-aware yet.
  if(discoveryLedgerMode(env)!=='full'||await discoveryArchivePresent(env))return json({error:'Discovery ledger is bounded; this route is not archive-aware'},409);
  const pinned=await pinEpg(env);
  let [source,decisions]=await Promise.all([loadJSON(pinned,'epg/discovery-latest.json'),loadJSON(env,'epg/discovery-resolution.json')]);if(!source?.items)return json({error:'No discovery catalog'},409);
  if(source.canonicalizedAt&&source.canonicalizedAt!==decisions?.__canonicalizedAt){[source,decisions]=await Promise.all([loadJSON(env,'epg/discovery-before-canonical.json'),loadJSON(env,'epg/discovery-resolution-before-canonical.json')]);if(!source?.items)return json({error:'Canonicalization backup missing'},409);}
  let result;try{result=canonicalizeDiscoveryLedger(source,decisions||{});}catch(e){return json({error:String(e.message).slice(0,160)},409);}
  const changed=result.duplicatesRemoved>0||result.items.some((item,i)=>item.key!==source.items[i]?.key);
  if(changed){await saveJSON(env,'epg/discovery-before-canonical.json',source);await saveJSON(env,'epg/discovery-resolution-before-canonical.json',decisions||{});
   const at=new Date().toISOString();await updatePublishedFiles(env,{'discovery-latest.json':{...source,items:result.items,canonicalizedAt:at}});await saveJSON(env,'epg/discovery-resolution.json',{...result.decisions,__canonicalizedAt:at});}
  return json({changed,before:source.items.length,after:result.items.length,duplicatesRemoved:result.duplicatesRemoved,carriedVerified:result.carriedVerified,retried:result.retried});
 }
 if(path==='/api/enrichment/discovery/resolve'&&request.method==='POST')return await resolveDiscoveryRequest(env,execution,body);
 if(path==='/api/enrichment/discovery/scan'&&request.method==='POST'){
  // AIR-220 / ADR 0034: these routes rewrite the whole ledger and are not archive-aware yet.
  if(discoveryLedgerMode(env)!=='full'||await discoveryArchivePresent(env))return json({error:'Discovery ledger is bounded; this route is not archive-aware'},409);
  const pinned=await pinEpg(env);
  const report=await loadJSON(pinned,'programme.json');if(!report?.films)return json({error:'No programme'},409);
  const now=Date.now(),response=await fetch(await epgAddress(env),{signal:AbortSignal.timeout(110000)});if(!response.ok)return json({error:'EPG HTTP '+response.status},502);
  const cache=await loadJSON(pinned,'epg/discovered-films.json')||{},known=new Set(report.films.map(f=>String(f.tmdbId)));const result=await scanEPG(response.body,[...report.films,...Object.values(cache).filter(f=>!known.has(String(f.tmdbId))).map(f=>({...f,catalogOnly:true}))],now);if(result.stats.epgEnd<now+8*3600000)return json({error:'EPG horizon too short'},502);
  const old=await loadJSON(pinned,'epg/discovery-latest.json'),items=mergeDiscoveryCandidates(old?.items,result.discovery,{replaceShows:true,programmeRunId:report.runId});const replaced=replaceCatalogAvailability(cache,result.discovery,report.runId,{writeAvailability:pinned?.epgPin?.authority!=='d1'});
  await updatePublishedFiles(env,{'discovery-latest.json':{programmeRunId:report.runId,updatedAt:new Date(now).toISOString(),rawCandidates:result.stats.rawCandidates,filteredNonMovies:result.stats.filteredNonMovies,items},'discovered-films.json':replaced.catalog});
  const presented=await presentQueuedDiscovery(env,await queueDiscovery(env,'scan_committed',report.runId));return json({programmeRunId:report.runId,candidates:items.length,newCandidates:items.length-(old?.items?.length||0),scanned:result.stats.scanned,...presented});
 }
 if(['/api/enrichment/discovery/status','/api/enrichment/pipeline/status'].includes(path)&&request.method==='GET'){
  // AIR-430: `view=operational` is the light status (small records only, no ledger scan); no `view` or `view=detailed` is the unchanged full status.
  const view=url.searchParams.get('view');
  if(view!==null&&!['operational','detailed'].includes(view))return json({error:'Invalid view',allowed:['operational','detailed']},400);
  return json(view==='operational'?await discoveryOperationalStatus(env):await discoveryPipelineStatus(env));
 }
 // Read-only audit export. No lazy rating initialization, source fetch, or enrichment generation.
 if(path==='/api/enrichment/diagnostics/export'&&request.method==='GET'){
  const group=url.searchParams.get('group')||'global';
  if(group==='global'){
  try{
   const keys=['enrichment/diagnostics/baseline.json','enrichment/diagnostics/rating-observations.json','enrichment/profile/current.json','epg/discovered-films.json','programme.json','watchlist.json','metadata.json','titles.json'];
   const filmPersonGate=typeof CanonicalCatalogReader==='undefined'?null:await CanonicalCatalogReader.catalogReaderGate(env);
   // AIR-819: these two record names stay in the export contract; their values are canonical D1 only and `null` where the domain is not installed (the local stand-in).
   const canonical=new Set(['metadata.json','titles.json']);
   const records=await Promise.all(keys.map(async key=>{
    if(canonical.has(key))return {key,uploadedAt:null,etag:filmPersonGate?.mode==='d1'?'d1:'+filmPersonGate.generation:null,value:null};
    // AIR-1192: a switched profile store has no current R2 object; the record keeps its export name.
    if(key===profileKey&&typeof PredictionD1!=='undefined'&&(await PredictionD1.openProfile(env)).store)return {key,uploadedAt:null,etag:null,value:await readLiveProfile(env)};
    const object=await env.BUCKET.get(key);
    return {key,uploadedAt:object?.uploaded?.toISOString?.()||null,etag:object?.etag||null,value:object?await object.json():null};
   }));
   if(filmPersonGate?.mode==='d1'){
    const wanted=canonicalIdentityIds(records.filter(item=>item.value&&!canonical.has(item.key)).map(item=>item.value));
    const meta=await CanonicalCatalogReader.catalogMetadataFromD1(env,wanted,filmPersonGate);
    const titles=await CanonicalCatalogReader.catalogTitlesFromD1(env,wanted.map(id=>({id,tmdbId:meta[id]?.tmdbId})),filmPersonGate);
    for(const item of records){
     if(item.key==='metadata.json')item.value=meta;
     if(item.key==='titles.json')item.value=titles;
    }
   }
   if(filmPersonGate)await CanonicalCatalogReader.catalogReaderStill(env,filmPersonGate);
   return json({exportedAt:new Date().toISOString(),group,records});
  }catch(error){const refused=canonicalCatalogReadRefusal(error);if(refused)return refused;throw error;}
 }
  const prefixes={films:'enrichment/films/',sources:'enrichment/sources/',profiles:'enrichment/profile/versions/',runs:'enrichment/runs/'},prefix=prefixes[group],cursor=url.searchParams.get('cursor')||undefined;
  if(!prefix||cursor&&cursor.length>4000)return json({error:'Invalid export group or cursor'},400);
  const page=await env.BUCKET.list({prefix,limit:24,...(cursor?{cursor}:{})}),records=await Promise.all(page.objects.map(async item=>{const object=await env.BUCKET.get(item.key);return {key:item.key,uploadedAt:object?.uploaded?.toISOString?.()||item.uploaded?.toISOString?.()||null,etag:object?.etag||item.etag||null,value:object?await object.json():null};}));return json({exportedAt:new Date().toISOString(),group,records,nextCursor:page.truncated?page.cursor:null});
 }
 if(path==='/api/enrichment/diagnostics/freeze'&&request.method==='POST'){const result=await freezeDiagnosticSnapshot(env);return result.error?json({error:result.error},409):json({created:result.created,frozenAt:result.snapshot.frozenAt,programmeRunId:result.snapshot.programmeRunId,filmCount:result.snapshot.films.length,predictionCount:result.snapshot.films.filter(f=>!!f.prediction).length});}
 if(path==='/api/enrichment/history'&&request.method==='GET')return filmHistoryRoute(env,url);

 if(path==='/api/enrichment/diagnostics/snapshot'&&request.method==='GET'){const snapshot=await loadJSON(env,diagnosticSnapshotKey);return snapshot?json(snapshot):json({error:'No frozen diagnostic snapshot'},404);}
 if(path==='/api/enrichment/diagnostics/accuracy'&&request.method==='GET'){const snapshot=await loadJSON(env,diagnosticSnapshotKey);return snapshot?json(prospectiveAccuracy(snapshot,await loadJSON(env,ratingObservationsKey)||[])):json({error:'No frozen diagnostic snapshot'},404);}
 if(path==='/api/enrichment/profile'&&request.method==='GET'){const p=await loadJSON(env,profileKey);return p?json(p):json({error:'Taste profile is not configured'},404);}
 if(path==='/api/enrichment/profile'&&request.method==='PUT')return publishProfile(env,body);
 if(path==='/api/enrichment/benchmark/start'&&request.method==='POST')return predictionWriter(env,()=>predictionBenchmarkStart(env));
 if(path==='/api/enrichment/benchmark/trial'&&request.method==='POST')return predictionWriter(env,()=>predictionBenchmarkTrial(env,body));
 if(path==='/api/enrichment/runner'&&request.method==='GET')return json(predictionRunnerContract());
 if(path==='/api/enrichment/heartbeat'&&request.method==='POST')return timedBatchStep(env,'batch_heartbeat',body,requestId,timed=>filmRoutedStep(timed,()=>filmHeartbeat(timed,body)));
 // batchSubmit takes the gate, then the step recorder and the writer lease, for a real call; a dry run takes none of them and writes nothing at all.
 if(path==='/api/enrichment/batch/submit'&&request.method==='POST')return timedBatchStep(env,'batch_submit',body,requestId,async timed=>(body?.dryRun===true?null:await auxRouteGate(timed))||filmRoutedStep(timed,()=>filmBatchWrite(timed,body,requestId,'submit')));
 if(path==='/api/enrichment/batch/hold'&&request.method==='POST')return timedBatchStep(env,'batch_hold',body,requestId,async timed=>(await auxRouteGate(timed))||filmRoutedStep(timed,()=>filmBatchWrite(timed,body,requestId,'hold')));
 // AIR-1157 (ADR 0303): a paused or unreadable pause refuses a new run before anything is read or taken. A run already started keeps its heartbeat, submit and complete; dryRun writes nothing and stays allowed.
 if(path==='/api/enrichment/batch/start'&&request.method==='POST'&&body?.dryRun!==true&&typeof BackgroundPause!=='undefined'&&await BackgroundPause.backgroundHeld(env,'predictions'))return json({status:'blocked',reason:'background_paused',error:'background_paused',code:'background_paused',recoverable:false,...scheduledRunFields()},409);
 if(path==='/api/enrichment/batch/start'&&request.method==='POST')return timedBatchStep(env,'batch_start',body,requestId,async timed=>(body?.dryRun===true?null:await auxRouteGate(timed))||filmRoutedStep(timed,()=>filmBatchStart(timed,body,requestId)));
 if(path==='/api/enrichment/runs'&&request.method==='GET'){const text=url.searchParams.get('limit')||'10';if(!/^\d+$/.test(text)||Number(text)<1||Number(text)>100)return json({error:'Invalid limit (1–100)'},400);return json(await diagnosticHistory(env,Number(text)));}
 if(path==='/api/enrichment/queue/status'&&request.method==='GET')return json(await queueStatus(env)||{status:'not_initialized',pendingCount:null,...scheduledRunFields()});
 if(path==='/api/enrichment/footer/status'&&request.method==='GET'){
  const part=url.searchParams.get('part');
  if(part!==null&&!Object.hasOwn(FOOTER_PARTS,part))return json({error:'Invalid part'},400);
  try{return json(await footerStatus(env,part,url.searchParams.get('backlog')==='capped'));}
  catch(error){const refused=canonicalCatalogReadRefusal(error);if(refused)return refused;throw error;}
 }
 if(path==='/api/enrichment/complete'&&request.method==='POST')return timedBatchStep(env,'batch_complete',body,requestId,async timed=>(await auxRouteGate(timed))||filmRoutedStep(timed,()=>filmComplete(timed,body,requestId)));
 if(path==='/api/enrichment/status'&&request.method==='GET')return json(await enrichmentStatus(env));
 if(path==='/api/enrichment/moods/diagnostics'&&request.method==='GET')return json(await moodDiagnosticsRead(env));
 if(path==='/api/enrichment/schema'&&request.method==='GET')return json(enrichmentSchemaDocument());
 if(path==='/api/enrichment/view'&&request.method==='GET'){
  try{return json(await enrichmentView(env,request));}
  catch(error){
   const published=typeof publishedEpgUserReadRefusal==='function'?publishedEpgUserReadRefusal(error):null;
   if(published)return published;
   const ratings=typeof ratingsViewUserReadRefusal==='function'?ratingsViewUserReadRefusal(error):null;
   if(ratings)return ratings;
   const catalog=canonicalCatalogReadRefusal(error);
   if(catalog)return catalog;
   const moved=typeof watchlistRouteFault==='function'?watchlistRouteFault(error):null;
   if(moved)return moved;
   if(['discovery_fence','discovery_incomplete','discovery_unavailable','discovery_not_authoritative','discovery_bounded'].includes(error?.code)){
    return json({error:'The catalog is not readable right now',code:error.code},503,{'Retry-After':'1'});
   }
   if(/^prediction_(view_|route_|legacy_route_)/.test(String(error?.code||'')))return json({error:'storage_unavailable',reason:error.code},503);
   if(error?.code==='personal_unavailable')return json({error:'storage_unavailable',reason:error.code},503);
   throw error;
  }
 }
 if(path==='/api/enrichment/ratings/backfill'&&request.method==='POST')return ratingsBackfill(env,body);
 return json({error:'Not found'},404);
}
