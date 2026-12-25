// ADR 0294 (AIR-1097): the owner's favourite channels on «Программа». One table, `channel_favourite` (migration 0102): presence is membership, keyed by the XMLTV channel id, with no foreign key and no copied Channel fact.
// Only the owner's POST writes. While the table is absent every function here throws and the route answers "unavailable"; no other runtime path reads the table.
import {database} from './film-person-authority.js';

export const CHANNEL_FAVOURITES_CONTRACT='channel-favourites/1';
// Owner rows are few; a list beyond this bound is refused, never truncated.
export const CHANNEL_FAVOURITE_ROW_LIMIT=5000;
const LIST_SQL='SELECT channel_id, added_at FROM channel_favourite ORDER BY added_at, channel_id LIMIT ?';
// A repeated "add" keeps the first `added_at`.
const ADD_SQL='INSERT INTO channel_favourite (channel_id, added_at) VALUES (?,?) ON CONFLICT(channel_id) DO NOTHING';
const REMOVE_SQL='DELETE FROM channel_favourite WHERE channel_id=?';
const READ_SQL='SELECT added_at FROM channel_favourite WHERE channel_id=?';

function unavailable(){const error=new Error('channel_favourites_unavailable');error.code='channel_favourites_unavailable';return error;}

// 1 to 100 characters, counted as the table's CHECK counts them (code points). SQLite cuts a text at U+0000, so that character is refused too.
export const validFavouriteChannelId=id=>typeof id==='string'&&id.length>0&&id.length<=200&&[...id].length<=100&&!id.includes('\u0000');

export async function listChannelFavourites(env){
 const db=database(env);
 if(!db)throw unavailable();
 const {results}=await db.prepare(LIST_SQL).bind(CHANNEL_FAVOURITE_ROW_LIMIT+1).all();
 if(!Array.isArray(results)||results.length>CHANNEL_FAVOURITE_ROW_LIMIT)throw unavailable();
 return results.map(row=>({channelId:row.channel_id,addedAt:row.added_at}));
}

// The ONE writer: idempotent set-state of one or many channels, `changes` = [{channelId, favourite}] with distinct ids. All writes and the read back are ONE batch (one
// transaction), so a list lands whole or not at all. The answer is the membership in the order of `changes`; `addedAt` is null when off.
export async function setChannelFavourites(env,changes,{now=Date.now}={}){
 const db=database(env);
 if(!db)throw unavailable();
 const at=new Date(now()).toISOString();
 const writes=changes.map(({channelId,favourite})=>favourite?db.prepare(ADD_SQL).bind(channelId,at):db.prepare(REMOVE_SQL).bind(channelId));
 const results=await db.batch([...writes,...changes.map(({channelId})=>db.prepare(READ_SQL).bind(channelId))]);
 return changes.map(({channelId},index)=>{
  const row=results[changes.length+index].results?.[0];
  return {channelId,favourite:!!row,addedAt:row?.added_at??null};
 });
}
export async function setChannelFavourite(env,channelId,favourite,options){
 const [state]=await setChannelFavourites(env,[{channelId,favourite}],options);
 return state;
}
