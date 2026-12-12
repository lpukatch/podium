/** Match a literal `contains` needle without matching part of an ASCII word. */
export function compileContainsNeedle(needle: string): RegExp {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Unlike \b, these boundaries also work when the needle starts or ends with punctuation.
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
}
