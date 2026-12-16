// AIR-903. One shared, OFFLINE reader for a private input file whose BYTES matter (the retained recovery capture). The check and the read address the SAME object: the file is opened
// once without following a symlink, the open descriptor is validated (regular file, no group/other permission bits, size within the bound), and the bytes are read from that descriptor in
// a loop that is itself bounded, so a file that grows, or is replaced, between a pathname check and a read can neither bypass the guarantees nor be read without limit.
// A FIFO or device is refused by the descriptor check and is opened non-blocking so it cannot hang the process. No network, no write.
import fs from 'node:fs';

export const PRIVATE_FILE_MAX_BYTES=64*1024*1024;
const refuse=reason=>Object.assign(new Error(reason),{code:reason});
const CHUNK=1024*1024;

export function readPrivateFile(file,{maxBytes=PRIVATE_FILE_MAX_BYTES,fsImpl=fs}={}){
 if(typeof file!=='string'||!file)throw refuse('retained_unreadable');
 const flags=fsImpl.constants.O_RDONLY|(fsImpl.constants.O_NOFOLLOW||0)|(fsImpl.constants.O_NONBLOCK||0);
 let fd;
 try{
  try{fd=fsImpl.openSync(file,flags);}catch{throw refuse('retained_unreadable');}
  const stat=fsImpl.fstatSync(fd);
  if(!stat.isFile())throw refuse('retained_unreadable');
  if((stat.mode&0o077)!==0)throw refuse('retained_unreadable');
  if(stat.size>maxBytes)throw refuse('retained_unreadable');
  const parts=[];let total=0;
  for(;;){
   const buffer=Buffer.allocUnsafe(Math.min(CHUNK,maxBytes+1-total));
   const n=fsImpl.readSync(fd,buffer,0,buffer.length,null);
   if(n===0)break;
   total+=n;
   if(total>maxBytes)throw refuse('retained_unreadable');
   parts.push(buffer.subarray(0,n));
  }
  return new Uint8Array(Buffer.concat(parts,total));
 }catch(error){
  if(error?.code==='retained_unreadable')throw error;
  throw refuse('retained_unreadable');
 }finally{
  if(fd!==undefined){try{fsImpl.closeSync(fd);}catch{/* the bytes are already read or refused */}}
 }
}
