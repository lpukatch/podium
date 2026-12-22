import type { SharedStreamClaim } from '@/lib/shared-claims';

const termLabels = { alias: 'Alias', contains: 'Contains', regex: 'Regex' };

export function SharedStreamClaims({
  streams,
  count,
  previewChannelId,
  previewLimited = false,
}: {
  streams: SharedStreamClaim[];
  count: number;
  previewChannelId?: number;
  previewLimited?: boolean;
}) {
  if (count === 0 && !previewLimited) return null;
  return (
    <details className="mt-2 rounded-lg border border-[var(--color-line)] p-2 text-sm">
      <summary className="cursor-pointer">
        {count === 1
          ? '1 stream claimed by multiple channels'
          : `${count} streams claimed by multiple channels`}
        {previewLimited && ' in the first 300 matches'}
      </summary>
      {count > 0 && (
        <p className="mt-2 text-[var(--color-muted)]">
          Sharing can be intentional. If it is not, narrow a rule by provider or provider group, or
          add an exclusion. Rule links open in a new tab so you keep your edits.
        </p>
      )}
      <ul className="mt-2 space-y-2">
        {streams.map((stream) => (
          <li key={stream.id} className="break-words">
            <b>{stream.name}</b>
            <span className="text-[var(--color-muted)]">
              {' · '}
              {stream.provider} · {stream.providerGroup ?? 'ungrouped'}
            </span>
            <ul className="ml-4 list-disc">
              {stream.owners.map((owner) => (
                <li key={owner.id}>
                  {owner.id === previewChannelId ? (
                    'This preview'
                  ) : (
                    <a
                      className="underline"
                      href={`?tab=all&channel=${owner.id}&action=rules`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {owner.name}
                    </a>
                  )}
                  {owner.term?.kind === 'assignment' && ' · Current assignment'}
                  {owner.term && owner.term.kind !== 'assignment' && (
                    <>
                      {' '}
                      · {termLabels[owner.term.kind]} <code>{owner.term.text}</code>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {count > streams.length && (
        <p className="mt-2 text-[var(--color-muted)]">
          Showing {streams.length} of {count}.
        </p>
      )}
    </details>
  );
}
