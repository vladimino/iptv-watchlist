// ADR 0271 decision 3: the `/person/<id>` screen. Shell only: the page is delivered by AIR-999, which replaces this module's body.
// The contract with app.js is the one described in person-catalog.js; `context.personId` is the decoded id, or null for a malformed segment.
const PersonPage=(()=>{
 function show(root){
  if(root)root.innerHTML='<h1 id="person-title" tabindex="-1">Персоналия</h1><p class="person-unavailable" role="status">Страница человека пока недоступна.</p>';
 }
 function hide(){}
 return {show,hide};
})();
