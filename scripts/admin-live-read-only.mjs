// The guard of the Admin read measurements and comparisons: every statement that is not a SELECT or a WITH…SELECT is refused before it is sent.
const READ=/^\s*(SELECT\b|WITH\b(?![\s\S]*\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|ATTACH|PRAGMA|CREATE)\b))/i;
export function readOnly(env){
 return {DB:{prepare(sql){if(!READ.test(sql))throw new Error('write refused');return env.DB.prepare(sql);},batch:statements=>env.DB.batch(statements)}};
}
