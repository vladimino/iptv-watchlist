// AIR-374 S4-4: the third third of the mutation check of the dormant producer driver (see tests/canonical-producer-driver-mutation-lib.mjs).
import {runMutationPart} from './canonical-producer-driver-mutation-lib.mjs';
await runMutationPart(2,3);
