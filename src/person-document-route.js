// ADR 0271 decision 1: the HTTP status of the HTML document `/person/<segment>`; the document itself is always the same shell.
//   redirected  302 to the surviving Person (temporary: an exact merge undo may restore the id), the query kept
//   found       302 to the canonical address when the segment is another form of it (AIR-1317), the query kept
//   absent      404, only when the absence is proven
//   anything else (found, a failed read, legacy authority, a malformed segment)  200: the page says what it knows; unknown is never absence
// `segment` is the raw, still percent-encoded path segment; `url` is the request URL. Only the identity is read (no name, credit or fact), and nothing is written.
import {personPageIdentity} from './person-page-route.js';
export async function personDocumentStatus(env,segment,url){
 const person=await personPageIdentity(env,segment);
 if(person.path&&(person.verdict==='redirected'||!person.canonical))return {status:302,location:person.path+url.search};
 return {status:person.verdict==='absent'?404:200,location:null};
}
