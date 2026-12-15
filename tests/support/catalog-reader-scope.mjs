// The canonical catalog reader as the Worker bundle scopes it (build.mjs): its credit names go through the pure Person name policy (AIR-764), so a test that loads the
// reader into a vm context loads that policy too. declaredLanguage is the real offline function, handed to the context.
import {scoped, scopedImports, scopedReplacing} from '../../scripts/bundle-scope.mjs';
import {declaredLanguage} from '../../src/localization-sources.js';

export const CATALOG_READER_PREAMBLE = 'const {CREDIT_SELECTION_SQL,EMBEDDED_CAST_SQL,EMBEDDED_CREDIT_COUNT_SQL,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,database,failed,many,one,readAuthority,readBatch,readServedMarker,readSource}=FilmPersonAuthority;\nconst {externalIdProjection,resolvePersonId}=PersonKeys;\nconst {declaredLanguage}=LocalizationSources;\nconst {canonicalCreditName}=CanonicalPersonReadModel;\n';
export function catalogReaderScope(ctx, file = 'src/canonical-catalog-reader.js') {
  if (!ctx.LocalizationSources) ctx.LocalizationSources = {declaredLanguage};
  return 'var LocalizationSources=globalThis.LocalizationSources;\n' + scopedImports('src/canonical-person-key.js', 'PersonKeys', 'const {database,failed,many,one,peekSchemaFact,rememberSchemaFact}=FilmPersonAuthority;') + '\n'
    + scoped('src/domain/person-name-policy.js', 'PersonNamePolicy') + '\n'
    + scopedImports('src/domain/canonical-person-read-model.js', 'CanonicalPersonReadModel', 'const {candidateOfFact,compareCandidates,displayable,evidenceOf,rankOf,tierOf}=PersonNamePolicy;') + '\n'
    + scopedReplacing(file, 'CanonicalCatalogReader', CATALOG_READER_PREAMBLE);
}
