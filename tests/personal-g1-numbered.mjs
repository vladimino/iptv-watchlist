// AIR-900: the numbered Personal G1 migration as the Personal and Watchlist-listing tests consume it after admission.
// The three accepted carriers are no longer separate staged files: their bytes live, verbatim, in the numbered file below, each under its
// `-- ==== carrier <file> <blob> (<node>) ====` marker. A test that needs ONE carrier on the predecessor chain (the former staged-file
// worlds) takes the verbatim section; a test that needs the whole installed schema applies the complete numbered file. Nothing here
// fixes a registry head: the predecessor chain is every active file BELOW the numbered G1 file, whatever is admitted later.
import fs from 'node:fs';

export const G1_FILE='migrations/0073_personal_facts_g1_candidate.sql';
export const G1_BASENAME='0073_personal_facts_g1_candidate.sql';
export const G1_TEXT=fs.readFileSync(G1_FILE,'utf8');

const SECTION=/^-- ==== carrier (\S+) ([0-9a-f]{40}) \((.*)\) ====\n/gm;
const marks=[...G1_TEXT.matchAll(SECTION)];
if(marks.length!==3)throw new Error('the numbered G1 file must hold exactly three carrier sections, found '+marks.length);
// A section ends at the next marker (or the final bump); its trailing blank lines are the generator's separator, not carrier bytes, so a section
// normalised to ONE final newline is byte-identical to the carrier whose git blob the marker records.
const sectionOf=index=>{
 const start=marks[index].index+marks[index][0].length;
 const end=index+1<marks.length?marks[index+1].index:G1_TEXT.indexOf('\nUPDATE schema_contract',start);
 return G1_TEXT.slice(start,end).replace(/\n+$/,'\n');
};
// The verbatim carrier sections, in the dependency order of the numbered file: I1+I4, then I5b, then I7.
export const FACTS_SQL=sectionOf(0);
export const CONTROL_SQL=sectionOf(1);
export const LISTING_SQL=sectionOf(2);
export const SECTION_BLOBS=marks.map(match=>match[2]);
export const SECTION_NAMES=marks.map(match=>match[1].split('/').at(-1));

// The active chain below the numbered G1 file (the predecessor every former staged world was built on) and the whole active chain.
export const ALL_ACTIVE=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
export const PREDECESSOR_CHAIN=ALL_ACTIVE.filter(name=>name<G1_BASENAME);
export const predecessorSql=()=>PREDECESSOR_CHAIN.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');

// The state of a database AFTER the G1 batch: the numbered file installs the listing-evidence objects and the same atomic batch inserts the one
// `watchlist_listing_capability` row (capture, generation 0, `captured_through` = the pointer version; a fresh scratch chain has pointer version 0).
// A test that runs the REAL Watchlist publisher on the whole active chain models production after G1 with this row; without it the schema holds the
// evidence objects but no marker and the publisher refuses `unavailable` BY CONTRACT (the window between 0073 and its capture row never exists in production).
export const postG1CaptureSql=(pointerVersion=0)=>"INSERT INTO watchlist_listing_capability (id, mode, generation, captured_through, updated_at) VALUES (1, 'capture', 0, "+pointerVersion+", '2026-12-09T00:00:00.000Z');";
export const POST_G1_CAPTURE_SQL=postG1CaptureSql(0);
