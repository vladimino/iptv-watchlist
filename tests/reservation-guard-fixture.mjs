// The reservation fence contract (AIR-599) as the canonical and Ratings writers consume it: the Stage C rows form over `personal_diary_identity`. `letterboxd-owner-race-d1.mjs` pins `LetterboxdFacts.reservationGuard` to this text.
export const RESERVATION_SQL = "(EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='open' AND generation=flip_generation) AND EXISTS (SELECT 1 FROM personal_diary_identity WHERE reservation_check_id=?))";
export const guardOf = checkId => ({sql: RESERVATION_SQL, params: [checkId]});
// Stages A, B and C recorded open (a flip already recorded on the database is left as it is).
export const OPEN_C_SQL = "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-11-25T10:00:00.000Z'),('B','open',1,1,'2026-11-25T10:00:00.000Z'),('C','open',1,1,'2026-11-25T10:00:00.000Z') ON CONFLICT(stage) DO NOTHING;";
// The one reservation of the fixture's check row, replacing whatever held it before.
export const reserveSql = (checkId, now = '2026-11-25T10:00:00.000Z') => OPEN_C_SQL + "DELETE FROM personal_diary_identity WHERE lid='ResFix1';"
  + "INSERT INTO personal_diary_identity (lid,reason,class,attempts,streak,queued_at,reservation_check_id,reservation_until,rev,updated_at) VALUES ('ResFix1','linking','intent',0,0,'" + now + "','" + checkId + "','" + now + "',1,'" + now + "');";
export const releaseSql = "DELETE FROM personal_diary_identity WHERE lid='ResFix1';";
// A D1 harness whose Diary check queue is the Stage C rows (AIR-1039: the reservation exists only there): the route the bundle
// wires is bound for the imported Ratings store. The caller records Stage C open on each database with OPEN_C_SQL.
export async function installStageC(){
 globalThis.PersonalGuards = await import('../src/personal-guards.js');
 globalThis.PersonalStageC = await import('../src/personal-stage-c-route.js');
 globalThis.PersonalStageB = await import('../src/personal-stage-b-route.js');
 globalThis.PersonalStageA = await import('../src/personal-stage-a-route.js');
 globalThis.PersonalFacts = await import('../src/personal-facts.js');
 globalThis.PersonalControl = await import('../src/personal-control.js');
}
// The empty complete import manifest of a Stage C database: after the flip it is a row of `personal_documents_manifest`, not a document.
export const EMPTY_MANIFEST_SQL = "INSERT OR IGNORE INTO personal_documents_manifest (manifest_id,schema_version,complete,document_count,inventory_sha256,created_at,rev) VALUES ('documents-manifest',1,1,0,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-11-26T10:00:00.000Z',1);";
// Seed and read an admission document of a Stage C database through the Ratings store itself (after the flip it is rows). Seeding is a whole-document write: a rated
// candidate that the new value no longer holds starts its archive again (the store never deletes one); otherwise the store's own row revisions move, as for any writer.
// `revision` sets the archive revision of a fresh seed only.
const RATED_KEY = /^letterboxd\/imports\/([0-9a-f]{64})\/rated-candidates\.json$/;
export async function seedAdmissionDoc(file, key, value){
 const RatingsD1 = await import('../src/ratings-d1.js'), {d1Standin} = await import('./d1-standin.mjs');
 const env = {DB: d1Standin(file)}, sha = RATED_KEY.exec(key)?.[1];
 let fresh = false;
 if (sha) {
  const held = env.DB.sql(`SELECT code FROM personal_rated_candidate WHERE archive_sha256='${sha}'`).map(row => row.code);
  fresh = !held.length || held.some(code => !Object.hasOwn(value.candidates, code));
  if (fresh) {env.DB.sql(`DELETE FROM personal_rated_candidate WHERE archive_sha256='${sha}'`); env.DB.sql(`DELETE FROM personal_rated_archive WHERE archive_sha256='${sha}'`);}
 }
 // The store writes the wide candidate columns only over an archive that exists, so a fresh seed opens the archive first.
 if (fresh) await RatingsD1.casOwned(env, key, {}, () => ({...structuredClone(value), candidates: {}}), {admission: true});
 const out = await RatingsD1.casOwned(env, key, {}, () => structuredClone(value), {admission: true});
 if (!out.owned) throw new Error('fixture seed was not owned: ' + key);
 if (fresh && Number.isInteger(value.revision)) env.DB.sql(`UPDATE personal_rated_archive SET revision=${value.revision} WHERE archive_sha256='${sha}'`);
}
export async function readAdmissionDoc(file, key){
 const RatingsD1 = await import('../src/ratings-d1.js'), {d1Standin} = await import('./d1-standin.mjs');
 return (await RatingsD1.readOwned({DB: d1Standin(file)}, key, {admission: true})).value ?? null;
}
// Remove every stored admission document of a Stage C database (the manifest stays).
export const CLEAR_ADMISSION_DOCS_SQL = 'DELETE FROM personal_rated_candidate;DELETE FROM personal_rated_archive;DELETE FROM personal_import_chunk_candidates;';
export const CLEAR_DIARY_IDENTITY_SQL = 'DELETE FROM personal_diary_identity;DELETE FROM personal_diary_backlog;';
// The write statements of the two row families a race test hooks.
export const RATED_WRITE = /^\s*(INSERT INTO|UPDATE|DELETE FROM) personal_rated_candidate\b/i;
export const DIARY_WRITE = /^\s*(INSERT INTO|UPDATE|DELETE FROM) personal_diary_(identity|backlog)\b/i;
