// AIR-982 S2: the offline parity oracle of the derived Person search index. For every Person that holds a stored unit it rebuilds the expected unit from the AUTHORITY (the stored name image read through the current
// membership, the pure builder of src/domain/person-search-index.js) and compares it row for row; a unit stored for a Person with no member record is an orphan. This is the proof the writers use; the S3 reconciler
// will carry the same comparison. Offline scratch sqlite only.
import {many} from '../../src/film-person-authority.js';
import {buildPersonSearchRows} from '../../src/domain/person-search-index.js';
import {personSearchInputsOf, readPersonSearchWorld} from '../../src/person-search-index-writer.js';

const key = row => [row.kind, row.term, Number(row.name_id ?? row.nameId), Number(row.src_mask ?? row.srcMask)].join('\u0000');

export async function parityReport(db) {
  const stored = await many(db, 'SELECT kind,term,person_id,name_id,src_mask FROM person_search_term ORDER BY person_id,kind,term,name_id');
  const sorts = await many(db, 'SELECT person_id,sort_key,unnamed,indexed_partial FROM person_search_sort');
  const ids = [...new Set([...stored.map(row => row.person_id), ...sorts.map(row => row.person_id)])].sort();
  const world = ids.length ? await readPersonSearchWorld(db, ids) : null;
  const report = {units: new Set(ids), wrong: [], orphans: [], terms: stored.length};
  for (const id of ids) {
    const image = world.imageOf(id);
    if (!image.members.length) { report.orphans.push(id); continue; }
    const want = buildPersonSearchRows(personSearchInputsOf(image));
    const have = stored.filter(row => row.person_id === id);
    const sort = sorts.find(row => row.person_id === id);
    const same = have.length === want.terms.length && JSON.stringify(have.map(key).sort()) === JSON.stringify(want.terms.map(key).sort())
      && !!sort && sort.sort_key === want.sort.sortKey && Number(sort.unnamed) === want.sort.unnamed && Number(sort.indexed_partial) === want.sort.indexedPartial;
    if (!same) report.wrong.push(id);
  }
  return report;
}
