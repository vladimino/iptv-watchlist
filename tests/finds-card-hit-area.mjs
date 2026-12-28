// The Letterboxd link on a Finds card must take its own click. The title link's `.film-open::after{position:absolute;inset:0}` stretches
// over the nearest positioned ancestor (`.finds-card` is `position:relative`), so a control that is not itself positioned above it sits
// under the overlay and the click opens the film page instead.
import fs from 'node:fs';
import assert from 'node:assert/strict';
const css=fs.readFileSync('public/styles.css','utf8').replace(/\/\*[\s\S]*?\*\//g,'');
const rules=[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m=>({selectors:m[1].split(',').map(s=>s.trim()),body:m[2]}));
const lifts=selector=>rules.some(r=>r.selectors.includes(selector)&&/position:\s*relative/.test(r.body)&&/z-index:\s*[1-9]/.test(r.body));
assert.ok(rules.some(r=>r.selectors.includes('.film-open::after')&&/position:\s*absolute/.test(r.body)&&/inset:\s*0/.test(r.body)),'the stretched title link is still the card-open mechanism');
assert.ok(rules.some(r=>r.selectors.includes('.finds-card')&&/position:\s*relative/.test(r.body)),'the Finds card is the containing block of the overlay');
assert.ok(lifts('.finds-card .letterboxd-link'),'the Letterboxd link sits above the title overlay');
console.log('finds card hit area ok');
