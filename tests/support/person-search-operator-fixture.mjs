// The scratch world and the call helpers shared by the two files of the Person search index operator test (tests/person-search-index-operator.mjs and tests/person-search-index-operator-pass.mjs). Runs no check of its own.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from '../d1-standin.mjs';
import {AT, world, canonize, seedPerson, exec, rows, ownerName, q} from './person-search-fixture.mjs';
import * as Store from '../../src/canonical-person-store.js';
import {personSearchResponse} from '../../src/person-search-reader.js';
import {personSearchIndexOperator} from '../../src/person-search-index-operator.js';

globalThis.fetch = () => { throw new Error('network is forbidden'); };
console.log = () => {};
export const STAGED = fs.readFileSync('migrations/staged/person-search-index.sql', 'utf8');
export const Y = 'person:tmdb_actor/191', P6 = 'person:tmdb_actor/192', P7 = 'person:tmdb_actor/193', H = 'person:actor/hong-gil-dong', NONE = 'person:actor/nameless';
export const NAMES = /eastwood|hong|yolkin|exemplar|example|клинт|иствуд|person:|nameless/i;

// A private R2 stand-in: get/put with the conditional options the operator uses.
export function bucket() {
  const objects = new Map();
  let etag = 0;
  return {
    objects,
    async get(key) { const stored = objects.get(key); return stored ? {etag: stored.etag, json: async () => JSON.parse(stored.body)} : null; },
    async put(key, body, options = {}) {
      const stored = objects.get(key), only = options.onlyIf || {};
      if (only.etagMatches !== undefined && stored?.etag !== only.etagMatches) return null;
      if (only.etagDoesNotMatch === '*' && stored) return null;
      objects.set(key, {body, etag: 'e' + (++etag)});
      return {etag: 'e' + etag};
    },
  };
}
export const envOf = (file, hooks, store = bucket()) => ({DB: d1Standin(file, hooks), BUCKET: store});
export const run = (env, args, deps) => personSearchIndexOperator(deps)(env, args);
export const count = (file, table) => Number(rows(file, 'SELECT COUNT(*) n FROM ' + table)[0].n);
// The authority trigger allows a new generation only with a mode change: legacy and back to canonical leaves the mode as read and moves the generation by two.
export const MOVE_GENERATION = "UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1; UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;";
export const marker = file => rows(file, 'SELECT state FROM person_search_state WHERE id=1')[0].state;
export const units = file => count(file, 'person_search_term') + count(file, 'person_search_sort');
export const rev = (file, id) => Number(rows(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=${q(id)}),0) r`)[0].r);
export const addAlias = (file, id, value) => Store.writeRecordEvidence({DB: d1Standin(file)}, {at: '2026-12-22T10:00:00.000Z', personId: id, expectedRevision: rev(file, id), records: [{recordId: id, source: id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd', externalIds: [], aliases: [{value, source: 'tmdb', type: 'credit', observedAt: AT}], credits: []}]});

export async function legacyWorld() {
  const file = world();
  await seedPerson(file, Y, ['Yolkin Test']);
  await seedPerson(file, H, ['Hong Gil-dong']);
  await seedPerson(file, NONE, []);
  await seedPerson(file, P6, ['Ann Example', 'Anna Exemplar']);
  await seedPerson(file, P7, ['Clint Eastwood']);
  ownerName(file, P7, 'Клинт Иствуд');
  return file;
}
export const staged = async () => { const file = await legacyWorld(); exec(file, STAGED); canonize(file); return file; };
export const copy = file => { const target = file.replace(/\.sqlite$/, '-c' + Math.random().toString(36).slice(2) + '.sqlite'); fs.copyFileSync(file, target); return target; };
export const pinsOf = async env => (await run(env, {})).body.expect;
export const write = async (env, extra) => ({confirmGo: true, requestId: 'request-000001', ...(await pinsOf(env)), ...extra});
export const applyAll = async (env, extra = {}) => {
  let after = '', calls = 0;
  for (;;) {
    const out = await run(env, await write(env, {mode: 'apply', after, limit: 2, ...extra}));
    assert.equal(out.status, 200, JSON.stringify(out.body));
    calls += 1;
    if (out.body.reachedEnd) return calls;
    after = out.body.next;
  }
};
export const fullPass = async (env, extra = {}, deps) => {
  let out = await run(env, {mode: 'parity', limit: 2, ...extra}, deps), calls = 1;
  while (out.status === 200 && !out.body.complete && calls < 200) { out = await run(env, {mode: 'parity', passId: out.body.passId, limit: 2, ...extra}, deps); calls += 1; }
  return {...out, calls};
};
export const open = async (env, passId, deps, extra = {}) => run(env, await write(env, {mode: 'open_marker', passId, ...extra}), deps);
export const reader = (file, text) => personSearchResponse({DB: d1Standin(file)}, {q: text}, {requireCanonical: true});

export const base = await staged();
