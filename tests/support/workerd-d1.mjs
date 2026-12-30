// AIR-856: the D1 engine of the installed workerd over a prepared SQLite file, for a measurement or a full-volume run: `rows_read` and the limits are D1's own, without a Cloudflare call.
// `stats` counts what the code under test asked for; `take()` returns the counts since the last call.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function workerdD1(file){
 const {Miniflare,convertV4MiniflareOptions}=await import('miniflare');
 const work=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-workerd-d1-')),scriptPath=path.join(work,'worker.mjs'),persist=path.join(work,'persist');
 process.on('exit',()=>fs.rmSync(work,{recursive:true,force:true}));
 fs.writeFileSync(scriptPath,'export default {fetch(){return new Response("ok");}};');
 const start=()=>new Miniflare(Object.assign(convertV4MiniflareOptions({modules:true,scriptPath,modulesRoot:work,compatibilityDate:'2026-10-18',d1Databases:{DB:'workerd-d1'}}),{resourcePersistencePath:persist}));
 // The first start creates the database file; the prepared one takes its place.
 let server=start();
 await (await server.getD1Database('DB')).prepare('SELECT 1').first();
 await server.dispose();
 const target=fs.readdirSync(path.join(persist,'d1'),{recursive:true}).map(String).find(name=>/[0-9a-f]{64}\.sqlite$/.test(name));
 const stored=path.join(persist,'d1',target);
 fs.copyFileSync(file,stored);
 for(const suffix of ['-wal','-shm'])fs.rmSync(stored+suffix,{force:true});
 server=start();
 const database=await server.getD1Database('DB');
 const zero=()=>({statements:0,trips:0,rowsRead:0,rowsWritten:0,sqlMs:0});
 let stats=zero();
 const note=result=>{stats.statements++;stats.rowsRead+=result.meta.rows_read;stats.rowsWritten+=result.meta.rows_written??0;stats.sqlMs+=result.meta.duration;return result;};
 const statement=(sql,params)=>{
  const bound=params.length?database.prepare(sql).bind(...params):database.prepare(sql);
  return {bound,async all(){stats.trips++;return note(await bound.all());},async first(){return (await this.all()).results[0]??null;}};
 };
 const DB={
  prepare(sql){return {bind:(...params)=>statement(sql,params),all:()=>statement(sql,[]).all(),first:()=>statement(sql,[]).first()};},
  async batch(statements){stats.trips++;return (await database.batch(statements.map(item=>item.bound))).map(note);},
 };
 return {DB,run:sql=>database.prepare(sql).run(),take(){const taken=stats;stats=zero();return taken;},close:()=>server.dispose()};
}
