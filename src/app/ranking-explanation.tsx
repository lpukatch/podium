import { type ContentOrderDecision, describeContentOrder } from '@/lib/content-display';
import type { PrimaryDecision } from '@/lib/primary-retention';
import type { FailoverMove } from '@/lib/provider-failover';
import type { RankingDecision, RankingReason } from '@/lib/scoring';

type Candidate = RankingDecision['candidates'][number];
type Policy = RankingDecision['policy'];

export function PrimaryExplanation({
  decision,
  label,
}: {
  decision: PrimaryDecision;
  label: (id: number) => string;
}) {
  const incumbent = label(decision.incumbent);
  const challenger = label(decision.challenger);
  const reasons: Record<PrimaryDecision['reason'], string> = {
    'policy-changed': `The ranking policy changed. ${challenger} can replace ${incumbent} immediately.`,
    'incumbent-ineligible': `${incumbent} is no longer an eligible first choice. ${challenger} ranks first.`,
    'ranking-priority': `${challenger} ranks first because a rule takes priority over the quality score.`,
    'below-margin': `${incumbent} stays first. ${challenger} did not improve its quality score by the required ${decision.improvementPercent}%.`,
    'awaiting-observations': `${incumbent} stays first. ${challenger} has ${decision.count} of ${decision.required} fresh confirmations.`,
    'sustained-improvement': `${challenger} replaces ${incumbent} after ${decision.count} fresh comparisons met the improvement margin.`,
  };
  return (
    <div className="text-sm">
      <p>{reasons[decision.reason]}</p>
      {decision.incumbentScore !== null && decision.challengerScore !== null && (
        <p className="text-[var(--color-muted)]">
          Quality scores: {incumbent} {decision.incumbentScore.toFixed(4)}, {challenger}{' '}
          {decision.challengerScore.toFixed(4)}.
        </p>
      )}
    </div>
  );
}

export function FailoverExplanation({
  moves,
  label,
}: {
  moves: FailoverMove[];
  label: (id: number) => string;
}) {
  return (
    <ul className="space-y-1 text-sm">
      {moves.map((move) => (
        <li key={move.promotedId}>
          {label(move.promotedId)} moved from #{move.fromSlot} to #{move.toSlot} because its
          provider does not share an upstream with the earlier streams. Its quality score (
          {move.promotedScore.toFixed(4)}) was within the {move.tolerancePercent}% tolerance of{' '}
          {label(move.displacedId)} ({move.displacedScore.toFixed(4)}).
        </li>
      ))}
    </ul>
  );
}

function playbackProblem(candidate: Candidate, policy: Policy): string | null {
  switch (candidate.playbackProblem) {
    case 'dead':
      return 'the playback check failed';
    case 'black':
      return 'the check detected a black screen';
    case 'bitrate-floor':
      return `the measured bitrate (${candidate.bitrateKbps} kbps) is below the ${policy.minBitrateKbps} kbps minimum`;
    case 'no-audio':
      return 'the check found no audio to play';
    case null:
      return null;
  }
}

export function eligibilityProblems(candidate: Candidate, policy: Policy): string {
  const problems: string[] = [];
  const playback = playbackProblem(candidate, policy);
  if (playback) problems.push(playback);
  const picture =
    candidate.width > 0 || candidate.height > 0
      ? `the ${candidate.width} × ${candidate.height} picture`
      : 'no measured picture';
  if (candidate.belowResolution) {
    problems.push(`${picture} does not clear the ${policy.minResolution} minimum`);
  }
  if (candidate.overResolution) {
    problems.push(`${picture} exceeds the ${policy.maxResolution} maximum`);
  }
  return problems.join('; ');
}

function providerTier(candidate: Candidate): string {
  return candidate.providerTier === null ? 'unlisted' : `priority ${candidate.providerTier + 1}`;
}

function dropRate(candidate: Candidate): string {
  return candidate.dropsPerHour === null
    ? 'no observed playback'
    : `${candidate.dropsPerHour.toLocaleString(undefined, { maximumSignificantDigits: 4 })} drops per hour`;
}

function explanation(reason: RankingReason, winner: Candidate, other: Candidate, policy: Policy) {
  switch (reason) {
    case 'eligibility':
      return `The lower-ranked stream fails an eligibility check: ${eligibilityProblems(other, policy)}. It needs to pass all playback and resolution checks before score can move it ahead.`;
    case 'playback':
      return `Neither stream clears every requirement, but the higher-ranked stream plays. For the other stream, ${playbackProblem(other, policy)}. A passing playback check would remove this difference.`;
    case 'drop-rate':
      return `The lower-ranked stream exceeded the ${policy.maxDropsPerHour} drops per hour limit (${dropRate(other)}, versus ${dropRate(winner)} for the higher-ranked stream). A lower observed drop rate or a different limit can remove the demotion.`;
    case 'alias-order':
      return `Match step ${winner.stepOrder + 1} comes before step ${other.stepOrder + 1}. Changing the rule’s match order can change which stream leads.`;
    case 'provider-order':
      return `The configured provider order favors the higher-ranked stream (${providerTier(winner)} versus ${providerTier(other)}). Change provider priorities or choose another ordering mode to remove that advantage.`;
    case 'measured-bitrate':
      return `The higher-ranked stream has a measured bitrate (${winner.bitrateKbps} kbps); the other has no reading. A new bitrate measurement could remove this difference.`;
    case 'observed-playback':
      return `Only the higher-ranked stream has been observed playing. With stability weight set to ${policy.stabilityWeight}, playback history takes priority. Watching or soaking the other stream can provide that evidence.`;
    case 'preferred-language':
      return `A tagged ${policy.preferredAudioLanguage} audio track adds ${winner.languageBonus.toFixed(2)} to the higher-ranked stream for ordering. A matching track on the other stream, a different language preference, or a larger score gap can change this.`;
    case 'quality-score':
      return other.languageBonus > winner.languageBonus
        ? `The higher quality score wins even with a ${other.languageBonus.toFixed(2)} language bonus for the other stream. If adjusted scores tie, the higher quality score wins. New measurements or different scoring weights can change the score.`
        : 'The higher quality score wins. New measurements or different scoring weights can change the score.';
    case 'stream-id':
      return `The ranking criteria tie, so the lower stream ID wins (${winner.streamId} before ${other.streamId}). Earlier criteria must differ for the ID to stop deciding.`;
    case 'tie':
      return 'All criteria tie, including the stream ID.';
  }
}

export function WhyThisOrder({
  ranking,
  content,
  totalHits,
  label,
}: {
  ranking: RankingDecision;
  content?: ContentOrderDecision;
  totalHits?: number;
  label: (id: number) => string;
}) {
  const { candidates } = ranking;
  if (candidates.length === 0) return null;
  return (
    <details className="mt-3 rounded-lg border border-[var(--color-line)] p-3 text-sm">
      <summary className="cursor-pointer font-medium">Why this order</summary>
      {content && <p className="mt-2">{describeContentOrder(content, label)}</p>}
      <p className="mt-2 text-[var(--color-muted)]">
        This explains the technical rank of checked candidates. The order written to Dispatcharr can
        differ because of content, assignment, removal, and backup rules.
        {totalHits !== undefined && totalHits > candidates.length
          ? ` Only ${candidates.length} of ${totalHits} candidates were ranked.`
          : ''}
      </p>
      {candidates.length === 1 ? (
        <p className="mt-2">Only one stream was ranked, so there is no comparison.</p>
      ) : (
        <ul className="mt-2 space-y-3">
          {candidates.slice(1).map((candidate, i) => {
            const previous = candidates[i];
            if (!previous || !candidate.againstPrevious) return null;
            return (
              <li key={candidate.streamId}>
                <RankComparison
                  ranking={ranking}
                  winner={previous}
                  other={candidate}
                  reason={candidate.againstPrevious}
                  higherLabel={`#${i + 1} ${label(previous.streamId)}`}
                  lowerLabel={`#${i + 2} ${label(candidate.streamId)}`}
                />
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}

export function RankComparison({
  ranking,
  winner,
  other,
  reason,
  higherLabel,
  lowerLabel,
}: {
  ranking: RankingDecision;
  winner: Candidate;
  other: Candidate;
  reason: RankingReason;
  higherLabel: string;
  lowerLabel: string;
}) {
  return (
    <>
      <p className="break-words">
        <strong>{higherLabel}</strong> ranks ahead of <strong>{lowerLabel}</strong>.
      </p>
      <p>{explanation(reason, winner, other, ranking.policy)}</p>
      <p className="tabular-nums">
        Quality scores: {winner.qualityScore.toFixed(4)} versus {other.qualityScore.toFixed(4)}.
      </p>
    </>
  );
}
