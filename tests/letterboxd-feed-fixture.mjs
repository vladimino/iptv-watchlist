// ADR 0275: synthetic profile feeds built from the ADR's field list; no real feed text and no request to Letterboxd.
// Tests that describe a viewing as a Diary HTML row serve it as a feed item with the same facts.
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
// `stars` above is out of 5; a Diary row helper counts half stars out of 10.

// The same viewings as a Diary page, as a feed. A page without rows stays what it was (a challenge or an unknown page). A row without a viewing id gets a stable synthetic one.
export function feedOfPage(html,user='fixture'){
 const rows=[...String(html).matchAll(/<tr\b[^>]*diary-entry-row[^>]*>[\s\S]*?<\/tr>/g)];
 if(!rows.length)return String(html);
 const seen=new Map();
 return feedXml(rows.map(([row])=>{
  const lid=row.match(/(?:"|&quot;)lid(?:"|&quot;):\s*(?:"|&quot;)([A-Za-z0-9]+)/)?.[1]??null;
  const slug=row.match(/\/film\/([a-z0-9-]+)\/["']/)?.[1]??lid?.toLowerCase();
  const date=row.match(/for\/(\d{4})\/(\d{2})\/(\d{2})/);
  const rated=row.match(/rated-(\d+)/)?.[1],explicit=row.match(/data-viewing-id="(\d+)"/)?.[1];
  const base=(lid??slug)+'|'+(date?date.slice(1).join('-'):'');
  const n=seen.get(base)||0;seen.set(base,n+1);
  const viewing=explicit??String(5_000_000_000+Number(tmdbOf(base+'|'+n)));
  return feedItem({lid,slug,user,viewing,date:date?date.slice(1).join('-'):null,stars:rated?Number(rated)/2:null,rewatch:/icon-rewatch/.test(row)?true:/icon-status-off/.test(row)?false:undefined});
 }));
}
// The resolver seam for vm tests without a canonical store: the Film of a fixture id is the Film of its lid.
export const stubDiaryFeed={async resolveFeedFilms(env,rows){return rows.map(row=>{const lid=lidOfTmdb(row.tmdb);return lid?{filmId:'film:'+lid,lid}:null;});}};
// Canonical claims for tests that run the real resolver on a migrated D1 (`db.sql`).
export function seedDiaryFilms(db,lids){
 for(const lid of lids){
  const id='film:diary_'+lid,at='2026-10-01T00:00:00.000Z';
  db.sql(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${at}')`);
  for(const [scheme,value] of [['tmdb',tmdbOf(lid)],['letterboxd',lid]])db.sql(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','${scheme}','${value}',1,0)`);
 }
}
