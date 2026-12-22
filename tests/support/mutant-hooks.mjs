// AIR-982 S6b: a Node resolve hook that points a module at its mutant copy (MUTANT_MAP: {"file:///…/src/x.js": "file:///tmp/…/mutant.mjs"}), so a mutant of a writer module is what EVERY importer in the process uses, the fixture included.
export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  const map = process.env.MUTANT_MAP ? JSON.parse(process.env.MUTANT_MAP) : null;
  return map && map[result.url] ? {...result, url: map[result.url]} : result;
}
