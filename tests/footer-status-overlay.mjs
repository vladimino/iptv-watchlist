// AIR-903. GET /api/enrichment/footer/status must not swallow a refused published-EPG pin as HTTP 200
// with stub counters, and on the live Ratings overlay it must not page derivedViewIndex / overlayViewRows
// (`alias_id>?` / `film_id>?` of every row) before the published documents are named. Collection Personal
// keys that are not in those documents come from overlayFactView (fact-bearing ratings_view rows only).
import fs from 'node:fs';
import assert from 'node:assert/strict';

const enrichment=fs.readFileSync('src/enrichment.js','utf8');
const ratings=fs.readFileSync('src/ratings-d1.js','utf8');
const start=enrichment.indexOf('async function footerStatus');
const end=enrichment.indexOf('\nfunction queueLaneIds');
assert.ok(start>0&&end>start,'footerStatus is present');
const footer=enrichment.slice(start,end);
const viewIndex=enrichment.slice(enrichment.indexOf('async function footerViewIndex'),enrichment.indexOf('async function canonicalFooterIndex'));

assert.ok(enrichment.includes("'published_epg_unavailable'"),'footerGuard rethrows published_epg_unavailable');
assert.ok(enrichment.includes("'published_epg_fence'"),'footerGuard rethrows published_epg_fence');
const route=enrichment.slice(enrichment.indexOf("if(path==='/api/enrichment/footer/status'"),enrichment.indexOf("if(path==='/api/enrichment/complete'"));
assert.ok(route.includes('publishedEpgUserReadRefusal'),'the footer route maps the pin like Finds/view');
assert.ok(footer.includes("degraded.includes('publication')"),'a swallowed publication fault does not walk the index');
assert.ok(footer.includes('footerViewIndex(env,{catalog,report,watchlist'),'the footer overlays after catalog, programme and watchlist');
assert.equal(footer.includes('derivedViewIndex'),false,'footerStatus itself does not call derivedViewIndex');
assert.ok(viewIndex.includes('overlayFindsRatings'),'the live overlay uses overlayFindsRatings PK IN');
assert.ok(viewIndex.includes('overlayFactView'),'Personal-only collection keys come from overlayFactView');
assert.ok(viewIndex.includes('derivedViewIndex(env,{moodFacet:null})'),'the fixture seam still derives the whole index');

assert.ok(ratings.includes('export async function overlayFactView'),'RatingsD1 exposes overlayFactView');
assert.equal(ratings.includes('personal_fact'),false,'overlayFactView stays on ratings_view; the G1 fence forbids that identifier here');
assert.ok(ratings.includes('watched=1 OR rating_known=1 OR watchlist IS NOT NULL'),'overlayFactView pages fact-bearing rows only');
assert.ok(ratings.includes("WHERE alias_id>? ORDER BY alias_id LIMIT ?"),'overlayViewRows of every alias stays for the remaining whole-index readers');
assert.equal((ratings.match(/watched=1 OR rating_known=1 OR watchlist IS NOT NULL/g)||[]).length,1);

console.log('Footer status overlay: published_epg pin is typed 503, live overlay is PK IN plus fact-bearing ratings_view, fixture seam keeps derivedViewIndex');
