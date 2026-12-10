export { KBStore } from './store.js';
export { reviewOf, KB_REVIEW_KEY } from './engine.js';
export { EmbeddingWriter, embeddingConfigFromEnv, embedTexts, EMBED_BATCH } from './embedding.js';
export type { EmbeddingConfig } from './embedding.js';
export { cosine, decodeVector, encodeVector, embeddingsEnabled, rrfFuse, sameDimension } from './vectors.js';
export type { FusedHit } from './vectors.js';
export type { ReviewState, KBReview } from './engine.js';
export { activationReport } from './activation.js';
export type { ActivationRow, ActivationReport } from './activation.js';
export type { CreateGroupInput, CreateMemoryInput, CreateEdgeInput, WeightedQueryTerm } from './store.js';
export {
  GroupKBEngine, KB_RETIRED_KEY, KB_HISTORY_KEY, KB_VERSION_KEY, KB_HISTORY_MAX,
  isSplitPartOf, resolveLogicalGroup, nextSplitPartIndex, collapseGroupNameChain,
} from './engine.js';
export type {
  KBRetirement, KBRevision, KBMemoryPatch, KBReviseResult, SplitPartGroupLike,
  KBFallbackResult, KBQueryResultWithFallback,
} from './engine.js';
export {
  CONCEPTS, EXPANSION_WEIGHT, detectConcepts, isQueryStopToken, queryTerms, groupConcepts,
  fallbackUnits, unitMatches,
} from './retrieval-lexicon.js';
export type { Concept, ConceptHit, WeightedTerm } from './retrieval-lexicon.js';
export { mergeKnowledgeBases } from './merge.js';
export type { MergeKbResult } from './merge.js';
export { localEmbed, LOCAL_EMBED_DIM } from './embedding.js';
export { tokenize } from './tokenize.js';
export { SessionKBPool, sessionKbPath, safeSessionId, shouldUseSessionKb } from './session-kb.js';
