// The reservation fence contract (AIR-599) as the canonical and Ratings writers consume it: the Stage C rows form over `personal_diary_identity`. `letterboxd-owner-race-d1.mjs` pins `LetterboxdFacts.reservationGuard` to this text.
export const RESERVATION_SQL = "(EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='open' AND generation=flip_generation) AND EXISTS (SELECT 1 FROM personal_diary_identity WHERE reservation_check_id=?))";
export const guardOf = checkId => ({sql: RESERVATION_SQL, params: [checkId]});
// Stage C recorded open (a flip already recorded on the database is left as it is).
export const OPEN_C_SQL = "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('C','open',1,1,'2026-11-25T10:00:00.000Z') ON CONFLICT(stage) DO NOTHING;";
// The one reservation of the fixture's check row, replacing whatever held it before.
export const reserveSql = (checkId, now = '2026-11-25T10:00:00.000Z') => OPEN_C_SQL + "DELETE FROM personal_diary_identity WHERE lid='ResFix1';"
  + "INSERT INTO personal_diary_identity (lid,reason,class,attempts,streak,queued_at,reservation_check_id,reservation_until,rev,updated_at) VALUES ('ResFix1','linking','intent',0,0,'" + now + "','" + checkId + "','" + now + "',1,'" + now + "');";
export const releaseSql = "DELETE FROM personal_diary_identity WHERE lid='ResFix1';";
// A D1 harness whose Diary check queue is the Stage C rows (AIR-1039: the reservation exists only there): the route the bundle
// wires is bound for the imported Ratings store. The caller records Stage C open on each database with OPEN_C_SQL.
export async function installStageC(){
 globalThis.PersonalGuards = await import('../src/personal-guards.js');
 globalThis.PersonalStageC = await import('../src/personal-stage-c-route.js');
}
// The empty complete import manifest of a Stage C database: after the flip it is a row of `personal_documents_manifest`, not a document.
export const EMPTY_MANIFEST_SQL = "INSERT OR IGNORE INTO personal_documents_manifest (manifest_id,schema_version,complete,document_count,inventory_sha256,created_at,rev) VALUES ('documents-manifest',1,1,0,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-11-26T10:00:00.000Z',1);";
// Seed and read an admission document of a Stage C database through the Ratings store itself (after the flip it is rows).
export async function seedAdmissionDoc(file, key, value){
 const RatingsD1 = await import('../src/ratings-d1.js'), {d1Standin} = await import('./d1-standin.mjs');
 const env = {DB: d1Standin(file)};
 await RatingsD1.casOwned(env, key, {}, () => structuredClone(value), {admission: true});
}
export async function readAdmissionDoc(file, key){
 const RatingsD1 = await import('../src/ratings-d1.js'), {d1Standin} = await import('./d1-standin.mjs');
 return (await RatingsD1.readOwned({DB: d1Standin(file)}, key, {admission: true})).value ?? null;
}
