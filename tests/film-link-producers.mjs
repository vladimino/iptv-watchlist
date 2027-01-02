// ADR 0243 decision 5: every internal Film link is `/film/film%3A…` (or the Admin card of the canonical id), built from a proved `film.id`.
// A new producer of a Film address must be added here together with the reason its id is canonical.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {filmPagePath} from '../src/film-aggregate-resolver.js';

const files=['public','src'].flatMap(root=>fs.readdirSync(root,{recursive:true}).filter(name=>name.endsWith('.js')).map(name=>path.join(root,name).split(path.sep).join('/')));
const occurrences=pattern=>{const found={};for(const file of files)for(const line of fs.readFileSync(file,'utf8').split('\n')){if(/^\s*(\/\/|\*)/.test(line))continue;const n=line.match(pattern)?.length??0;if(n)found[file]=(found[file]??0)+n;}return found;};

// Literal Film page and Admin card addresses that are concatenated or interpolated with an id.
assert.deepEqual(occurrences(/(['"`])\/film\/\1\s*\+|`\/film\/\$\{|(\/admin\/films\?id=|\/admin\?kind=film&id=)(['"`]\s*\+|\$\{)/g),{
 'public/admin-overview.js':1,// the canonical `filmId` of the overview read
 'public/return-home.js':1,// ReturnHome.filmPath: the one browser builder of the page address
 'src/admin/film-tmdb-replace-client.js':1,// the owning Film of the refusal answer
 'src/domain/limbo-inventory.js':1,// the reader's `filmId`
 'src/film-aggregate-resolver.js':1,// filmPagePath: the one server builder
 // Not site links: Letterboxd's own `/film/<slug>/` page path, compared while proving an identity.
 'src/domain/letterboxd-attach-root.js':1,'src/domain/letterboxd-lid-only-proof.js':1,'src/film-admission.js':1,
 'src/letterboxd-diary-admission.js':1,'src/letterboxd-diary-identity.js':1,'src/watchlist-admission-unified.js':1,
});
// Every use of the builder in the app. A new call must receive a canonical id.
assert.deepEqual(occurrences(/filmHref\(/g),{'public/app.js':12,// the 12th: the poster link of a collection card, on its `film.id`
 'public/notifications.js':1});
// The two builders agree: the id without `film:`, colons literal, everything else one encoded segment.
const context=vm.createContext({URL,URLSearchParams,encodeURIComponent,document:undefined});
vm.runInContext(fs.readFileSync('public/return-home.js','utf8')+'\nthis.api=ReturnHome;',context);
for(const [id,expected] of [['film:tmdb:643413','/film/tmdb:643413'],['film:10oS','/film/10oS'],['film:tmdb_tv:109958','/film/tmdb_tv:109958'],['film:a b/c','/film/a%20b%2Fc']]){
 assert.equal(context.api.filmPath(id),expected);
 assert.equal(filmPagePath(id),expected);
}
console.log('film link producers ok');
