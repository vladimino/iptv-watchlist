// AIR-1023: how many programme Films and People the live `localization-conflict` queue of ADR 0273 adds over today's, for the owner's decision before S2. READ-ONLY: every statement that is not a SELECT or a
// WITH…SELECT is refused before it is sent. It runs the reader of src/admin-live-reader.js against a D1 database over the HTTP query API and prints counts only (no ids, no names).
//   CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… D1_DATABASE_ID=… node scripts/admin-live-conflict-count.mjs
import './admin-live-domain.mjs';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {countAdminLiveConflictAdditions} from '../src/admin-live-reader.js';

const READ=/^\s*(SELECT\b|WITH\b(?![\s\S]*\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|ATTACH|PRAGMA|CREATE)\b))/i;
export function readOnly(env){
 return {DB:{prepare(sql){if(!READ.test(sql))throw new Error('write refused');return env.DB.prepare(sql);},batch:statements=>env.DB.batch(statements)}};
}
if(process.argv[1]?.endsWith('admin-live-conflict-count.mjs')){
 const {env}=createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:process.env.CLOUDFLARE_ACCOUNT_ID,apiToken:process.env.CLOUDFLARE_API_TOKEN,databaseId:process.env.D1_DATABASE_ID,retries:2});
 console.log(JSON.stringify(await countAdminLiveConflictAdditions(readOnly(env))));
}
