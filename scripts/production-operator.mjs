// Shared constants and helpers of the owner-run production D1 operators.
export const PRODUCTION_ACCOUNT_ID='8d9331889a693d328ef306692adf9d24';
export const PRODUCTION_DATABASE_ID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
export const PRODUCTION_DATABASE_NAME='iptv';
export const STATEMENT_BYTES=100*1024;

export class OperatorStop extends Error{
 constructor(reason, exit=3, details={}){
  super(reason);
  this.name='OperatorStop';
  this.reason=reason;
  this.exit=exit;
  this.details=details;
 }
}

export function migrationStatements(text){
 const source=String(text).split('\n').filter(line=>!/^\s*--/.test(line)).join('\n');
 const statements=[];
 let current='', quote=false;
 for(let index=0;index<source.length;index++){
  const character=source[index];
  if(character==="'"){
   if(quote&&source[index+1]==="'"){current+="''";index++;continue;}
   quote=!quote;
   current+=character;
   continue;
  }
  if(character===';'&&!quote){
   const sql=current.trim();
   if(sql)statements.push(sql);
   current='';
   continue;
  }
  current+=character;
 }
 const tail=current.trim();
 if(tail)statements.push(tail);
 return statements;
}
