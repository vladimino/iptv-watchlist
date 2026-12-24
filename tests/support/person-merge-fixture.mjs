// AIR-982 S6b: the MERGE EVIDENCE fixture of the owner merge and undo tests (the S6a fixture had no merge evidence and had to simulate a merge). Real migration chain, real writers (`mergePersons`, `splitPerson`, the owner-review
// writer, the receipted owner command), offline scratch sqlite only. It also carries the ordered flows of ADR 0270 decision 7 exactly as the later Admin route will run them (S6b-2 wires them; here they are test helpers over the real writers):
//   ownerMerge  preview -> (1) the owner `same` evidence through the owner-review writer -> (2) register the stored `merge` decision -> (3) the receipted `mergePersons`
//   ownerUndo   preview -> (1) revoke the `same` links -> (2) register the undo decision (recordIds from the ledger, restored revisions pinned) -> (3) the receipted `splitPerson` with `reverts`
//
// Persons (three humans' worth of records, every kind of evidence the lossless contract names):
//   A  `person:tmdb_actor/500` + `person:tmdb_director/500`  trusted native keys, a BRIDGE row (imdb_nm) on the director record, an owner name, an alias, a portrait, credits in films F1 and F2, an AI localization source with a one-record scope
//   B  `person:actor/ann-alpha`                              a Letterboxd native key, an alias, a CONFLICTING (rejected) bridge row, a portrait, a credit in F2 and F3, a name-fact source
//   C  `person:role/ann-three`                               no native key, an alias, one credit in F3 (the third Person of a three-Person merge)
import {ownerWorld, exec, rows, rev, writeEnv, T} from './person-owner-fixture.mjs';
import {q, AT, films, credit, INDEX_DDL} from './person-search-fixture.mjs';
import * as Store from '../../src/canonical-person-store.js';
import * as Members from '../../src/canonical-person-membership.js';
import * as Preview from '../../src/canonical-person-owner-preview.js';
import {d1Standin} from '../d1-standin.mjs';
import {fenced} from '../../src/canonical-mutations.js';
import {readPersonSearchWorld, planPersonSearchUnit} from '../../src/person-search-index-writer.js';
import {recordOwnerSameLinks, revokeOwnerDecision} from '../../src/owner-review-d1.js';
import {registerOwnerDecision, applyRegisteredDecision} from '../../src/canonical-person-owner-editor.js';

export {exec, rows, rev, writeEnv, T, q, AT};
export const A1 = 'person:tmdb_actor/500', A2 = 'person:tmdb_director/500', B1 = 'person:actor/ann-alpha', C1 = 'person:role/ann-three';
export const F1 = 'film:merge-1', F2 = 'film:merge-2', F3 = 'film:merge-3';
export const IMDB_A = 'nm0000500', IMDB_B = 'nm0000501';
const obs = (scheme, value, source, extra = {}) => ({scheme, value, trusted: true, source, obtained: 'credit', observedAt: AT, ...extra});

export async function mergeWorld({index = false} = {}) {
  const file = await ownerWorld({index});
  films(file, [F1, F2, F3]);
  exec(file, [A1, A2, B1, C1].map(id => `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(AT)});`).join('\n'));
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: A1, expectedRevision: rev(file, A1), records: [
    {recordId: A1, source: 'tmdb', externalIds: [obs('tmdb_person', '500', 'tmdb')], aliases: [{value: 'Ann Alpha', source: 'tmdb', type: 'credit', observedAt: AT}]},
    {recordId: A2, source: 'tmdb', externalIds: [obs('tmdb_person', '500', 'tmdb'), obs('imdb_nm', IMDB_A, 'tmdb', {obtained: 'external_ids'})], aliases: [{value: 'A. Alpha', source: 'tmdb', type: 'credit', observedAt: AT}]},
  ]});
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: B1, expectedRevision: rev(file, B1), records: [
    {recordId: B1, source: 'letterboxd', externalIds: [obs('letterboxd_person', 'ann-alpha', 'letterboxd'), obs('imdb_nm', IMDB_B, 'letterboxd', {obtained: 'bridge'})], aliases: [{value: 'Анна Альфа', source: 'letterboxd', type: 'credit', observedAt: AT}]},
  ]});
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: C1, expectedRevision: rev(file, C1), records: [
    {recordId: C1, source: 'role', externalIds: [], aliases: [{value: 'Ann Three', source: 'role', type: 'credit', observedAt: AT}]},
  ]});
  // a rejected (conflicting) bridge row of B, an owner name for A, credits across films, portraits, and name-fact sources
  await Members.rejectKeyRow(writeEnv(file), {scheme: 'imdb_nm', value: IMDB_B, recordId: B1, source: 'owner', observedAt: T, expectedRevisions: {[B1]: rev(file, B1)}, at: AT});
  exec(file, `
    INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES (${q(A1)},'localization','reviewed','owner','Анна Альфа (владелец)','owner',${q(AT)});
    ${credit(A1, A1, F1, 'actor')}${credit(A1, A2, F1, 'director', 1)}${credit(A1, A1, F2, 'actor', 2)}${credit(B1, B1, F2, 'actor', 3)}${credit(B1, B1, F3, 'actor', 4)}${credit(C1, C1, F3, 'director', 5)}
    INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(A1)},'ai','Анна Альфа','v1',${q(JSON.stringify({scope: [A1]}))},'req-a','${AT}','${AT}');
    INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(B1)},'ai','Анна','v1',${q(JSON.stringify({scope: [B1]}))},'req-b','${AT}','${AT}');
    INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,source_file,license,license_url,attribution,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(A1)},${q(A1)},'tmdb','present','/a.jpg','a.jpg','CC0',NULL,NULL,'v1',NULL,'p-a','${AT}','${AT}');
    INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,source_file,license,license_url,attribution,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(B1)},${q(B1)},'wikidata','present','/b.jpg','b.jpg','CC-BY','https://example.test/l','B','v1',NULL,'p-b','${AT}','${AT}');
  `);
  exec(file, `UPDATE canonical_revision SET revision=revision WHERE 0;`);
  if (index) await reindexAll(file);
  return file;
}
// The units of the corpus, built by the PRODUCTION builder (the S2 seam), so the baseline is what the writers themselves would have stored.
async function reindexAll(file) {
  const db = d1Standin(file);
  const ids = rows(file, 'SELECT DISTINCT person_id FROM person_record ORDER BY person_id').map(row => row.person_id);
  const world = await readPersonSearchWorld(db, ids);
  for (const id of ids) {
    const unit = planPersonSearchUnit(world.imageOf(id), fenced.assertSql);
    await db.batch(unit.statements.map(([sql, params]) => db.prepare(sql).bind(...params)));
  }
}

// Every table the lossless contract names, as record-level content: keyed by record, never by a revision or a time. `holder` rows say where each record lives; everything else must be byte-equal across a merge-and-undo.
export function content(file) {
  const dump = sql => JSON.stringify(rows(file, sql));
  return {
    holders: dump('SELECT record_id,person_id FROM person_record ORDER BY record_id'),
    persons: dump('SELECT id,role_id FROM person ORDER BY id'),
    aliases: dump('SELECT record_id,person_id,kind,value,source,type FROM person_record_alias ORDER BY record_id,kind,value,source'),
    keys: dump('SELECT record_id,person_id,scheme,value,trusted,conflicting,obtained,provenance_json FROM person_record_external_id ORDER BY record_id,scheme,value'),
    credits: dump('SELECT film_id,record_id,person_id,role,source,source_ordinal FROM film_person_credit_record ORDER BY film_id,record_id,role,source_ordinal'),
    portraits: dump('SELECT record_id,person_id,source,status,reference,license FROM person_portrait_source ORDER BY record_id,source'),
    dimensions: dump('SELECT person_id,dimension,status,source,value,authority FROM person_dimension ORDER BY person_id,dimension'),
    sources: dump('SELECT person_id,source,value,provenance_json FROM person_localization_source ORDER BY person_id,source'),
    redirects: dump('SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id'),
    claims: dump('SELECT scheme,value,person_id FROM person_key_claim ORDER BY scheme,value'),
    units: rows(file, "SELECT name FROM sqlite_master WHERE name='person_search_term'").length ? dump('SELECT kind,term,person_id,name_id,src_mask FROM person_search_term ORDER BY person_id,kind,term,name_id') + dump('SELECT sort_key,person_id FROM person_search_sort ORDER BY person_id') : '',
  };
}

const personEntry = (file, sourceKey) => rows(file, `SELECT payload_json FROM owner_review_entry WHERE kind='person' AND source_key=${q(sourceKey)}`)[0];
export const decisionsOf = file => rows(file, "SELECT source_key,payload_json FROM owner_review_entry WHERE kind='person' ORDER BY source_key").flatMap(row => (JSON.parse(row.payload_json).decisions ?? []).map(item => ({sourceKey: row.source_key, ...item})));
export const linksOf = file => rows(file, "SELECT source_key,payload_json FROM owner_review_entry WHERE kind='person' ORDER BY source_key").flatMap(row => (JSON.parse(row.payload_json).roleLinks ?? []).map(link => ({from: row.source_key, ...link})));

// The ordered flows. Each step is exposed so the tests can stop between steps (evidence written but the merge refused, a revoke done but the revert refused).
export async function mergeSteps(file, personIds, {at = T, env = writeEnv(file)} = {}) {
  const revisions = Object.fromEntries(personIds.map(id => [id, rev(file, id)]));
  const preview = await Preview.previewOwnerCommand(env, {action: 'merge', personIds, revisions});
  const decision = {id: preview.commandId, action: 'merge', survivorId: preview.effects.survivor, personIds: [...personIds].sort(), revisions, at, previewDigest: preview.digest};
  return {
    env, preview, decision,
    evidence: () => recordOwnerSameLinks(env, {decisionId: decision.id, links: preview.effects.evidence.links, at}),
    register: () => registerOwnerDecision(env, {sourceKey: decision.survivorId, decision, createEntry: true}),
    apply: () => applyRegisteredDecision(env, {decisionId: decision.id, now: () => at}),
  };
}
export async function ownerMerge(file, personIds, options) {
  const steps = await mergeSteps(file, personIds, options);
  const evidence = await steps.evidence();
  if (!evidence.ok) throw new Error('evidence ' + evidence.reason);
  await steps.register();
  const applied = await steps.apply();
  return {...steps, evidenceResult: evidence, applied, mergeId: 'owner:' + steps.decision.id};
}
export async function undoSteps(file, {personId, mergeId, at = T, env = writeEnv(file)}) {
  const preview = await Preview.previewOwnerCommand(env, {action: 'undo', personId, revision: rev(file, personId), mergeId});
  const pinned = Object.fromEntries(preview.effects.restored.map(item => [item.personId, item.revisionBefore]));
  const decision = {id: preview.commandId, action: 'detach', personId, revision: rev(file, personId), recordIds: preview.effects.movedRecords, reverts: mergeId, revisions: pinned, at, previewDigest: preview.digest};
  const mergeDecisionId = mergeId.startsWith('owner:') ? mergeId.slice(6) : null;
  return {
    env, preview, decision,
    revoke: () => revokeOwnerDecision(env, {decisionId: mergeDecisionId, at}),
    register: () => registerOwnerDecision(env, {sourceKey: personId, decision, createEntry: true}),
    apply: () => applyRegisteredDecision(env, {decisionId: decision.id, now: () => at}),
  };
}
export async function ownerUndo(file, args) {
  const steps = await undoSteps(file, args);
  const revoked = await steps.revoke();
  if (!revoked.ok) throw new Error('revoke ' + revoked.reason);
  await steps.register();
  const applied = await steps.apply();
  return {...steps, revoked, applied};
}
export {personEntry, INDEX_DDL};
