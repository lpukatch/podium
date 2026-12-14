/** Keep a multi-word prefix together as one qualifier token. */
export function formatQualifiedRule(prefix: string, text: string): string {
  const qualifier = /\s/.test(prefix) ? `@"${prefix}"` : `@${prefix}`;
  return `${qualifier} ${text}`;
}
