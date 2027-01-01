'use strict';
// AIR-1262: the information part of a «Программа» and of a collection card: the description on two lines with «Ещё» / «Свернуть» right after it,
// the directors on their own line and the actors of the card, all of them in view. A card's host holds the opened state (`is-open` on `.guide-item`)
// and toggles it on [data-guide-more]; `fit` cuts the text to the width it has. Without a layout the stylesheet still clamps two lines.
const CardAbout=(()=>{
 const LINES=2;
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 // `people` is [[label, ready markup]].
 function html(synopsis,people){
  const text=String(synopsis??'').trim();
  return (text?`<p class="card-synopsis"><span data-about-text data-full="${esc(text)}">${esc(text)}</span> <button type="button" class="card-more" data-guide-more aria-expanded="false" hidden>Ещё</button></p>`:'')
   +people.map(([label,markup])=>`<p class="card-people"><span class="credit-label">${esc(label)}</span> ${markup}</p>`).join('');
 }
 function fitOne(box){
  const text=box.querySelector('[data-about-text]'),button=box.querySelector('[data-guide-more]');
  if(!text||!button||!box.clientWidth)return;
  const open=!!box.closest('.guide-item')?.classList.contains('is-open'),key=box.clientWidth+':'+open;
  if(box.dataset.fit===key)return;
  const full=text.dataset.full||'';
  box.dataset.fit=key;box.classList.add('is-fit');
  button.textContent=open?'Свернуть':'Ещё';button.setAttribute('aria-expanded',String(open));
  const limit=parseFloat(getComputedStyle(box).lineHeight)*LINES+2,fits=()=>box.getBoundingClientRect().height<=limit;
  text.textContent=full;button.hidden=true;
  if(fits())return;
  button.hidden=false;
  if(open)return;
  let low=0,high=full.length;
  const cut=length=>{const part=full.slice(0,length),space=part.lastIndexOf(' ');return (space>length-24&&space>0?part.slice(0,space):part).replace(/[\s.,;:!?—–-]+$/,'')+'…';};
  while(low<high){const middle=Math.ceil((low+high)/2);text.textContent=cut(middle);if(fits())low=middle;else high=middle-1;}
  text.textContent=cut(low);
 }
 function fit(root){for(const box of root?.querySelectorAll?.('.card-synopsis')||[])fitOne(box);}
 if(typeof window!=='undefined'&&window.addEventListener&&typeof document!=='undefined'){
  let timer=null;
  window.addEventListener('resize',()=>{clearTimeout(timer);timer=setTimeout(()=>fit(document),150);});
  // A late web font moves the line breaks.
  document.fonts?.ready.then(()=>{for(const box of document.querySelectorAll('.card-synopsis'))delete box.dataset.fit;fit(document);});
 }
 return {html,fit};
})();
