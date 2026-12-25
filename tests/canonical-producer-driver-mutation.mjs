// AIR-374 S4-4: the first third of the mutation check of the dormant producer driver (see tests/canonical-producer-driver-mutation-lib.mjs).
import {runMutationPart} from './canonical-producer-driver-mutation-lib.mjs';
await runMutationPart(0,3);
