// ADR 0271: the frozen Person catalog shapes and their fixtures, shared by the API and UI units.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fixture,list,detail,filmography,credits,stats,toWatch} from './support/person-catalog-shapes.mjs';

const check=name=>name.startsWith('list-')?list:name.startsWith('detail-')?detail:name.startsWith('filmography-')?filmography:name.startsWith('film-credits-')?credits:name.startsWith('stats-')?stats:name.startsWith('to-watch-')?toWatch:null;
const names=fs.readdirSync(new URL('./fixtures/person-catalog/',import.meta.url)).map(file=>file.replace(/\.json$/,''));
assert.ok(names.length>=10);
for(const name of names){assert.ok(check(name),'no shape for '+name);check(name)(fixture(name));}
// The shapes are exact: a drifted answer fails.
assert.throws(()=>list({...fixture('list-ok'),extra:1}),/unknown key/);
assert.throws(()=>detail({contract:'person-detail/1',verdict:'found',personId:'person:x'}),/lacks person/);
const blank=fixture('film-credits-canonical');blank.people[0].name={value:' '};
assert.throws(()=>credits(blank),/bad value/);
// A legacy name is the whole resolved name object, never {value} alone; a canonical one is {value} alone. Real answers run in film-detail-credits.mjs.
const bare=fixture('film-credits-legacy');bare.people[0].name={value:'Анна Пример'};
assert.throws(()=>credits(bare),/lacks tier/);
const rich=fixture('film-credits-canonical');rich.people[0].name={value:'Boris Sample',tier:'automatic'};
assert.throws(()=>credits(rich),/unknown key tier/);
console.log('Person catalog shapes: '+names.length+' fixtures');
