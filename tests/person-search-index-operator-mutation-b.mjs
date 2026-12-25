// AIR-982: the second third of the mutation check of the Person search index operator (see tests/person-search-index-operator-mutation-lib.mjs).
import {runMutationPart} from './person-search-index-operator-mutation-lib.mjs';
await runMutationPart(1, 3);
