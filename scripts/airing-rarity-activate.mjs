// AIR-1275 / ADR 0322 phase 6: the ONE-OFF activation of the rare notifications: it sets film_airing_rarity_state.activated_at once. NOT RUN. Dry run (one read) unless --apply with its --confirm.
// Never run by a deploy or a schedule; a production run is a separate owner operation approval (docs/runbooks/airing-rarity-activation.md). It writes nothing else: no notification, no setting.
//   node scripts/airing-rarity-activate.mjs                                                        dry run: state and readiness
//   node scripts/airing-rarity-activate.mjs --apply --confirm activate-airing-rarity-notifications
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (the existing D1 operator variables).
import {pathToFileURL} from 'node:url';
import {createD1Adapter,renderSql} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';
import {fillBinding} from './airing-rarity-fill.mjs';
import {rarityTablesPresent,readRarityReliability} from '../src/airing-rarity.js';

export const CONFIRMATION='activate-airing-rarity-notifications';
const STATE_SQL='SELECT fill_completed_at,activated_at,repair_run FROM film_airing_rarity_state WHERE id=1';
// Set once: a repeat never moves the moment, so it can never announce older episodes or silence newer ones.
const ACTIVATE_SQL='UPDATE film_airing_rarity_state SET activated_at=? WHERE id=1 AND activated_at IS NULL AND fill_completed_at IS NOT NULL AND repair_run IS NULL';

export async function activate(adapter,{apply=false,clock=()=>Date.now()}={}){
 const db=fillBinding(adapter),nowMs=clock();
 if(!(await rarityTablesPresent(db)))return {outcome:'schema_absent'};
 const state=(await adapter.all(STATE_SQL,[]))[0]??null;
 const {reliable,reason,coveredDays}=await readRarityReliability(db,{nowMs});
 const report={activatedAt:state?.activated_at??null,readiness:{reliable,reason,coveredDays:coveredDays??null}};
 if(state?.activated_at)return {...report,outcome:'already_active'};
 // ADR 0322: the projection must give answers before notifications start from it.
 if(!reliable)return {...report,outcome:'not_ready'};
 if(!apply)return {...report,outcome:'ready'};
 const activatedAt=new Date(nowMs).toISOString();
 await adapter.run(renderSql(ACTIVATE_SQL,[activatedAt]),[]);
 const stored=(await adapter.all(STATE_SQL,[]))[0]?.activated_at??null;
 return {...report,activatedAt:stored,outcome:stored===activatedAt?'activated':'not_activated'};
}

export function parseArgs(argv){
 if(!argv.length)return {apply:false};
 if(argv.length===3&&argv[0]==='--apply'&&argv[1]==='--confirm'&&argv[2]===CONFIRMATION)return {apply:true};
 throw new Error('usage');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 const report=await activate(adapter,options);
 console.log(JSON.stringify(report,null,1));
 if(options.apply&&!['activated','already_active'].includes(report.outcome))process.exitCode=1;
}
