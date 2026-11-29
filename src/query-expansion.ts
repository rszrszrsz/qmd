export const MAX_QUERY_EXPANSIONS = 6;
export const MAX_QUERY_EXPANSIONS_PER_TYPE = 2;

const EXPANSION_TYPES: ReadonlySet<string> = new Set(["lex", "vec", "hyde"]);

export function normalizeExpansionText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function sanitizeQueryExpansions<T extends { type: string }>(
  items: readonly T[],
  getText: (item: T) => string,
  originalQuery: string,
): T[] {
  const original = normalizeExpansionText(originalQuery);
  const kept: T[] = [];
  const seen = new Set<string>();
  const perType = new Map<string, number>();

  for (const item of items) {
    if (kept.length >= MAX_QUERY_EXPANSIONS) break;
    if (!EXPANSION_TYPES.has(item.type)) continue;

    const text = getText(item);
    if (typeof text !== "string") continue;
    const normalized = normalizeExpansionText(text);
    if (!normalized || normalized === original) continue;

    const identity = `${item.type} ${normalized}`;
    if (seen.has(identity)) continue;

    const used = perType.get(item.type) ?? 0;
    if (used >= MAX_QUERY_EXPANSIONS_PER_TYPE) continue;

    seen.add(identity);
    perType.set(item.type, used + 1);
    kept.push(item);
  }

  return kept;
}
