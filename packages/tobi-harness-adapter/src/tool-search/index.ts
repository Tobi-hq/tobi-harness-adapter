export {
  BILINGUAL_SYNONYMS,
  SYNONYM_ENTRY_COUNT,
  getSynonymsForTerm,
  expandSynonyms,
} from './synonyms.js';

export {
  splitAsciiIdentifier,
  cjkBigrams,
  tokenizeWithWeights,
  tokenizeText,
  type TokenizeOptions,
  type WeightedTokens,
} from './tokenizer.js';

export {
  DEFAULT_CATALOG_MAX_TOKENS,
  defaultEstimateTokens,
  formatCatalogEntry,
  buildFrozenCatalog,
  CatalogWindowFreeze,
  type FrozenCatalogOptions,
  type FrozenCatalog,
} from './catalog.js';

export {
  BM25F_FIELD_WEIGHTS,
  BilingualToolSearchIndex,
  type Bm25fField,
  type Bm25fIndexOptions,
} from './bm25f.js';
