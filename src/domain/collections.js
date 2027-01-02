// ADR 0321 decision 4 (AIR-1259): pure read-time computations over the facts of the active members of a collection. No I/O.
// A member is {filmId,title,year,sources:[sourceKey],addedAt,watched:true|false|null,watchlist:true|false|null,programme:'archive'|'soon'|null,release:'released'|'unreleased'|'unknown'|null,rated:true|false|null,
// rating:number|null,prediction:number|null,genres:[genreKey],countries:[code],started:true|false|null,anticipated:true|false|null}; null is "not read" (rating and prediction: also "none"). A forecast never stands in for my rating.

// Never rounded up: 100 only when every active member is watched. An empty collection is 0% and not complete, whatever can be read.
export function progressOf(members){
 const total=members.length;
 if(!total)return {state:'known',watched:0,total:0,percent:0,complete:false};
 if(members.some(member=>member.watched===null))return {state:'unavailable',watched:null,total,percent:null,complete:null};
 const watched=members.filter(member=>member.watched).length;
 return {state:'known',watched,total,percent:Math.floor(watched*100/total),complete:watched===total};
}
// The watched part and the unwatched part by release state; `unreadRelease` counts members whose release facts were not read at all.
export function segmentsOf(members){
 if(members.some(member=>member.watched===null))return null;
 const out={watched:0,released:0,unreleased:0,unknown:0,unreadRelease:0};
 for(const member of members)out[member.watched?'watched':member.release??'unreadRelease']+=1;
 return out;
}
// The conditions about one unwatched Film: all of them must hold for the SAME Film.
const UNWATCHED_CONDITIONS={programme:(member,value)=>value==='any'?member.programme!==null:member.programme===value,watchlist:(member,value)=>member.watchlist===value,release:(member,value)=>member.release===value};
const unwatchedMatches=(members,conditions)=>members.filter(member=>member.watched===false&&Object.entries(conditions).every(([key,value])=>UNWATCHED_CONDITIONS[key](member,value)));
export function hasUnwatchedMatch(members,conditions){
 return unwatchedMatches(members,conditions).length>0;
}
export const countUnwatchedMatches=(members,conditions)=>unwatchedMatches(members,conditions).length;
// The unwatched Films of one list that are in the archive, shown soon and in the Watchlist; one Film may be in several. null is "not known", never 0:
// a watched mark that is not read makes all three unknown, an unread programme the first two, an unread Watchlist mark the third.
export function unwatchedCounts(members,{programmeRead=true}={}){
 if(members.some(member=>member.watched===null))return {archive:null,soon:null,watchlist:null};
 const count=conditions=>countUnwatchedMatches(members,conditions);
 return {archive:programmeRead?count({programme:'archive'}):null,soon:programmeRead?count({programme:'soon'}):null,
  watchlist:members.some(member=>!member.watched&&member.watchlist===null)?null:count({watchlist:true})};
}
// The progress conditions of the overview. They compare exact counts, never the floored percent. An empty collection matches none.
export const PROGRESS_FILTERS={
 completed:(p,value)=>p.complete===value,
 overHalf:(p,value)=>(p.watched*2>p.total)===value,
 remainingPercentBelow:(p,value)=>p.total>0&&(p.total-p.watched)*100<value*p.total,
 remainingCountBelow:(p,value)=>p.total>0&&p.total-p.watched<value,
};
// «Моя оценка», the ranges of «Фильмы»: 4 and above, 3 to 3.5, up to 2.5, and «без оценки» (a watched Film known to have none).
// «max3» is 3.0 and below, «none» a Film proven to have no rating (unread is not «none»). '3' (3 to 3.5) and 'low' (up to 2.5) are no longer offered and stay for old addresses and scenarios.
const atMost3=value=>value!==null&&value<=3;
export const RATING_FILTERS={max3:m=>atMost3(m.rating),'3.5':m=>m.rating>=3.5,'4':m=>m.rating>=4,'4.5':m=>m.rating>=4.5,none:m=>m.rated===false,'3':m=>m.rating>=3&&m.rating<=3.5,low:m=>m.rating!==null&&m.rating<=2.5};
export const PREDICTION_PRESETS=['max3','3.5','4','4.5','none'];
export const MEMBER_FILTERS={
 watched:(member,value)=>member.watched===value,
 watchlist:UNWATCHED_CONDITIONS.watchlist,
 programme:UNWATCHED_CONDITIONS.programme,
 release:UNWATCHED_CONDITIONS.release,
 rated:(member,value)=>member.rated===value,
 sourceKey:(member,value)=>member.sources.includes(value),
 manual:(member,value)=>member.manual===value,
 year:(member,value)=>member.year===value,
 yearFrom:(member,value)=>member.year!==null&&member.year>=value,
 yearTo:(member,value)=>member.year!==null&&member.year<=value,
 lastChance:(member,value)=>member.lastChance===value,
 rare:(member,value)=>member.rare===value,
 started:(member,value)=>member.started===value,
 anticipated:(member,value)=>member.anticipated===value,
 rating:(member,value)=>RATING_FILTERS[value](member),
 // `noForecast` is proven absence; an unread or unproven forecast is neither a number nor «none».
 prediction:(member,value)=>value==='none'?member.noForecast===true:member.prediction!==null&&(value==='max3'?atMost3(member.prediction):member.prediction>=Number(value)),
 // Several genres are AND and several countries OR, as on the main page.
 genre:(member,value)=>[].concat(value).every(key=>member.genres.includes(key)),
 country:(member,value)=>[].concat(value).some(code=>member.countries.includes(code)),
};
const collator=new Intl.Collator('ru');
const byName=(a,b)=>collator.compare(a.name??'',b.name??'')||(a.id<b.id?-1:a.id>b.id?1:0);
// An absent value sorts last in either direction; ties end in name and id order.
function sorted(list,valueOf,direction){
 const sign=direction==='desc'?-1:1;
 return [...list].sort((a,b)=>{
  const x=valueOf(a),y=valueOf(b);
  if(x===null||y===null)return (x===null)-(y===null)||byName(a,b);
  return sign*(typeof x==='string'?collator.compare(x,y):x-y)||byName(a,b);
 });
}
export const COLLECTION_SORTS={name:item=>item.name??null,progress:item=>item.progress.total?item.progress.watched/item.progress.total:0,remaining:item=>item.progress.total-item.progress.watched};
export const MEMBER_SORTS={title:item=>item.title,year:item=>item.year,sources:item=>item.sources.length,added:item=>item.addedAt,rating:item=>item.rating};
export const sortCollections=(list,sort,direction)=>sorted(list,COLLECTION_SORTS[sort],direction);
export const sortMembers=(list,sort,direction)=>sorted(list.map(member=>({...member,name:member.title,id:member.filmId})),MEMBER_SORTS[sort],direction).map(({name,id,...member})=>member);

// ADR 0321 decision 8: the change since the baseline, as a viewing step (baseline members, current marks) and then a composition step (to the current members).
// `baseline.members` is Map(filmId -> watched), `watched` the Set of Films watched now, `imported` the Films an import of this collection added.
export function milestonePlan({baseline,current,watched,imported,importOpen,hasProcessedImport}){
 const events=[];
 let {halfEmitted,threeQuartersEmitted,completionOutstanding,importProcessed}=baseline;
 const tally=films=>({total:films.length,watched:films.filter(film=>watched.has(film)).length});
 const complete=state=>state.total>0&&state.watched===state.total;
 const transition=(from,to,cause,silent)=>{
  if(!complete(from)&&complete(to)&&!silent){events.push({kind:'completed',cause,...to});completionOutstanding=true;}
  if(complete(from)&&!complete(to)&&completionOutstanding){events.push({kind:'reopened',cause,...to});completionOutstanding=false;}
 };
 const held=[...baseline.members.keys()];
 const old={total:held.length,watched:held.filter(film=>baseline.members.get(film)).length},viewed=tally(held);
 if(!halfEmitted&&old.watched*2<old.total&&viewed.watched*2>=viewed.total&&viewed.total){events.push({kind:'progress_half',cause:'viewing',...viewed});halfEmitted=true;}
 if(!threeQuartersEmitted&&old.watched*4<old.total*3&&viewed.watched*4>=viewed.total*3&&viewed.total){events.push({kind:'progress_three_quarters',cause:'viewing',...viewed});threeQuartersEmitted=true;}
 transition(old,viewed,'viewing',false);
 // While an import is open only the viewing step runs.
 const films=importOpen?held:current;
 if(!importOpen){
  const silent=!held.length||(!importProcessed&&films.some(film=>!baseline.members.has(film)&&imported.has(film)));
  transition(viewed,tally(films),'composition',silent);
  importProcessed=importProcessed||hasProcessedImport;
 }
 const members=new Map(films.map(film=>[film,watched.has(film)]));
 const changed=events.length>0||importProcessed!==baseline.importProcessed||members.size!==baseline.members.size||films.some(film=>baseline.members.get(film)!==members.get(film));
 return {events,members,halfEmitted,threeQuartersEmitted,completionOutstanding,importProcessed,changed};
}
