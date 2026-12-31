// AIR-1318 / ADR 0333 decisions 16 and 18: the EPG scan keeps the XMLTV context of title-matched showings. The Worker's own `scanEPG` and `epgSync` over a synthetic feed and a scratch
// sqlite D1; nothing calls Cloudflare.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import vm from 'node:vm';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {writeAiringContext} from '../src/airing-context.js';

const xmltv = time => new Date(time).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const HOUR = 3600000;
const start = Date.now() + 10 * HOUR;
const programme = (title, at, extra = '', channel = 'c1') => `<programme channel="${channel}" start="${xmltv(at)}" stop="${xmltv(at + 170 * 60000)}"><title>${title}</title>${extra}</programme>`;
const RICH = '<sub-title>Режиссёрская версия</sub-title><desc>Описание &amp; сюжет</desc><category lang="ru">Боевик</category><date>1995</date><episode-num system="onscreen">1</episode-num>';
const feed = (...programmes) => `<tv><channel id="c1"><display-name>Кино</display-name></channel><channel id="c2"><display-name>Кино 2</display-name></channel>${programmes.join('')}</tv>`;
const film = {id: 'film1', title: 'Heat', original: 'Heat', year: 1995, url: 'https://letterboxd.com/film/heat-1995/', tmdbId: '165', runtime: 170, aliases: ['Heat']};
const stream = xml => new Response(xml).body;

// The scan: nothing extra unless asked; with the option, one bounded context per title-matched showing and none for the programme document.
{
  const context = loadWorker();
  const scan = context.scanEPG;
  const xml = feed(programme('Heat (1995)', start, RICH), programme('Неизвестный фильм (2001)', start + 3 * HOUR, RICH),
    programme('Heat (1995)', start + 6 * HOUR, '<desc>' + 'Очень длинное описание. '.repeat(400) + '</desc>'), programme('Heat (1995)', start + 9 * HOUR),
    // Two records claim one slot: ADR 0142 discards both, and the context with them.
    programme('Heat (1995)', start + 12 * HOUR), programme('Другой фильм (2001)', start + 12 * HOUR));
  const off = await scan(stream(xml), [film], Date.now());
  assert.equal('airingContext' in off, false);
  const on = await scan(stream(xml), [film], Date.now(), {airingContext: true});
  assert.deepEqual(JSON.stringify(on.films), JSON.stringify(off.films), 'the matched films are unchanged');
  assert.equal(on.airingContext.length, 3, 'one per title-matched showing: not the unknown one, not the contested slot');
  const [rich, long, bare] = on.airingContext.map(row => ({...row, context: JSON.parse(row.context)}));
  assert.equal(rich.channelId, 'c1');
  assert.equal(rich.start, on.films[0].shows[0].start);
  assert.equal(rich.end, on.films[0].shows[0].end);
  assert.deepEqual(rich.context, {title: 'Heat (1995)', subTitle: 'Режиссёрская версия', description: 'Описание & сюжет', categories: ['Боевик'], date: '1995', episodeNum: [{system: 'onscreen', value: '1'}], candidates: [{id: 'film1', tmdbId: '165', title: 'Heat', year: 1995}]});
  assert.equal(long.context.description.length, 700, 'the description is bounded');
  for (const row of on.airingContext) assert.ok(Buffer.byteLength(row.context) <= 2048);
  assert.deepEqual(Object.keys(bare.context), ['title', 'candidates'], 'an absent field is absent');
  // Every field at its cap with many same-title Films stays within the bound, whatever the order of the candidates.
  const many = [film, ...Array.from({length: 40}, (_, i) => ({...film, id: 'tmdb_' + (500 + i), tmdbId: '165', catalogOnly: true, title: 'Очень длинное название '.repeat(8)}))];
  const heavy = feed(programme('Heat (1995)', start, '<sub-title>' + 'ы'.repeat(900) + '</sub-title><desc>' + 'ж'.repeat(5000) + '</desc>' + Array.from({length: 8}, (_, i) => '<category>' + 'ю'.repeat(100) + i + '</category>').join('') + '<episode-num system="x">' + 'э'.repeat(200) + '</episode-num>'));
  const [first] = (await scan(stream(heavy), many, Date.now(), {airingContext: true})).airingContext;
  const [second] = (await scan(stream(heavy), [...many].reverse(), Date.now(), {airingContext: true})).airingContext;
  assert.ok(first && Buffer.byteLength(first.context) <= 2048);
  assert.equal(second.context, first.context);
  // The matched Film leads the candidates, so neither the cap nor the trim drops it, although its id sorts last.
  const namesakes = [...many.slice(1), {...film, id: 'zz_matched', title: 'Я'.repeat(300)}];
  for (const xmlFeed of [heavy, feed(programme('Heat (1995)', start))]) {
    const [row] = (await scan(stream(xmlFeed), namesakes, Date.now(), {airingContext: true})).airingContext;
    assert.ok(Buffer.byteLength(row.context) <= 2048);
    assert.equal(JSON.parse(row.context).candidates[0].id, 'zz_matched');
  }
}

// The publication step: the built bundle's `epgSync` over a scratch D1 at version 124 (tables absent), then at 125. The bundle, not the sources, so a module missing from it fails here.
execFileSync('node', ['build.mjs'], {stdio: 'ignore'});
const bundle = fs.readFileSync('dist/server/index.js', 'utf8').replace(/export \{[^}]+\};/g, '').replace('export const DiscoveryContinuation=', 'globalThis.DiscoveryContinuation=').replace('export default', 'globalThis.worker=');
// The run checkpoint of a scratch database is not cut over and this test does not look at it: the one write of the run is dropped.
const SAVE = 'const saveJSONUnbracketed=async(env,key,value,context=undefined)=>{\n';
assert.ok(bundle.includes(SAVE));
const loadBundle = () => {
  const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, AbortController, Date, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, ReadableStream, crypto: webcrypto, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, console: {...console, log() {}}});
  vm.runInContext(bundle.replace(SAVE, SAVE + " if(key==='sync.json')return;\n"), context);
  // The scratch database has no published generation or Discovery ledger: the programme and catalog reads take the R2 fixtures.
  vm.runInContext('DiscoveryAuthority.routeRead=async()=>({handled:false});PublishedEpg.currentGeneration=async()=>null;PublishedEpg.readDocumentAt=async()=>null;', context);
  return context;
};
async function sync(file, xml, {fail = null} = {}) {
  const context = loadBundle();
  const lines = []; context.console.log = line => lines.push(String(line));
  context.fetch = async url => String(url) === 'https://epg.test/guide.xml' ? new Response(xml) : new Response('', {status: 404});
  const bucket = new MemoryBucket();
  const seed = async (key, value) => bucket.put(key, JSON.stringify(value));
  await seed('programme.json', {runId: 'old-run', updatedAt: '2026-11-02T00:00:00.000Z', films: [], stats: {epgEnd: start}});
  await seed('watchlist.json', {updatedAt: '2026-11-01T00:00:00.000Z', films: [film]});
  context.sealedPublishAvailable = async () => false;
  let published = null;
  context.publishGenerationWithLedger = async (env, runId, holder, meta, pending) => { published = pending['programme.json']; return {authoritative: false, mirrored: false}; };
  for (const name of ['queueCommittedDiscovery', 'persistScan', 'persistEvents', 'copyEpgGeneration', 'refreshPredictionQueue']) context[name] = async () => {};
  context.completeWithRatings = async (env, run) => ({runId: run.runId, stage: 'complete'});
  const statements = [];
  const DB = d1Standin(file, {rewrite: text => { statements.push(text); return fail ? fail(text) : text; }});
  const env = {BUCKET: bucket, DB, LETTERBOXD_USERNAME: 'fixture', EPG_XML_URL: 'https://epg.test/guide.xml'};
  const result = await vm.runInContext('epgSync', context)(env, {runId: 'new-run', stage: 'epg', startedAt: '2026-11-03T15:59:24.928Z', pages: 1, pending: [], watchlist: [structuredClone(film)]});
  assert.equal(result.stage, 'complete');
  assert.ok(published, 'the programme is published');
  assert.equal(JSON.stringify(published).includes('Режиссёрская версия'), false, 'the context is never in the programme document');
  const events = lines.map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(event => String(event?.event).startsWith('airing_context'));
  return {events, published, writes: statements.filter(text => /(INSERT INTO|DELETE FROM) airing_context/.test(text)).length};
}
const xml = feed(programme('Heat (1995)', start, RICH), programme('Heat (1995)', start + 4 * HOUR, RICH, 'c2'));
const rows = file => sql(file, 'SELECT channel_id AS c, start_ms AS s, end_ms AS e, context_json AS j FROM airing_context ORDER BY channel_id, start_ms');

{
  const file = migrated(124);
  const out = await sync(file, xml);
  assert.equal(out.writes, 0, 'no table, no write');
  assert.deepEqual(out.events, []);
}
{
  const file = migrated(125);
  // A row whose airing ended more than 72 hours ago goes; one that ended later stays.
  sql(file, `INSERT INTO airing_context VALUES ('old',1,${Date.now() - 73 * HOUR},'{}'),('recent',1,${Date.now() - 71 * HOUR},'{}')`);
  const first = await sync(file, xml);
  assert.deepEqual(first.events.map(({event, rows: n}) => ({event, rows: n})), [{event: 'airing_context_write', rows: 2}]);
  const stored = rows(file);
  assert.deepEqual(stored.map(row => row.c), ['c1', 'c2', 'recent']);
  assert.equal(JSON.parse(stored[0].j).subTitle, 'Режиссёрская версия');
  assert.equal(stored[0].s, first.published.films[0].shows[0].start);
}
// The changed-row counts, on the local D1 engine.
{
  const d1 = await workerdD1(migrated(125));
  // The harness has no `run()`: a one-statement batch answers with D1's own `meta`.
  const DB = {prepare: text => ({bind: (...params) => ({run: async () => (await d1.DB.batch([d1.DB.prepare(text).bind(...params)]))[0]})})};
  try {
    const counts = async (rowsIn, now = 10 * HOUR) => {
      const lines = [], log = console.log;
      console.log = line => lines.push(line);
      try { await writeAiringContext({DB}, rowsIn, now); } finally { console.log = log; }
      const {event, ...rest} = JSON.parse(lines.at(-1));
      assert.equal(rest.error, undefined);
      assert.equal(event, 'airing_context_write');
      return rest;
    };
    const list = Array.from({length: 450}, (_, i) => ({channelId: 'c' + i, start: HOUR, end: 90 * HOUR, context: JSON.stringify({title: 'Фильм "' + i + '"'})}));
    assert.deepEqual(await counts(list), {rows: 450, changed: 450, expired: 0}, 'more than one chunk');
    assert.deepEqual(await counts(list), {rows: 450, changed: 0, expired: 0}, 'an unchanged scan rewrites nothing');
    list[7].context = '{"title":"Другое"}';
    list[8].end += 1;
    assert.deepEqual(await counts(list), {rows: 450, changed: 2, expired: 0});
    assert.deepEqual(await counts([], 200 * HOUR), {rows: 0, changed: 0, expired: 450}, 'expiry runs without new rows');
  } finally { await d1.close(); }
}
// A failed context write is logged and skipped; the publication completes (asserted inside `sync`).
{
  const file = migrated(125);
  const out = await sync(file, xml, {fail: text => text.replace('INTO airing_context', 'INTO airing_context_missing')});
  assert.deepEqual(out.events.map(({event, part}) => ({event, part})), [{event: 'airing_context_write_failed', part: 'upsert'}]);
  assert.equal(rows(file).length, 0);
}
// A failed upsert does not stop the expiry.
{
  const file = migrated(125);
  sql(file, `INSERT INTO airing_context VALUES ('old',1,${Date.now() - 73 * HOUR},'{}')`);
  await sync(file, xml, {fail: text => text.replace('INSERT INTO airing_context', 'INSERT INTO airing_context_missing')});
  assert.deepEqual(rows(file), []);
}
console.log('airing context: bounded capture of title-matched showings, inert without migration 0125, changed rows only, expiry, a failed write never fails the publication');
