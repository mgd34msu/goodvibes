import { defineBattery, oneOf, rated, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * Knowledge Graph & Retrieval System One decision batteries lifted from
 * `main@0793f5bee:platform/knowledge/batteries/**`.
 */

export const entityAliasBattery = defineBattery({
  name: 'engine.knowledge.entity-alias',
  version: 1,
  description: 'Resolves whether two entity names refer to the same real-world entity in the knowledge graph.',
  accuracyFloor: 0.92,
  items: {
    same_entity: yesNo(
      'Given their types and context snippets, do `entityA` and `entityB` refer to the exact same entity (alias/abbreviation) rather than two distinct entities?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'goodvibes alias', state: { entityA: { name: 'goodvibes-next', context: 'v4 rewrite branch' }, entityB: { name: 'GoodVibes v4', context: 'unified Bun/TS rewrite' } }, expect: { same_entity: 'yes' } },
    { name: 'distinct repos', state: { entityA: { name: 'React', context: 'UI library' }, entityB: { name: 'Rust', context: 'Systems language' } }, expect: { same_entity: 'no' } },
  ],
});

export const scopeSelectionBattery = defineBattery({
  name: 'engine.knowledge.scope-selection',
  version: 1,
  description: 'Determines the right retrieval scope (workspace vs global vs session) for automatic per-turn knowledge injection.',
  accuracyFloor: 0.9,
  items: {
    scope: oneOf(
      'Which knowledge retrieval scope is most relevant to this turn prompt?',
      {
        workspace: 'Strictly scoped to the current repository/project knowledge.',
        global: 'Cross-project owner preferences, personal ops, and global knowledge.',
        both: 'Requires both current project context and global owner/personal context.',
        none: 'Self-contained mechanical turn that needs no injected knowledge packet.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    { name: 'repo bug fix', state: { prompt: 'Fix the WAL lock timeout in packages/kernel/src/event-sink.ts' }, expect: { scope: 'workspace' } },
    { name: 'personal schedule', state: { prompt: 'Check my dentist appointment and send me a reminder' }, expect: { scope: 'global' } },
    { name: 'release with owner prefs', state: { prompt: 'Draft the v4 release announcement matching my usual writing style' }, expect: { scope: 'both' } },
    { name: 'simple math', state: { prompt: 'What is 17 * 23?' }, expect: { scope: 'none' } },
  ],
});

export const extractionReadabilityBattery = defineBattery({
  name: 'engine.knowledge.extraction-readability',
  version: 1,
  description: 'Judges whether extracted web/document text is clean readable content vs navigation/paywall/cookie-banner junk.',
  accuracyFloor: 0.9,
  items: {
    readable: yesNo(
      'Does `excerpt` contain substantive, readable article/documentation content rather than mostly cookie banners, login walls, nav chrome, or garbled boilerplate?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    { name: 'real docs excerpt', state: { excerpt: 'SQLite WAL mode allows concurrent readers while a single writer appends frames to the -wal file.' }, expect: { readable: 'yes' } },
    { name: 'cookie wall', state: { excerpt: 'We value your privacy. Accept All Cookies | Reject All | Manage Preferences | Sign In' }, expect: { readable: 'no' } },
  ],
});

export const htmlContentBattery = defineBattery({
  name: 'engine.knowledge.html-content',
  version: 1,
  description: 'Judges whether an extracted HTML block belongs to the main content body vs sidebar/ad/footer boilerplate.',
  accuracyFloor: 0.9,
  items: {
    main_content: yesNo(
      'Is this HTML text block part of the primary document body rather than navigation, ads, cookie notices, or footer links?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    { name: 'article paragraph', state: { tag: 'article', text: 'To configure bubblewrap isolation, pass useBubblewrap: true to wrapContainedCommand.' }, expect: { main_content: 'yes' } },
    { name: 'footer chrome', state: { tag: 'footer', text: 'Copyright 2026 Example Inc. Terms | Privacy | Careers | Sitemap' }, expect: { main_content: 'no' } },
  ],
});

export const contentRankBattery = defineBattery({
  name: 'engine.knowledge.content-rank',
  version: 1,
  description: 'Reranks candidate knowledge packets by semantic relevance to the active query.',
  accuracyFloor: 0.9,
  items: {
    relevance: rated(
      'Rate how directly `candidate` helps answer or execute `query`.',
      [
        'Irrelevant to the query.',
        'Tangentially related background.',
        'Directly relevant and useful.',
        'Essential canonical truth or direct answer for the query.',
      ],
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    { name: 'exact answer', state: { query: 'How is v4 state isolated from v3?', candidate: 'v4 stores all runtime state in ~/.goodvibes/v4/ and never mutates ~/.goodvibes/v3/.' }, expect: { relevance: 3 } },
    { name: 'unrelated', state: { query: 'How is v4 state isolated from v3?', candidate: 'Home Assistant light entity toggle command.' }, expect: { relevance: 0 } },
  ],
});

export const knowledgeDecisionBatteries = [
  entityAliasBattery,
  scopeSelectionBattery,
  extractionReadabilityBattery,
  htmlContentBattery,
  contentRankBattery,
] as const;

registerDecisionBatteries(knowledgeDecisionBatteries);
