// AIR-1311: the owner's real shapes of the Russian-name rule and of one TMDB id on two People. Offline scratch sqlite only.
import {exec, reindex, q, rev, writeEnv, AT} from './person-search-fixture.mjs';
import {duplicatesWorld} from './person-duplicates-fixture.mjs';
import * as Store from '../../src/canonical-person-store.js';

export const lb = slug => 'person:actor/' + slug, tm = id => 'person:tmdb_actor/' + id;
// [Letterboxd slug, Latin name, AI Russian name, TMDB id, TMDB original_name, TMDB Russian spellings, film]
export const MERGED = [
  ['shido-nakamura-1', 'Shido Nakamura', 'Сидо Накамура', 72202, '中村獅童', ['Сидо Накамура', 'Шидо Накамура']],
  ['tsunehiko-kamijo', 'Tsunehiko Kamijo', 'Цунехико Камидзё', 20334, '上條恒彦', ['Цунэхико Камидзё', 'Цунэхико Камиджё']],
  ['veronica-ngo', 'Veronica Ngo', 'Вероника Нго', 91378, 'Ngô Thanh Vân', ['Вероника Нго']],
  ['lee-el', 'Lee El', 'Ли Эль', 1257661, '이엘', ['Ли Эль']],
];
// refused: a third namesake on the Film, shown or only a stored alias, or on a later Film the two share; another role; two Letterboxd candidates; declared different
export const REFUSED = [
  ['third', 'Aa Third', 'Олег Третий', 501, '甲', ['Олег Третий']],
  ['later', 'Aa Later', 'Юрий Поздний', 506, '己', ['Юрий Поздний']],
  ['hidden', 'Aa Hidden', 'Яков Скрытый', 505, '戊', ['Яков Скрытый']],
  ['role', 'Aa Role', 'Иван Ролев', 502, '乙', ['Иван Ролев']],
  ['pair', 'Aa Two', 'Петр Двоев', 503, '丙', ['Петр Двоев']],
  ['dismissed', 'Aa Dismissed', 'Анна Иная', 504, '丁', ['Анна Иная']],
];
const film = slug => 'film:' + slug;
const people = [], films = [];
for (const [slug, latin, , id, , spellings] of [...MERGED, ...REFUSED]) {
  films.push([film(slug), slug]);
  people.push([lb(slug), latin, 'actor', film(slug)], [tm(id), spellings, slug === 'role' ? 'director' : 'actor', film(slug)]);
}
// a third holder of the name on the Film, as a director; a second Letterboxd candidate
people.push([tm(900), 'Олег Третий', 'director', film('third')], [lb('hidden-third'), ['Zz Hidden', 'Яков Скрытый'], 'director', film('hidden')], [lb('pair-again'), 'Petr Again', 'actor', film('pair')]);
// the two of «later» also share a second Film, as directors, where a third holder of the name is credited
films.push([film('z-second'), 'z-second']);
people.push([lb('later-third'), ['Zz Later', 'Юрий Поздний'], 'actor', film('z-second')]);
const SHARED = [[lb('later'), film('z-second'), 'director', 7], [tm(506), film('z-second'), 'director', 8]];
// one TMDB id on two People: the Letterboxd record claims it, the TMDB record was admitted by a credit write without a key row; no shared name. The second pair is outside the programme.
export const CLAIMS = [[lb('lee-jun-hyuk'), 'Lee Jun-hyuk', tm(1254630), 'Ли Джун Хёк', 'claim-in'], [lb('far-away'), 'Far Away', tm(777), 'Далеко', 'claim-out']];
for (const [a, latin, b, russian, slug] of CLAIMS) {
  films.push([film(slug), slug]);
  people.push([a, latin, 'actor', film(slug)], [b, russian, 'actor', film(slug)]);
}

export async function russianNameWorld() {
  const file = await duplicatesWorld({films, people, credits: SHARED, published: [...MERGED, ...REFUSED].map(item => item[0]).concat('claim-in')});
  const ai = value => JSON.stringify({validated: true, kind: 'ru_translation', model: 'm', promptVersion: 'p', inputDigest: 'd', acceptedValue: value});
  const names = [...MERGED, ...REFUSED].map(([slug, , russian]) => [lb(slug), russian]).concat([[lb('pair-again'), 'Петр Двоев']]);
  exec(file, names.map(([id, value]) => `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(id)},'ai',${q(value)},'1',${q(ai(value))},'r',${q(AT)},${q(AT)});`).join(''));
  exec(file, [...MERGED, ...REFUSED].map(([, , , id, original]) => `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(tm(id))},${q(tm(id))},'original_name',${q(original)},'tmdb','credit',${q(AT)});`).join(''));
  for (const [a, , b] of CLAIMS) {
    const id = b.split('/')[1];
    exec(file, `DELETE FROM person_key_claim WHERE person_id=${q(b)};`);
    await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: a, expectedRevision: rev(file, a), records: [{recordId: a, source: 'letterboxd', externalIds: [{scheme: 'tmdb_person', value: id, trusted: true, source: 'tmdb', obtained: 'bridge', observedAt: AT}]}]});
    // as in production: the TMDB record admitted by a credit write has no key row of its own
    exec(file, `DELETE FROM person_record_external_id WHERE record_id=${q(b)};`);
  }
  exec(file, `INSERT INTO person_duplicate_dismissal VALUES (${q(lb('dismissed'))},${q(tm(504))},${q(AT)});`);
  await reindex(file, people.map(([id]) => id));
  return file;
}

