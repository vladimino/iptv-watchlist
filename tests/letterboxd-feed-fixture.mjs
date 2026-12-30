// ADR 0275: synthetic profile feeds built from the ADR's field list; no real feed text and no request to Letterboxd.
const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const lidByTmdb=new Map();
// One stable synthetic TMDB movie id per lid.
export function tmdbOf(lid){
 let hash=7;for(const char of String(lid))hash=(hash*131+char.codePointAt(0))%999999937;
 const id=String(1000+hash);lidByTmdb.set(id,String(lid));return id;
}
export const lidOfTmdb=tmdb=>lidByTmdb.get(String(tmdb))??null;

export function feedItem({lid=null,slug=lid?.toLowerCase(),date='2026-10-29',stars=null,rewatch,viewing,kind='watch',tmdb=lid?tmdbOf(lid):null,tvId=null,title='Title',year=2020,user='fixture'}){
 const tag=(name,value)=>value===null||value===undefined?'':`<${name}>${escape(value)}</${name}>`;
 return '<item>'+tag('title',title+', '+year)+tag('link',slug?`https://letterboxd.com/${user}/film/${slug}/`:`https://letterboxd.com/${user}/`)+
  (viewing===null?'':`<guid isPermaLink="false">letterboxd-${kind}-${viewing}</guid>`)+
  tag('letterboxd:watchedDate',date)+(rewatch===undefined?'':tag('letterboxd:rewatch',rewatch?'Yes':'No'))+tag('letterboxd:filmTitle',title)+tag('letterboxd:filmYear',year)+
  tag('letterboxd:memberRating',stars===null?null:stars.toFixed(1))+tag('tmdb:movieId',tvId===null?tmdb:null)+tag('tmdb:tvId',tvId)+'</item>';
}
export const feedXml=items=>'<?xml version="1.0" encoding="utf-8"?><rss version="2.0" xmlns:letterboxd="https://letterboxd.com" xmlns:tmdb="https://themoviedb.org"><channel><title>Letterboxd</title>'+items.join('')+'</channel></rss>';
// Viewings (the facts of `feedItem`, `stars` out of 5) as one feed. A viewing without an id gets a stable synthetic one per lid, date and position.
export function feedPage(viewings,user='fixture'){
 const seen=new Map();
 return feedXml(viewings.map(item=>{
  const base=(item.lid??item.slug)+'|'+(item.date??'');
  const n=seen.get(base)||0;seen.set(base,n+1);
  return feedItem({...item,user,viewing:item.viewing??String(5_000_000_000+Number(tmdbOf(base+'|'+n)))});
 }));
}
// The resolver seam for vm tests without the real resolver: the Film of a fixture id is the Film of its lid. On a migrated D1 it answers only for a Film that exists, as the real resolver does.
export const stubDiaryFeed={async resolveFeedFilms(env,rows){
 const out=[];
 for(const row of rows){
  const lid=lidOfTmdb(row.tmdb??row.tvId),id='film:'+lid;
  let known=!!lid;
  if(known&&env?.DB?.prepare){try{known=!!await env.DB.prepare('SELECT 1 FROM film WHERE id=?').bind(id).first();}catch{/* no film table: the plain stand-in */}}
  out.push(known?{filmId:id,lid}:null);
 }
 return out;
}};
// Canonical claims for tests that run the real resolver on a migrated D1 (`db.sql`).
export function seedDiaryFilms(db,lids){
 for(const lid of lids){
  const id='film:diary_'+lid,at='2026-10-01T00:00:00.000Z';
  db.sql(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${at}')`);
  for(const [scheme,value] of [['tmdb',tmdbOf(lid)],['letterboxd',lid]])db.sql(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','${scheme}','${value}',1,0)`);
 }
}
