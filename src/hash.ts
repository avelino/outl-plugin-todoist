const SEEDS = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b];

function fnv1a(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministic UUID-shaped string (v4 nibbles) from `input`. Todoist uses command uuids
 * for idempotency, so retrying the same logical command must reuse the same uuid.
 */
export function stableUuid(input: string): string {
  const hex = SEEDS.map((s) => fnv1a(input, s).toString(16).padStart(8, "0")).join("");
  const variant = "89ab"[parseInt(hex[16], 16) & 3];
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "4" + hex.slice(13, 16),
    variant + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

/**
 * Uuid of the close of one occurrence of a recurring task. Todoist answers a resent uuid with "ok"
 * and does not advance again, so a retry, the hook and a second device closing the same date agree.
 */
export const closeUuid = (id: string, date: string | null): string => stableUuid(`close:${id}:${date ?? ""}`);
