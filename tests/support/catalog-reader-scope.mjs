// The canonical catalog reader as the Worker bundle scopes it (build.mjs): its credit names go through the pure Person name policy (AIR-764), so a test that loads the
// reader into a vm context loads that policy too. declaredLanguage is the real offline function, handed to the context.
import {scoped, scopedImports, scopedReplacing} from '../../scripts/bundle-scope.mjs';
import {declaredLanguage} from '../../src/localization-sources.js';

export const CATALOG_READER_PREAMBLE = 'const {CANONICAL_CAST_FACTS_SQL,CANONICAL_CAST_ROWS_SQL,canonicalCastFacts,canonicalCastSelection,CREDIT_SELECTION_SQL,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,CREDIT_SELECTION_NAMELESS_SQL,PERSON_STORED_HOLDERS_SQL,fillCreditNames,personNameTablePresent,storedCreditSelection,database,failed,many,one,readAuthority,readBatch,readServedMarker,readSource}=FilmPersonAuthority;\nconst {resolvePersonId}=PersonKeys;\nconst {declaredLanguage}=LocalizationSources;\nconst {canonicalCreditName,dictionaryNameStatus}=CanonicalPersonReadModel;\nconst {FILMOGRAPHY_MAX_LIMIT,readCanonicalPerson,readPersonFilmography}=CanonicalPersonReader;\n';
export const CANONICAL_PERSON_READER_PREAMBLE = 'const {createGateReuse,database,failed,many,one,readAuthority,readServedMarker}=FilmPersonAuthority;\nconst {externalIdProjection,holderSql,nativeKeyOf,readPersonSchema,resolvePersonId,SCHEMES,validKey}=PersonKeys;\nconst {declaredLanguage}=LocalizationSources;\nconst {decodeCursor,encodeCursor,effectivePortrait,mergeFilmIds,membershipDigest,nameFactOf,originalName,pageLimit,PAGE_MAX_LIMIT,preferredName,projectAliases,ROLES,topNameFact}=CanonicalPersonReadModel;';
export function catalogReaderScope(ctx, file = 'src/canonical-catalog-reader.js') {
  if (!ctx.LocalizationSources) ctx.LocalizationSources = {declaredLanguage};
  return 'var LocalizationSources=globalThis.LocalizationSources;\n' + scopedImports('src/canonical-person-key.js', 'PersonKeys', 'const {database,failed,many,one,peekSchemaFact,rememberSchemaFact}=FilmPersonAuthority;') + '\n'
    + scoped('src/domain/person-name-policy.js', 'PersonNamePolicy') + '\n'
    + scopedImports('src/domain/canonical-person-read-model.js', 'CanonicalPersonReadModel', 'const {candidateOfFact,compareCandidates,displayable,evidenceOf,rankOf,tierOf}=PersonNamePolicy;') + '\n'
    + scopedImports('src/canonical-person-reader.js', 'CanonicalPersonReader', CANONICAL_PERSON_READER_PREAMBLE, {transform: source => source.replace(/^export \{PAGE_MAX_LIMIT as FILMOGRAPHY_MAX_LIMIT\};\r?\n/m, '')}) + '\n'
    + scopedReplacing(file, 'CanonicalCatalogReader', CATALOG_READER_PREAMBLE);
}
