// The owner-edited settings (ADR 0291 amendment 5): table `owner_setting` of migration 0114, its history kept by triggers.
// A new setting is a new entry of OWNER_SETTINGS, never a migration. No table, no row or a NULL value: the built-in default (a Worker variable or a code constant).
// A read that FAILS throws: a consumer must not silently run on the default while the owner's value is unknown.
export const OWNER_SETTING_URL_LIMIT=2000;
const url=value=>{
 if(typeof value!=='string'||value.length>OWNER_SETTING_URL_LIMIT||!/^https:\/\/\S+$/.test(value))return false;
 try{const parsed=new URL(value);return parsed.hostname.includes('.')&&!parsed.username&&!parsed.password;}catch{return false;}
};
const rating=value=>typeof value==='number'&&value>=1&&value<=5&&Number.isInteger(value*2);
// Ratings stored before the half-star step were in tenths: they are still read, only no longer written.
const storedRating=value=>typeof value==='number'&&value>=1&&value<=5&&Math.abs(value*10-Math.round(value*10))<1e-9;
const days=value=>Number.isInteger(value)&&value>=1&&value<=90;
// At least 14 for now: below it the notification pass would have to read every later show of every Film, too heavy a read for D1 today.
const ordinaryDays=value=>days(value)&&value>=14;
// The home «Находки» block (AIR-1254): the lowest forecast, the lowest chance of 4+ (whole percent) and the number of cards. Not the notification thresholds.
const chancePercent=value=>Number.isInteger(value)&&value>=1&&value<=99;
const findsCards=value=>Number.isInteger(value)&&value>=1&&value<=12;
export const HOME_FINDS_KEYS=Object.freeze({'home_finds.rating':'findsRating','home_finds.chance':'findsChance','home_finds.cards':'findsCards'});
export const HOME_FINDS_DEFAULTS=Object.freeze({findsRating:4,findsChance:70,findsCards:5});
// The limits of the «Списки» overview (AIR-1261): «почти завершены» is a remainder below this percent, «осталось мало» fewer films left than this.
const nearPercent=value=>Number.isInteger(value)&&value>=1&&value<=50;
const fewCount=value=>Number.isInteger(value)&&value>=1&&value<=999;
export const COLLECTION_LIMIT_KEYS=Object.freeze({'collections.near_percent':'collectionsNearPercent','collections.few_count':'collectionsFewCount'});
export const COLLECTION_LIMIT_DEFAULTS=Object.freeze({collectionsNearPercent:5,collectionsFewCount:5});
export const OWNER_SETTINGS=Object.freeze({
 'collections.near_percent':nearPercent,
 'collections.few_count':fewCount,
 'home_finds.rating':rating,
 'home_finds.chance':chancePercent,
 'home_finds.cards':findsCards,
 'epg.xml_url':url,
 'find.rating':rating,
 'find.high_rating':rating,
 'reminder.gap_days':ordinaryDays,
 'reminder.anticipated_gap_days':days
});
// [the one that must not exceed, the other]
const ORDERED=[['find.high_rating','find.rating'],['reminder.anticipated_gap_days','reminder.gap_days']];
export const validOwnerSetting=(key,value)=>Object.hasOwn(OWNER_SETTINGS,key)&&OWNER_SETTINGS[key](value);
// The pair a new numeric value would break, or null. `values` holds the effective value of every other key.
export function ownerSettingConflict(key,value,values){
 for(const [low,high] of ORDERED){
  if(key===low&&value>values[high])return high;
  if(key===high&&value<values[low])return low;
 }
 return null;
}
const tableAbsent=error=>/no such table: (?:main\.)?owner_setting/i.test(String(error?.cause?.message||error?.message||error));
const parsed=(key,text)=>{
 if(text==null)return null;
 try{const value=JSON.parse(text);return validOwnerSetting(key,value)||OWNER_SETTINGS[key]===rating&&storedRating(value)?value:null;}catch{return null;}
};
// -> {available, reason?, rows: {key: {value|null, revision}}}. A stored value that no longer passes its check counts as none.
export async function readOwnerSettings(env){
 if(typeof env?.DB?.prepare!=='function')return {available:false,reason:'no_database',rows:{}};
 try{
  const rows=(await env.DB.prepare('SELECT key,value,revision FROM owner_setting').all()).results||[];
  return {available:true,rows:Object.fromEntries(rows.filter(row=>Object.hasOwn(OWNER_SETTINGS,row.key)).map(row=>[row.key,{value:parsed(row.key,row.value),revision:Number(row.revision)}]))};
 }catch(error){
  if(tableAbsent(error))return {available:false,reason:'schema_missing',rows:{}};
  throw error;
 }
}
// One compare-and-swap on the revision the owner saw (0: no row yet). `value` null returns to the default. -> 'applied' | 'conflict'
export async function writeOwnerSetting(env,{key,value,expectedRevision,by,at=new Date().toISOString()}){
 const text=value===null?null:JSON.stringify(value);
 const statement=expectedRevision===0
  ?env.DB.prepare('INSERT INTO owner_setting (key,value,revision,changed_at,changed_by) SELECT ?,?,1,?,? WHERE NOT EXISTS (SELECT 1 FROM owner_setting WHERE key=?) RETURNING revision').bind(key,text,at,by,key)
  :env.DB.prepare('UPDATE owner_setting SET value=?,revision=revision+1,changed_at=?,changed_by=? WHERE key=? AND revision=? RETURNING revision').bind(text,at,by,key,expectedRevision);
 return await statement.first()?'applied':'conflict';
}
// -> {minRating, minProbability, cards, custom}: what the home «Находки» block is picked with. Read per request; a failed read throws.
export async function readHomeFinds(env){
 const {rows}=await readOwnerSettings(env);
 const of=key=>rows[key]?.value??HOME_FINDS_DEFAULTS[HOME_FINDS_KEYS[key]];
 return {minRating:of('home_finds.rating'),minProbability:of('home_finds.chance')/100,cards:of('home_finds.cards'),custom:Object.entries(HOME_FINDS_KEYS).some(([key,name])=>of(key)!==HOME_FINDS_DEFAULTS[name])};
}
// -> {nearPercent, fewCount, state}. 'saved': at least one value is the owner's; 'default': nothing is saved; 'unavailable': the store could not be read, so the defaults are only a stand-in.
// Unlike the other readers it does not throw: the limits only colour and group what is shown, and the page says when they are a stand-in.
export async function readCollectionLimits(env){
 let stored={available:false,reason:'unreadable',rows:{}};
 try{stored=await readOwnerSettings(env);}catch{}
 const of=key=>stored.rows[key]?.value??null,near=of('collections.near_percent'),few=of('collections.few_count');
 const state=!stored.available&&stored.reason!=='schema_missing'?'unavailable':near===null&&few===null?'default':'saved';
 return {nearPercent:near??COLLECTION_LIMIT_DEFAULTS.collectionsNearPercent,fewCount:few??COLLECTION_LIMIT_DEFAULTS.collectionsFewCount,state};
}
