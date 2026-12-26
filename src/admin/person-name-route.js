// POST /api/admin/people/<id>/name-review: the owner commands on one canonical Person (the owner editor, merge and undo, and the registered
// owner decisions). The snapshot-bound name review of the programme record was removed with the Admin snapshot (ADR 0273 slice S9, ADR 0270
// decision 6); stored reviews stay as data. A GET of this path does not run.
const ADMIN_PERSON_NAME_MAX=8000;
function adminPersonNameId(pathname){
 const prefix='/api/admin/people/',suffix='/name-review';
 if(!pathname.startsWith(prefix)||!pathname.endsWith(suffix)||pathname.length<=prefix.length+suffix.length)return null;
 let id=pathname.slice(prefix.length,-suffix.length);
 try{id=decodeURIComponent(id);}catch{return null;}
 if(!id||id.length>ADMIN_ID_MAX)return null;
 return id;
}
async function adminPersonNameRoute(request,env,url){
 const personId=adminPersonNameId(url.pathname);
 if(!personId)return adminError('not_found',404);
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!==OWNER_PERSON_NAME_ACTION)return adminError('action_not_allowed',403);
 const type=(request.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
 if(type!=='application/json')return adminError('invalid_json',400);
 const length=request.headers.get('Content-Length');
 if(length!==null&&(!/^\d{1,6}$/.test(length)||Number(length)>ADMIN_PERSON_NAME_MAX))return adminError('body_too_large',413);
 let text;
 try{text=await request.text();}catch{return adminError('invalid_json',400);}
 if(text.length>ADMIN_PERSON_NAME_MAX)return adminError('body_too_large',413);
 let command;
 try{command=JSON.parse(text);}catch{return adminError('invalid_json',400);}
 if(!command||typeof command!=='object'||Array.isArray(command))return adminError('invalid_json',400);
 if(command.personId!==personId)return json({error:'person_mismatch'},400);
 // AIR-756: the same authenticated owner command can carry a canonical-Person owner decision (reject/reverse/detach). It is registered in the existing owner-review document and, on `apply`, executed by the existing receipted owner command
 // (a closed writer route answers `skipped`; nothing is written until that marker is open). No other route, page or authority.
 if(command.ownerDecision!==undefined)return await adminOwnerDecision(env,personId,command);
 // AIR-982 S6a: the canonical owner editor. `ownerPreview` is the pure no-write plan, `ownerConfirm` the digest-bound write. Both are scope-gated and canonical-mode only.
 if(command.ownerPreview!==undefined||command.ownerConfirm!==undefined||command.ownerLedger!==undefined)return await adminOwnerEditor(env,personId,command);
 // Any other body is the retired name review of the programme record: nothing is read or written.
 return json({error:'name_review_snapshot_retired',reason:'name_review_snapshot_retired'},409);
}

// POST /api/admin/people/duplicates (AIR-1119, ADR 0296 decisions 4 and 5): «Это разные люди» of «Возможные дубли» and taking it back. It stores one queue preference in `person_duplicate_dismissal`
// and nothing else: no identity evidence, no `different` verdict, no Person row changes. The owner checks of the other Person commands. Both actions may be repeated.
const ADMIN_PERSON_PAIR_ACTIONS=['dismiss','restore'];
// A stored side may name a Person that a later merge retired into the one on screen, so «take back» removes those rows too.
const ADMIN_PERSON_PAIR_IDS='(SELECT ? UNION ALL SELECT from_id FROM person_redirect WHERE to_person_id=?)';
async function adminPersonDuplicateRoute(request,env,url){
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!==OWNER_PERSON_NAME_ACTION)return adminError('action_not_allowed',403);
 const type=(request.headers.get('Content-Type')||'').split(';')[0].trim().toLowerCase();
 if(type!=='application/json')return adminError('invalid_json',400);
 let text,command;
 try{text=await request.text();}catch{return adminError('invalid_json',400);}
 if(text.length>ADMIN_PERSON_NAME_MAX)return adminError('body_too_large',413);
 try{command=JSON.parse(text);}catch{return adminError('invalid_json',400);}
 const ids=command?.personIds;
 if(!command||typeof command!=='object'||Object.keys(command).sort().join(',')!=='action,personIds'||!ADMIN_PERSON_PAIR_ACTIONS.includes(command.action)
  ||!Array.isArray(ids)||ids.length!==2||ids[0]===ids[1]||ids.some(id=>typeof id!=='string'||!/^person:\S{1,300}$/.test(id)))return json({error:'person_pair_invalid'},400);
 try{
  if(command.action==='restore'){
   // One statement for each way round: which id is the lower one is a fact of the stored row.
   const sql='DELETE FROM person_duplicate_dismissal WHERE person_low IN '+ADMIN_PERSON_PAIR_IDS+' AND person_high IN '+ADMIN_PERSON_PAIR_IDS;
   await env.DB.batch([env.DB.prepare(sql).bind(ids[0],ids[0],ids[1],ids[1]),env.DB.prepare(sql).bind(ids[1],ids[1],ids[0],ids[0])]);
   return json({ok:true,action:'restore'});
  }
  // Only two People that exist now: a list read before a merge must be read again.
  const live=await env.DB.prepare('SELECT COUNT(*) AS n FROM person p WHERE p.id IN (?,?) AND NOT EXISTS (SELECT 1 FROM person_redirect r WHERE r.from_id=p.id)').bind(ids[0],ids[1]).first();
  if(Number(live?.n)!==2)return json({error:'person_changed'},409);
  await env.DB.prepare('INSERT INTO person_duplicate_dismissal (person_low,person_high,dismissed_at) VALUES (MIN(?,?),MAX(?,?),?) ON CONFLICT (person_low,person_high) DO NOTHING').bind(ids[0],ids[1],ids[0],ids[1],new Date().toISOString()).run();
  return json({ok:true,action:'dismiss'});
 }catch{return adminError('storage_unavailable',503);}
}

// The owner-decision variant of the name-review command. Refusals are typed by the registration check or the writers; a held owner-review write is a 503, anything else the owner can fix is a 400.
async function adminOwnerDecision(env,personId,command){
 // Dormant while the Person Enrichment scope is absent or off (the same predicate as the drain): nothing is registered or applied, and nothing else on this route depends on it.
 try{if(!await PersonEnrichmentLane.scopeOn(env))return json({error:'scope_off',reason:'scope_off'},409);}
 catch(error){return json({error:String(error?.code||'owner_decision_unavailable')},503);}
 let registered;
 try{registered=await CanonicalPersonOwnerEditor.registerOwnerDecision(env,{sourceKey:personId,decision:command.ownerDecision});}
 catch(error){const code=String(error?.code||'owner_decision_refused');return json({error:code},/unavailable|writes_held/.test(code)?503:400);}
 const answer={ok:true,registered:registered.registered,already:registered.already,decisionId:registered.decision.id};
 if(command.apply===true){
  try{const applied=await CanonicalPersonOwnerEditor.applyRegisteredDecision(env,{decisionId:registered.decision.id});answer.apply={state:applied.state,...(applied.reason?{reason:applied.reason}:{}),...(applied.requestId?{requestId:applied.requestId}:{})};}
  catch(error){return json({ok:false,registered:true,decisionId:registered.decision.id,error:String(error?.code||'owner_command_failed')},409);}
 }
 return json(answer);
}

// AIR-982 S6a. The status of each typed refusal of the owner command: input errors are 400, a moved or changed Person, a digest that no longer matches, a state the command does not fit, the unit bound and the legacy mode are 409,
// an unavailable or held store is 503. A refusal never carries a message of the server, only its code (and, for the unit bound, the measured numbers).
const ADMIN_OWNER_EDITOR_STATUS={
 person_owner_input_invalid:400,person_preview_digest_invalid:400,person_native_key_fixed:409,person_owner_decision_stale:409,person_preview_digest_mismatch:409,person_owner_already_effective:409,person_owner_decision_state:409,
 person_owner_no_record:409,person_owner_carrier_missing:409,person_authority_legacy:409,person_owner_unit_bound:409,undo_not_exact:409,person_decision_consumed:409,person_merge_id_reused:409,person_merge_unproven:409,person_split_unproven:409,canonical_person_schema:503,film_person_bounded:409,film_person_precondition:409,
 film_person_fence:409,film_person_held:503,film_person_unavailable:503,person_owner_authority_unavailable:503,person_owner_writes_held:503,
};
async function adminOwnerEditor(env,personId,command){
 try{if(!await PersonEnrichmentLane.scopeOn(env))return json({error:'scope_off',reason:'scope_off'},409);}
 catch(error){return json({error:String(error?.code||'owner_decision_unavailable')},503);}
 const ledger=command.ownerLedger!==undefined;
 const confirming=command.ownerConfirm!==undefined;
 const keys=Object.keys(command).sort().join(',');
 if(keys!==(ledger?'ownerLedger,personId':confirming?'ownerConfirm,personId':'ownerPreview,personId'))return json({error:'person_owner_input_invalid'},400);
 if(ledger){
  if(command.ownerLedger!==true||!/^person:\S{1,300}$/.test(personId))return json({error:'person_owner_input_invalid'},400);
  try{return json({ok:true,ledger:await CanonicalPersonOwnerPreview.readOwnerMergeLedger(env,personId)});}
  catch(error){const code=String(error?.code||'owner_command_failed');return json({error:code},ADMIN_OWNER_EDITOR_STATUS[code]||503);}
 }
 const body=confirming?command.ownerConfirm:command.ownerPreview;
 if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'person_owner_input_invalid'},400);
 const input=confirming?body.input:body;
 if(!input||typeof input!=='object'||Array.isArray(input))return json({error:'person_owner_input_invalid'},400);
 // The path Person is the one the command is about: the Person itself, the survivor of an undo, or one of the Persons of a merge.
 const about=input.action==='merge'?(Array.isArray(input.personIds)&&input.personIds.includes(personId)):input.personId===personId;
 if(!about)return json({error:'person_owner_input_invalid'},400);
 try{
  if(confirming){
   if(Object.keys(body).sort().join(',')!=='digest,input')return json({error:'person_owner_input_invalid'},400);
   const done=await CanonicalPersonOwnerPreview.confirmOwnerCommand(env,{input,digest:body.digest});
     return json({ok:true,result:done});
  }
  return json({ok:true,preview:await CanonicalPersonOwnerPreview.previewOwnerCommand(env,input)});
 }catch(error){
  const code=String(error?.code||'owner_command_failed');
  const status=ADMIN_OWNER_EDITOR_STATUS[code]||(/unavailable|held/.test(code)?503:/^person_(owner|split|merge)|^undo_not_exact$/.test(code)||/^film_person_/.test(code)?409:500);
  const answer={error:code};
  if(error?.details&&code==='person_owner_unit_bound')answer.bound=error.details;
  if(code==='undo_not_exact'&&Array.isArray(error?.details?.blockers))answer.blockers=error.details.blockers;
  if(code==='person_owner_decision_conflict'&&Array.isArray(error?.details?.detach_of_same))answer.conflict=error.details.detach_of_same;
  if(error?.progress&&typeof error.progress==='object')answer.progress=error.progress;
  return json(answer,status);
 }
}
