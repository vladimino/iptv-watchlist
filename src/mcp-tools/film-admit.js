// ADR 0337 (AIR-1326): `film_admit` on /mcp/site, the owner's batch admission of TMDB movies over src/film-owner-admit.js. One confirmation holds the whole list of ids.
const filmAdmitReadMovie=(env,tmdb)=>tmdbRequest(env,'movie/'+tmdb+'?language=ru-RU');
const filmAdmitProgressKey=key=>MCP_ADMIN_PREFIX+key+'.progress.json';

mcpAdminAction({
 name:'film_admit',
 summary:'add new films to the catalogue by TMDB movie ids, one or many under one confirmation (never one per film). admitTmdbIds: 1 to 2000 movie ids (never a TV id: it would name an unrelated movie, so show the owner the preview titles and years). The server reads each movie from TMDB itself; documentaries, concerts and owner exclusions are refused; a Film that exists is answered as it is. Adds nothing to the Watchlist or a collection. Per id: admitted, already_exists, refused, temporary, unknown, not_processed. While "remaining" is above 0, repeat "run" with the same confirmation (it lasts one hour)',
 properties:{admitTmdbIds:{type:'array',minItems:1,maxItems:2000,items:{type:'string',minLength:1,maxLength:40}}},
 preview:{required:['admitTmdbIds'],async read({admitTmdbIds},env){return Response.json(await FilmOwnerAdmit.previewFilmAdmission(env,{tmdbIds:admitTmdbIds},{readMovie:filmAdmitReadMovie}));}},
 confirm:{required:['admitTmdbIds']},
 capability:{id:'film_admit',version:1,subjectKinds:['film'],healthActionCode:'film_admit',budget:{maxRecords:1,maxWritesPerRecord:1},compensation:{kind:'manual'},confirmTtlMs:3600000},
 // The confirmation binds the exact list. It reads no TMDB: every run verifies again.
 async observe({admitTmdbIds},env){
  const digest=await FilmOwnerAdmit.filmAdmitDigest(admitTmdbIds),ids=FilmOwnerAdmit.filmAdmitIds(admitTmdbIds);
  const known=await FilmOwnerAdmit.readAdmissionState(env,ids),count=status=>[...known.values()].filter(row=>row.status===status).length;
  return {pin:'film.'+digest.slice(0,32),subject:{kind:'film',id:'film_admit'},records:[{id:'film_admit',version:digest}],details:{films:ids.length,existing:count('existing'),refused:count('refused'),toVerify:count('new')},state:null};
 },
 applied:stored=>Boolean(stored.executedAt),
 done:body=>body.remaining===0,
 async run(confirmation,env,stored){
  // A finished command is only replayed.
  if(stored.executedAt)return Response.json({...stored.outcome,replayed:true});
  const key=confirmation.idempotencyKey,saved=await env.BUCKET.get(filmAdmitProgressKey(key));
  const progress=saved?await saved.json():{refused:{},tried:[]};
  const report=await FilmOwnerAdmit.runFilmAdmission(env,{tmdbIds:stored.args.admitTmdbIds,commandKey:key},{readMovie:filmAdmitReadMovie,expiresAt:Date.parse(confirmation.expiresAt),progress});
  // Only a saving of later runs: an admission is proved by its claim, so a lost save repeats reads and writes nothing twice.
  try{await env.BUCKET.put(filmAdmitProgressKey(key),JSON.stringify(progress),{httpMetadata:{contentType:'application/json'}});}catch{}
  return Response.json(report);
 },
 async readback(confirmation,env,stored){return Response.json(await FilmOwnerAdmit.readFilmAdmission(env,{tmdbIds:stored.args.admitTmdbIds}));},
});
