import type {
  ToolSchemaEntry,
  ToolSearchQuery,
  ToolSearchResult,
} from '../types/wire.js';
import {
  CatalogWindowFreeze,
  type FrozenCatalog,
  type FrozenCatalogOptions,
  buildFrozenCatalog,
} from './catalog.js';
import { tokenizeWithWeights } from './tokenizer.js';

export type Bm25fField =
  | 'tool_id'
  | 'zh_aliases'
  | 'en_keywords'
  | 'server_group'
  | 'description';

/**
 * Exact BM25F field weights specified by Tobi v2.1 design doc (§5.2):
 * `tool_id (3.5) > zh_aliases/en_keywords (2.5) > server_group (1.5) > description (1.0)`.
 */
export const BM25F_FIELD_WEIGHTS: Readonly<Record<Bm25fField, number>> = Object.freeze({
  tool_id: 3.5,
  zh_aliases: 2.5,
  en_keywords: 2.5,
  server_group: 1.5,
  description: 1.0,
});

const FIELD_LENGTH_NORM_B: Readonly<Record<Bm25fField, number>> = Object.freeze({
  tool_id: 0.4,
  zh_aliases: 0.4,
  en_keywords: 0.4,
  server_group: 0.3,
  description: 0.75,
});

const ALL_FIELDS: readonly Bm25fField[] = [
  'tool_id',
  'zh_aliases',
  'en_keywords',
  'server_group',
  'description',
];

export interface Bm25fIndexOptions {
  readonly k1?: number;
  readonly expandedTokenWeight?: number;
  readonly fieldWeights?: Partial<Record<Bm25fField, number>>;
}

interface IndexedDoc {
  readonly idx: number;
  readonly tool: ToolSchemaEntry;
  readonly fieldLengths: Record<Bm25fField, number>;
}

interface Posting {
  readonly docIdx: number;
  readonly fieldTf: Partial<Record<Bm25fField, number>>;
}

/**
 * Deterministic in-memory dual-script BM25F tool search index (`< 2 ms` query
 * latency, zero vector-DB dependencies).
 */
export class BilingualToolSearchIndex {
  private readonly k1: number;
  private readonly expandedTokenWeight: number;
  private readonly fieldWeights: Record<Bm25fField, number>;
  private readonly docs: IndexedDoc[] = [];
  private readonly toolsById = new Map<string, ToolSchemaEntry>();
  private readonly postings = new Map<string, Posting[]>();
  private readonly avgFieldLengths: Record<Bm25fField, number> = {
    tool_id: 1,
    zh_aliases: 1,
    en_keywords: 1,
    server_group: 1,
    description: 1,
  };
  private readonly idfCache = new Map<string, number>();
  private readonly windowFreeze = new CatalogWindowFreeze();

  constructor(tools: readonly ToolSchemaEntry[] = [], options: Bm25fIndexOptions = {}) {
    this.k1 = options.k1 ?? 1.2;
    this.expandedTokenWeight = options.expandedTokenWeight ?? 0.72;
    this.fieldWeights = {
      ...BM25F_FIELD_WEIGHTS,
      ...(options.fieldWeights ?? {}),
    };

    if (tools.length > 0) {
      this.indexTools(tools);
    }
  }

  get size(): number {
    return this.docs.length;
  }

  getTools(): readonly ToolSchemaEntry[] {
    return this.docs.map((d) => d.tool);
  }

  /**
   * Replace the indexed tool set and rebuild posting lists & IDF stats.
   *
   * Note: this intentionally does NOT clear `windowFreeze` so active
   * compaction windows retain byte-identical frozen catalogs. Call
   * `clearFrozenCatalog(windowId)` (or start a new `windowId`) to refresh.
   */
  indexTools(tools: readonly ToolSchemaEntry[]): void {
    this.docs.length = 0;
    this.toolsById.clear();
    this.postings.clear();
    this.idfCache.clear();

    const fieldTotals: Record<Bm25fField, number> = {
      tool_id: 0,
      zh_aliases: 0,
      en_keywords: 0,
      server_group: 0,
      description: 0,
    };

    // Deterministic ordering so ties are always reproducible.
    const sorted = [...tools].sort((a, b) => a.id.localeCompare(b.id));
    const postingMaps = new Map<string, Map<number, Partial<Record<Bm25fField, number>>>>();

    for (const tool of sorted) {
      if (this.toolsById.has(tool.id)) continue;
      this.toolsById.set(tool.id, tool);

      const docIdx = this.docs.length;
      const fieldTexts: Record<Bm25fField, string> = {
        tool_id: tool.id,
        zh_aliases: tool.zhAliases.join(' '),
        en_keywords: tool.enKeywords.join(' '),
        server_group: tool.serverGroup,
        description: [tool.summary, tool.description ?? ''].filter(Boolean).join(' '),
      };

      const fieldLengths: Record<Bm25fField, number> = {
        tool_id: 0,
        zh_aliases: 0,
        en_keywords: 0,
        server_group: 0,
        description: 0,
      };

      for (const field of ALL_FIELDS) {
        const text = fieldTexts[field];
        // Index primary dual-script tokens strictly inside their exact BM25F fields.
        const { primary } = tokenizeWithWeights(text, {
          expandSynonyms: false,
          dropStopwords: field === 'description',
        });
        fieldLengths[field] = primary.length;
        fieldTotals[field] += primary.length;

        const tf = new Map<string, number>();
        for (const tok of primary) {
          tf.set(tok, (tf.get(tok) ?? 0) + 1);
        }

        for (const [tok, count] of tf) {
          let docMap = postingMaps.get(tok);
          if (!docMap) {
            docMap = new Map();
            postingMaps.set(tok, docMap);
          }
          let fieldTf = docMap.get(docIdx);
          if (!fieldTf) {
            fieldTf = {};
            docMap.set(docIdx, fieldTf);
          }
          fieldTf[field] = (fieldTf[field] ?? 0) + count;
        }
      }

      this.docs.push({ idx: docIdx, tool, fieldLengths });
    }

    const totalDocs = Math.max(1, this.docs.length);
    for (const field of ALL_FIELDS) {
      this.avgFieldLengths[field] = Math.max(1, fieldTotals[field] / totalDocs);
    }

    for (const [tok, docMap] of postingMaps) {
      const list: Posting[] = [];
      for (const [docIdx, fieldTf] of docMap) {
        list.push({ docIdx, fieldTf });
      }
      this.postings.set(tok, list);
      const df = list.length;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      this.idfCache.set(tok, idf);
    }
  }

  /**
   * Search indexed MCP tools using bilingual CJK-bigram + synonym BM25F scoring.
   */
  search(input: ToolSearchQuery | string): ToolSearchResult[] {
    const queryObj: ToolSearchQuery = typeof input === 'string' ? { query: input } : input;
    const rawQuery = queryObj.query.trim();
    if (rawQuery.length === 0 || this.docs.length === 0) {
      return [];
    }

    const topK = queryObj.topK ?? 5;
    if (topK <= 0) return [];

    const { primary, expanded } = tokenizeWithWeights(rawQuery, {
      expandSynonyms: true,
      dropStopwords: true,
    });

    // Build weighted query term map (primary terms keep weight >= expanded synonyms).
    const queryTerms = new Map<string, number>();
    for (const tok of primary) {
      queryTerms.set(tok, Math.max(queryTerms.get(tok) ?? 0, 1.0));
    }
    for (const tok of expanded) {
      if (!queryTerms.has(tok)) {
        queryTerms.set(tok, this.expandedTokenWeight);
      }
    }

    if (queryTerms.size === 0) {
      return [];
    }

    const scores = new Map<number, number>();
    const matchedFieldsMap = new Map<number, Set<Bm25fField>>();

    for (const [term, qWeight] of queryTerms) {
      const list = this.postings.get(term);
      if (!list || list.length === 0) continue;
      const idf = this.idfCache.get(term) ?? 0;
      if (idf <= 0) continue;

      for (const posting of list) {
        const doc = this.docs[posting.docIdx]!;
        if (queryObj.serverGroup && doc.tool.serverGroup !== queryObj.serverGroup) {
          continue;
        }
        if (queryObj.readOnlyOnly && doc.tool.readOnly !== true) {
          continue;
        }

        let pseudoTf = 0;
        let fieldsSet = matchedFieldsMap.get(doc.idx);
        if (!fieldsSet) {
          fieldsSet = new Set<Bm25fField>();
          matchedFieldsMap.set(doc.idx, fieldsSet);
        }

        for (const field of ALL_FIELDS) {
          const tf = posting.fieldTf[field];
          if (!tf) continue;
          const b = FIELD_LENGTH_NORM_B[field];
          const norm = 1 - b + b * (doc.fieldLengths[field] / this.avgFieldLengths[field]);
          pseudoTf += (this.fieldWeights[field] * tf) / Math.max(0.25, norm);
          fieldsSet.add(field);
        }

        if (pseudoTf <= 0) continue;
        const termScore = idf * qWeight * (pseudoTf / (this.k1 + pseudoTf));
        scores.set(doc.idx, (scores.get(doc.idx) ?? 0) + termScore);
      }
    }

    if (scores.size === 0) {
      return [];
    }

    const ranked = [...scores.entries()]
      .sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        return this.docs[a[0]]!.tool.id.localeCompare(this.docs[b[0]]!.tool.id);
      })
      .slice(0, topK);

    return ranked.map(([docIdx, score]) => {
      const matchedSet = matchedFieldsMap.get(docIdx);
      const matchedFields = ALL_FIELDS.filter((field) => matchedSet?.has(field));
      return {
        tool: this.docs[docIdx]!.tool,
        score,
        matchedFields,
      };
    });
  }

  /**
   * Return the byte-frozen compact catalog for a compaction window.
   */
  getFrozenCatalog(
    windowId: string,
    options: Omit<FrozenCatalogOptions, 'windowId'> = {},
  ): FrozenCatalog {
    return this.windowFreeze.freeze(this.getTools(), { ...options, windowId });
  }

  /**
   * Build a fresh unfrozen catalog snapshot without altering window cache.
   */
  buildCatalog(options: FrozenCatalogOptions): FrozenCatalog {
    return buildFrozenCatalog(this.getTools(), options);
  }

  clearFrozenCatalog(windowId?: string): void {
    this.windowFreeze.clear(windowId);
  }
}
