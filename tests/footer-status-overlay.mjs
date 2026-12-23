// AIR-903. GET /api/enrichment/footer/status stays HTTP 200 when the published-EPG pin fails (owner
// decision 20 Dec 2026: stubs exist so one subsystem can fail). It must not map that pin to 503, must
// not re-enter currentGeneration for programme/watchlist after publication is degraded, and on the live
// Ratings overlay it must not page derivedViewIndex / overlayViewRows of every alias. Collection
// Personal keys that are not in the published documents come from overlayFactView (fact-bearing
// ratings_view rows only).
import fs from 'node:fs';
import assert from 'node:assert/strict';

const enrichment=fs.readFileSync('src/enrichment.js','utf8');
const ratings=fs.readFileSync('src/ratings-d1.js','utf8');
const start=enrichment.indexOf('async function footerStatus');
const end=enrichment.indexOf('\nfunction queueLaneIds');
assert.ok(start>0&&end>start,'footerStatus is present');
const footer=enrichment.slice(start,end);
const viewIndex=enrichment.slice(enrichment.indexOf('async function footerViewIndex'),enrichment.indexOf('async function canonicalFooterIndex'));
const collection=enrichment.slice(enrichment.indexOf('function footerCollection'),enrichment.indexOf('function footerNewUnseen'));

const route=enrichment.slice(enrichment.indexOf("if(path==='/api/enrichment/footer/status'"),enrichment.indexOf("if(path==='/api/enrichment/complete'"));
assert.equal(route.includes('publishedEpgUserReadRefusal'),false,'the footer does not map a pin failure to typed 503');
assert.ok(footer.includes('publicationFailed'),'a failed pin is remembered so programme/watchlist are not re-pinned');
assert.ok(footer.includes('publicationFailed||!(stateRead||indexRead)?null:await guard(\'programme\''),'programme is skipped after a failed pin');
assert.ok(footer.includes('publicationFailed||!indexRead?null:await guard(\'watchlist\''),'watchlist is skipped after a failed pin');
assert.ok(footer.includes("guard('catalog'"),'catalog still reads after a failed pin');
assert.ok(footer.includes('footerViewIndex(env,{catalog,report,watchlist'),'the footer overlays after the documents that were read');
assert.equal(footer.includes('derivedViewIndex'),false,'footerStatus itself does not call derivedViewIndex');
assert.ok(viewIndex.includes('overlayFindsRatings'),'the live overlay uses overlayFindsRatings PK IN');
assert.ok(viewIndex.includes('overlayFactView'),'Personal-only collection keys come from overlayFactView');
assert.ok(viewIndex.includes('derivedViewIndex(env,{moodFacet:null})'),'the fixture seam still derives the whole index');
assert.ok(collection.includes('watchlistKnown?listed.size:null'),'collection watchlist stubs when that document is unread');
assert.ok(collection.includes('footerPlainObject(index)'),'collection facts stay live from the index without programme/catalog');

assert.ok(ratings.includes('export async function overlayFactView'),'RatingsD1 exposes overlayFactView');
assert.ok(ratings.includes('personal_fact'),'AIR-905: after Stage A open, overlayFactView pages personal_fact');
assert.ok(ratings.includes('watched=1 OR rating_known=1 OR watchlist IS NOT NULL'),'pre-flip overlayFactView pages fact-bearing ratings_view rows');
assert.ok(ratings.includes("WHERE alias_id>? ORDER BY alias_id LIMIT ?"),'overlayViewRows of every alias stays for the remaining whole-index readers');
assert.equal((ratings.match(/watched=1 OR rating_known=1 OR watchlist IS NOT NULL/g)||[]).length,1);
assert.ok(ratings.includes('stageAOpen'),'G5 skips leftover ratings_view readers when Stage A is open');

console.log('Footer status overlay: pin failure stays 200, programme/watchlist are not re-pinned, live overlay is PK IN plus fact-bearing ratings_view (personal_fact after Stage A open), fixture seam keeps derivedViewIndex');
