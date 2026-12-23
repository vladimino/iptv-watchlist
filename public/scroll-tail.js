// The scroll loader of the Events list (AIR-530), shared with the «Фильмы» catalog and the «Люди» list: a sentinel at the end of a list asks for the next
// page while it is armed. The owner of the list decides when to arm it, so requests stay one at a time and a failure is never repeated by scrolling.
const ScrollTail=(()=>{
 // Pages the two catalogs load on their own before the button returns: without a stop the footer under a long list could never be reached.
 const AUTO_PAGES=8;
 function create({Observer,root=null,margin=240,onVisible}){
  if(typeof Observer!=='function')return null;
  const observer=new Observer(entries=>{if(entries.some(entry=>entry.isIntersecting))onVisible();},{root,rootMargin:'0px 0px '+margin+'px 0px'});
  return {
   // unobserve + observe makes the browser report the current state again: a sentinel that is still in view after a page was added asks for the next one.
   arm(sentinel,on){if(!sentinel)return;observer.unobserve(sentinel);if(on)observer.observe(sentinel);},
   disconnect(){observer.disconnect();},
  };
 }
 return {AUTO_PAGES,create};
})();
