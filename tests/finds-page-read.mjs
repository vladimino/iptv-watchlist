// The Finds page as the Worker reads it (AIR-1155): the page statement runs in the batch of the by-`film.id` read of its showings.
import * as PublishedEpg from '../src/published-epg.js';
import {readShowsByTmdb} from '../src/availability-reader.js';

export async function findsPageRead(env,input){
 // As the Worker does: the page is picked, then read again in the batch of the showings of its Films.
 let showings;
 const first=await PublishedEpg.readFindsPage(env,input),only=PublishedEpg.findsShowingsRows(first.tmdbIds);
 const page=await PublishedEpg.readFindsPage(env,input,{execute:async(sql,params)=>{
  showings=await readShowsByTmdb(env,{nowMs:input.now,programmeRunId:input.programmeRunId,only,also:{sql,params}});
  if(showings.status!=='ok')throw showings.cause||new Error(showings.reason);
  return showings.also;
 }});
 return {...page,showsByTmdb:showings.showsByTmdb,carry:showings.carry};
}
