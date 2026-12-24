// AIR-1059 / ADR 0034 amendment point 6: the production R2 snapshot after the Discovery archive cutover. The exporter (scripts/r2-snapshot-export.mjs) stays R2-only;
// this entry point adds the one D1 read it needs, the archive head revision at the opening and the closing of the cut. One fixed SELECT, never a write.
// Running it against production is a separately approved operation.
//   D1_DATABASE_ID=… node scripts/r2-snapshot-export-archive-head.mjs --output /absolute/private/snapshot [--concurrency 1..16]
// Credentials: R2_SNAPSHOT_* and D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN from the environment only.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ExportError} from './migration-export.mjs';
import {NoGo,STATUS_NO_GO,exportProductionSnapshot,parseConcurrency,readCredentials} from './r2-snapshot-export.mjs';
import {createHttpD1Env} from './events-d1-http-env.mjs';

const HEAD_SQL='SELECT archive_head_state AS state, archive_manifest_id AS manifestId, archive_revision AS revision FROM discovery_authority WHERE id=1';
export function archiveHeadReader(env=process.env,{fetchImpl=fetch}={}){
 let http;
 try{http=createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:env.D1_BACKFILL_ACCOUNT_ID,apiToken:env.D1_BACKFILL_API_TOKEN,databaseId:env.D1_DATABASE_ID,fetchImpl,retries:2});}
 catch{throw new ExportError('configuration','D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN and D1_DATABASE_ID are required in the environment');}
 return async()=>{
  let row;try{row=await http.env.DB.prepare(HEAD_SQL).first();}
  catch{throw new ExportError('network','The Discovery archive head could not be read');}
  if(!row)throw new ExportError('integrity','The Discovery archive head row is missing');
  return {state:row.state,manifestId:row.manifestId??null,revision:Number(row.revision)};
 };
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),value=flag=>{const index=args.indexOf(flag);return index<0?null:args[index+1];};
 const directory=value('--output');
 if(!directory||!path.isAbsolute(directory)){console.error('Usage: node scripts/r2-snapshot-export-archive-head.mjs --output /absolute/private/directory [--concurrency 1..16]');process.exitCode=2;}
 else try{
  console.log(JSON.stringify(await exportProductionSnapshot({directory,credentials:readCredentials(process.env),concurrency:parseConcurrency(value('--concurrency')),readArchiveHead:archiveHeadReader(process.env)})));
 }catch(error){
  if(error instanceof NoGo){console.log(JSON.stringify({status:STATUS_NO_GO,noGoReasons:error.reasons,details:error.details}));process.exitCode=3;}
  else if(error instanceof ExportError){console.error(error.kind+': '+error.message);process.exitCode=error.kind==='configuration'?2:1;}
  else{console.error('Export failed');process.exitCode=1;}
 }
}
