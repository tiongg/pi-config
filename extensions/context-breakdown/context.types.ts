export type CategoryKey =
  'system' | 'contextFiles' | 'skills' | 'memory' | 'tools' | 'messages';

export type Item = {
  label: string;
  tokens: number;
};

export type Category = {
  key: CategoryKey;
  label: string;
  tokens: number;
};

export type Breakdown = {
  model: string | undefined;
  contextWindow: number;
  /** Provider-reported total, or null when unknown (e.g. right after compaction). */
  actualTokens: number | null;
  estimatedTokens: number;
  categories: Category[];
  /** Message sub-buckets (user, assistant text, thinking, ...), zero entries dropped. */
  messageParts: Item[];
  contextFiles: Item[];
  memory: Item[];
  tools: Item[];
};
