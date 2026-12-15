const fills = {
  good: 'bg-[var(--color-accent)]',
  bad: 'bg-[var(--color-bad)]',
  warn: 'bg-[var(--color-warn)]',
  ink: 'bg-[var(--color-ink)]',
  muted: 'bg-[var(--color-muted)]',
  soft: 'bg-[var(--color-muted)]/55',
} as const;

export type BarTone = keyof typeof fills;

// Each chart keeps its labels and values in the surrounding markup.
export function SummaryBar({
  total,
  segments,
}: {
  total: number;
  segments: ReadonlyArray<{ count: number; tone: BarTone }>;
}) {
  if (total <= 0) return null;
  // Segments must fit within the total. Leave the text values in place rather
  // than letting flex shrink an oversubscribed bar to misleading proportions.
  const filled = segments.reduce((sum, { count }) => sum + Math.max(0, count), 0);
  if (filled > total) return null;
  return (
    <div
      aria-hidden="true"
      className="flex h-2 overflow-hidden rounded-full bg-[var(--color-line)]"
    >
      {segments.map(({ count, tone }, index) =>
        count > 0 ? (
          <span
            key={index}
            className={fills[tone]}
            style={{ width: `${(count / total) * 100}%` }}
          />
        ) : null,
      )}
    </div>
  );
}

export function BarSwatch({ tone }: { tone: BarTone }) {
  return <span aria-hidden="true" className={`size-2 shrink-0 rounded-sm ${fills[tone]}`} />;
}
