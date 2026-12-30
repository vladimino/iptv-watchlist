// ADR 0321 decision 4 (AIR-1259): pure read-time computations over the facts of the active members of a collection. No I/O.
// A member is {filmId,title,year,sources:[sourceKey],addedAt,watched:true|false|null,watchlist:true|false|null,programme:'archive'|'soon'|null,release:'released'|'unreleased'|'unknown'|null,rated:true|false|null}; null is "not read".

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
export function hasUnwatchedMatch(members,conditions){
 return members.some(member=>member.watched===false&&Object.entries(conditions).every(([key,value])=>UNWATCHED_CONDITIONS[key](member,value)));
}
// The progress conditions of the overview. They compare exact counts, never the floored percent. An empty collection matches none.
export const PROGRESS_FILTERS={
 completed:(p,value)=>p.complete===value,
 overHalf:(p,value)=>(p.watched*2>p.total)===value,
 remainingPercentBelow:(p,value)=>p.total>0&&(p.total-p.watched)*100<value*p.total,
 remainingCountBelow:(p,value)=>p.total>0&&p.total-p.watched<value,
};
export const MEMBER_FILTERS={
 watched:(member,value)=>member.watched===value,
 watchlist:UNWATCHED_CONDITIONS.watchlist,
 programme:UNWATCHED_CONDITIONS.programme,
 release:UNWATCHED_CONDITIONS.release,
 rated:(member,value)=>member.rated===value,
 sourceKey:(member,value)=>member.sources.includes(value),
 year:(member,value)=>member.year===value,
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
export const MEMBER_SORTS={title:item=>item.title,year:item=>item.year,sources:item=>item.sources.length,added:item=>item.addedAt};
export const sortCollections=(list,sort,direction)=>sorted(list,COLLECTION_SORTS[sort],direction);
export const sortMembers=(list,sort,direction)=>sorted(list.map(member=>({...member,name:member.title,id:member.filmId})),MEMBER_SORTS[sort],direction).map(({name,id,...member})=>member);
