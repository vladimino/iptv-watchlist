// AIR-1311: the owner's real cases of the two merge rules of 2026-12-31 (contained name; no Film), and the cases that must stay with the owner, over the duplicates world. Offline scratch sqlite only.
import {duplicatesWorld} from './person-duplicates-fixture.mjs';
import {exec, reindex, q, AT} from './person-search-fixture.mjs';

const lb = slug => 'person:actor/' + slug, tm = id => 'person:tmdb_actor/' + id;
export const MAGGIE = [lb('maggie-cheung'), tm(1337)], VICKY = [lb('vicky-zhao-wei'), tm(1338)], LESLIE = [lb('leslie-cheung'), tm(69637)], PABLO = [lb('pablo-schreiber'), tm(23498)];
// refused: two candidates; another role; declared different; a substring of a word; one word; no Film beside two namesakes with Films; no Film beside another TMDB id
export const TWO = [lb('ann-lee'), tm(2001), tm(2002)], ROLE = [lb('tom-ford'), tm(2003)], DISMISSED = [lb('wong-kar'), tm(2004)], SUBSTRING = [lb('ann-poe'), tm(2005)], ONE_WORD = [lb('cher'), tm(2006)];
export const CROWD = [lb('sam-fox'), tm(2007), tm(2008)], IDS = [tm(2009), tm(2010)];

const PEOPLE = [
  [MAGGIE[0], 'Maggie Cheung', 'actor', 'film:hero'], [MAGGIE[1], 'Maggie Cheung Man-Yuk', 'actor', 'film:hero'],
  [VICKY[0], 'Vicky Zhao Wei', 'actor', 'film:redcliff'], [VICKY[1], 'Zhao Wei', 'actor', 'film:redcliff'],
  [LESLIE[0], 'Leslie Cheung', 'actor', 'film:1tlw'], [LESLIE[1], 'Leslie Cheung Kwok-wing', 'actor', 'film:1tlw'],
  [PABLO[0], 'Pablo Schreiber', 'actor', 'film:hero'], [PABLO[1], 'Pablo Schreiber', 'actor', 'film:hero'],
  [TWO[0], 'Ann Lee', 'actor', 'film:hero'], [TWO[1], 'Ann Lee Park', 'actor', 'film:hero'], [TWO[2], 'Ann Lee Kim', 'actor', 'film:hero'],
  [ROLE[0], 'Tom Ford', 'actor', 'film:hero'], [ROLE[1], 'Tom Ford Lewis', 'director', 'film:hero'],
  [DISMISSED[0], 'Wong Kar', 'actor', 'film:hero'], [DISMISSED[1], 'Wong Kar Wai', 'actor', 'film:hero'],
  [SUBSTRING[0], 'Ann Poe', 'actor', 'film:hero'], [SUBSTRING[1], 'Joann Poe Smith', 'actor', 'film:hero'],
  [ONE_WORD[0], 'Cher', 'actor', 'film:hero'], [ONE_WORD[1], 'Cher Bono', 'actor', 'film:hero'],
  [CROWD[0], 'Sam Fox', 'actor', 'film:hero'], [CROWD[1], 'Sam Fox', 'actor', 'film:hero'], [CROWD[2], 'Sam Fox', 'actor', 'film:redcliff'],
  [IDS[0], 'Kay Orr', 'actor', 'film:hero'], [IDS[1], 'Kay Orr', 'actor', 'film:redcliff'],
];
const ORIGINALS = [[MAGGIE[1], '張曼玉'], [VICKY[1], '赵薇'], [LESLIE[1], '張國榮']];
export const FILMLESS = [PABLO[0], CROWD[0], IDS[0]];

export async function twoRulesWorld() {
  // film:redcliff and film:1tlw are outside the programme: the shared Film need not be a programme Film
  const file = await duplicatesWorld({films: [['film:hero', 'Hero'], ['film:redcliff', 'Red Cliff'], ['film:1tlw', 'Temptress']], published: ['hero'], people: PEOPLE,
    // each TMDB side of the contained pairs is in the programme by another Film
    credits: [[VICKY[1], 'film:hero', 'actor', 90], [LESLIE[1], 'film:hero', 'actor', 91]]});
  exec(file, ORIGINALS.map(([id, value]) => `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(id)},${q(id)},'original_name',${q(value)},'tmdb','credit',${q(AT)});`).join(''));
  exec(file, `DELETE FROM film_person_credit_record WHERE record_id IN (${FILMLESS.map(q).join(',')});`);
  exec(file, `INSERT INTO person_duplicate_dismissal VALUES (${q(DISMISSED[0])},${q(DISMISSED[1])},${q(AT)});`);
  await reindex(file, PEOPLE.map(([id]) => id));
  return file;
}
