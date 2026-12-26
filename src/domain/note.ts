/**
 * Longest reason a caller can give. Short on purpose: it is long enough to say why, and too
 * short to be a useful way of carrying a model's context out of a conversation.
 */
export const MAX_REASON_LENGTH = 200;

/** Ends of lines, which become a space so that words don't run together. */
const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/gu;

/**
 * Control characters, lone surrogates, and format characters: zero-width, text-direction and
 * tag characters, which can hide text from a person that a model still reads.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;

/**
 * Returns the cleaned note, or null if it isn't acceptable. An oversized note is refused, not
 * cut, and is measured before cleaning so that invisible padding counts towards the limit.
 */
export function cleanNote(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_REASON_LENGTH) return null;
  const note = raw.replace(LINE_BREAKS, " ").replace(INVISIBLE, "").trim();
  return note === "" ? null : note;
}
