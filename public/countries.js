// The one Russian naming of production countries (Film page and every Film card). A code the runtime cannot name stays a code.
// HISTORICAL: states that no longer exist, or that the runtime names after a successor (SU as «Россия») or not at all.
const Countries=(()=>{
 const HISTORICAL={SU:'СССР',YU:'Югославия',CS:'Сербия и Черногория',XC:'Чехословакия',DD:'ГДР',XG:'ГДР',XI:'Северная Ирландия'};
 let regionNames;
 const name=code=>{
  if(regionNames===undefined){try{regionNames=new Intl.DisplayNames(['ru'],{type:'region'});}catch{regionNames=null;}}
  try{return HISTORICAL[code]||regionNames?.of(code)||code;}catch{return code;}
 };
 // The card line is narrow and the owner asked for «США» there.
 const SHORT={US:'США'};
 const list=codes=>Array.isArray(codes)?codes:[];
 return {
  // Every country, in the stored order.
  all:codes=>list(codes).map(name).join(', '),
  // The card line: the first two, then «+N»; empty without data.
  short:codes=>{const stored=list(codes);return stored.slice(0,2).map(code=>SHORT[code]||name(code)).join(', ')+(stored.length>2?` +${stored.length-2}`:'');}
 };
})();
