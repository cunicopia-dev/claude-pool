// ids.ts — short, url-safe identifiers
//
// no nanoid dep — we hand-roll a 12-char id from crypto.randomUUID().
// uuid hex without dashes is [0-9a-f]; that's url-safe and length-stable.

export function shortId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}
