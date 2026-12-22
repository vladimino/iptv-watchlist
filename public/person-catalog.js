// ADR 0271 decision 2: the `/people` screen. Shell only: the catalog is delivered by AIR-998, which replaces this module's body.
// Contract with app.js (the route hook): `show(root, context)` on every entry, `hide()` before the screen is left or re-entered.
//  context = {navigation:'load'|'push'|'pop', url:URL, segment, personId, replace(href), open(href), openFilm(id)}
//  - replace(href) rewrites this entry's URL (filters) and keeps the `return` parameter; open(href) pushes a Person URL.
//  - On 'pop', location and `context.url` already name the new entry when hide() runs: key remembered pages and scroll by the URL last shown or replaced.
const PersonCatalog=(()=>{
 function show(root){
  if(root)root.innerHTML='<h1 id="people-title" tabindex="-1">Персоналии</h1><p class="person-unavailable" role="status">Раздел пока недоступен.</p>';
 }
 function hide(){}
 return {show,hide};
})();
