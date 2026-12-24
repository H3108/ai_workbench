export const webSearchModes = ["disabled", "cached", "indexed", "live"] as const;
export type WebSearchMode = (typeof webSearchModes)[number];
export type WebSearchSettings = {
  mode: WebSearchMode | null;
  userMode: WebSearchMode | null;
  revision: string | null;
};

export function isWebSearchMode(value: unknown): value is WebSearchMode {
  return webSearchModes.some(mode => mode === value);
}
