# Heap of the held Person catalog order (offline, 28 December 2026)

Offline measurement only, on Node 22 (V8), not workerd and not production. 57,000 synthetic rows with ids of the production shape and mostly Cyrillic sort keys, parsed from JSON as a D1 answer is. The figure is `heapUsed` plus `arrayBuffers` after forced collections, as the growth per list held (1 to 4 lists, linear).

| Representation of one order | Per list |
| --- | ---: |
| An object per Person | 8.3 MB |
| `packCatalogOrder`: two joined strings, offsets and counts | 4.0 MB (3.3 heap, 0.65 buffers) |

The isolate keeps at most two orders: about 8 MB. While an order is computed, the raw rows of the two statements take about 16 MB more until it is packed; one computation per query shape runs at a time.

Not proven here: the same figures in workerd, the size of real names, and the memory of the whole isolate under production traffic ([AIR-586 history](../user-read-oom-rca-2026-11-23.md)).
