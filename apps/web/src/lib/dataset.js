/**
 * The gate on the corpus.
 *
 * The clock it is read by lives in ./datasetWindow.js, which is re-exported here
 * so a route needs one import rather than two — the split is about what can be
 * unit-tested, not about what a caller should have to know.
 */
export {
  windowStart,
  windowEnd,
  latestClosedWindow,
  resolveWindow,
  startOfUtcDay,
} from './datasetWindow.js';

// Who may take the corpus moved to ./bulkAccess.js on 2026-11-30, when the
// crawl pass started opening it alongside a licence.
