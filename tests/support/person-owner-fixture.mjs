// AIR-982 S6a: the shared fixture of the owner command tests (preview, confirmation, name writes, the Admin route and the rendered UI): the REAL migration chain, the real writers and readers, an OPEN owner-review authority
// (mode d1, no entry: the editor creates its own), the receipt baseline the owner commands settle against, and a small corpus. Offline scratch sqlite only: no Cloudflare, no provider, no network.
//
//   H   the Person of three records: the TMDB actor and director records of one native key (190) and the Letterboxd record `person:actor/clint-eastwood`; an owner-visible name; a BRIDGE row (imdb_nm) on the director
//       record that the owner can reject and reverse; the Letterboxd record carries its own native key and is the record a detach can separate on its own.
//   S   a single-record Person (nothing to detach), `Y` another Person (a second holder for the shared key).
import {world, seedPerson, exec, rows, rev, writeEnv, AT, INDEX_DDL, q} from './person-search-fixture.mjs';
import * as Store from '../../src/canonical-person-store.js';

export {exec, rows, rev, writeEnv, AT};
export const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/clint-eastwood', S = 'person:tmdb_actor/300', Y = 'person:tmdb_actor/191';
export const IMDB = 'nm0000142';
export const T = '2026-12-22T09:00:00.000Z';
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE = "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:01.000Z');";
const bridge = {scheme: 'imdb_nm', value: IMDB, trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT};

// {index: true} also applies the staged term index (the writers then maintain units); {canonical: false} keeps the legacy authority mode (the editor must refuse).
export async function ownerWorld({index = false, canonical = true} = {}) {
  const file = world();
  exec(file, BASELINE);
  await seedPerson(file, TA, ['Clint Eastwood']);
  exec(file, [TD, LA].map(id => `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(AT)});`).join('\n'));
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: TA, expectedRevision: rev(file, TA), records: [
    {recordId: TA, source: 'tmdb', externalIds: [bridge], aliases: []},
    {recordId: TD, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}, bridge], aliases: [{value: 'Clint Eastwood', source: 'tmdb', type: 'credit', observedAt: AT}]},
    {recordId: LA, source: 'letterboxd', externalIds: [{scheme: 'letterboxd_person', value: 'clint-eastwood', trusted: true, source: 'letterboxd', obtained: 'credit', observedAt: AT}], aliases: [{value: 'Clint Eastwood (LB)', source: 'letterboxd', type: 'credit', observedAt: AT}]},
  ]});
  await seedPerson(file, S, ['Solo Person']);
  await seedPerson(file, Y, ['Yolkin Test']);
  exec(file, "UPDATE owner_review_authority SET mode='d1',generation=5,writes='open' WHERE id=1;");
  if (canonical) exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
  if (index) exec(file, INDEX_DDL);
  return file;
}
