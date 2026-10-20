/**
 * Provider-agnostic quota model shared by the per-provider adapters, the
 * quota monitor, stats-footer and /continue.
 */

export type QuotaWindow = {
  /** Short display label, e.g. "5h", "wk", "monthly", "extra". */
  label: string;
  /** Percent consumed, 0-100. */
  percent: number;
  /** Epoch ms when the window resets; null when unknown or not running. */
  resetAt: number | null;
  /** True when reaching 100% blocks requests to the provider. */
  blocking: boolean;
  used?: number | null;
  total?: number | null;
};

export type QuotaReport = {
  provider: string;
  plan?: string;
  windows: QuotaWindow[];
};

export type QuotaAdapter = {
  provider: string;
  /** Fetch the account quota with the provider API key pi resolved. */
  fetchReport(apiKey: string): Promise<QuotaReport>;
  /** True when a provider error string is a quota rejection. `report` is
   * the freshest known quota, for providers whose errors are ambiguous. */
  isQuotaError(errorMessage: string, report: QuotaReport | null): boolean;
};
