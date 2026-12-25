// AIR-982: the first half of the mutation check of the Person search index operator (see tests/person-search-index-operator-mutation-lib.mjs).
import {runMutationPart} from './person-search-index-operator-mutation-lib.mjs';
await runMutationPart(0, 2);
