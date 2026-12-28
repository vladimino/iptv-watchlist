// AIR-1252: prediction events colour each rating by zone at render time. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {scoped} from '../scripts/bundle-scope.mjs';

const app=fs.readFileSync('public/app.js','utf8');
const page=vm.createContext({URL,URLSearchParams,Set,Map,Date,Intl,document:{querySelector:()=>null,querySelectorAll:()=>[]},window:{location:{href:'https://iptv.example/'}}});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+app.replace(/init\(\);\s*$/,''),page);
const draw=success=>{page.details={success};return vm.runInContext('predictionDetailsHTML(details)',page);};
for(const [rating,zone] of [[0.5,'low'],[2.5,'low'],[3,'mid'],[3.5,'mid'],[4,'high'],[5,'high']])
 assert.match(draw([{title:'A',rating}]),new RegExp(`class="event-stars is-${zone}"`),`${rating} → ${zone}`);
assert.ok(!draw([{title:'A'}]).includes('event-stars'),'no rating, no mark');
// The owner's own ratings in other events keep the plain style.
assert.match(vm.runInContext('eventStars(2)',page),/class="event-stars"/);
const css=fs.readFileSync('public/styles.css','utf8');
for(const zone of ['low','mid','high'])assert.match(css,new RegExp(`\\.event-stars\\.is-${zone}\\{--zone:#`));
console.log('event rating zones: ok');
