import { SOAK_CONTENT_EXPIRY_MS } from './soak-content';
import { describeSoakVideoCoverage } from './soak-visual';
import type { StoredSoakResult } from './store';

export type ContentKind = 'loop' | 'freeze' | 'holding-screen';

export interface ContentFinding {
  kind: ContentKind;
  label: string;
  evidence: string;
  observedAt: number;
  expiresAt: number;
  retryAt?: number;
  confirmed?: boolean;
  referenceMatch?: true;
}

export interface ContentOrderDecision {
  kind: 'loop' | 'freeze';
  demotedId: number;
  preferredId: number;
  expiresAt: number;
}

export function describeContentOrder(
  decision: ContentOrderDecision,
  label: (id: number) => string,
) {
  return `${label(decision.preferredId)} preferred ahead of ${label(decision.demotedId)} because independent checks confirmed a video ${decision.kind}.`;
}

export const CONTENT_RANKING_NOTE = 'Content checks are advisory. No ranking penalty is applied.';
export const CONTENT_ORDERING_NOTE =
  'Podium can prefer a playable backup when independent video checks confirm a fault on this channel.';
export const CONTENT_QUEUE_NOTE =
  'Rechecks wait for spare provider capacity, an available video sampler, and no active viewers. Pre-event holds can delay automatic checks until the event starts or the scheduled soak window.';

export function intentionalLoopKey(stream: { id: number; streamHash?: string }): string {
  return `intentional-loop:${JSON.stringify([stream.id, stream.streamHash ?? ''])}`;
}

export function describeContent(
  soak: StoredSoakResult | null | undefined,
  now: number,
  holdingScreenAt?: number,
) {
  const findings: ContentFinding[] = [];
  const health = soak?.contentHealth;
  const last = soak?.diagnostics;
  const previous = soak?.previousVideo;
  const sample = last?.visual
    ? {
        visual: last.visual,
        completedAt: soak!.completedAt,
        coverage: last.videoCoverage,
        observationId: soak!.observationId,
      }
    : previous;

  for (const kind of ['loop', 'freeze'] as const) {
    const fault = health?.[kind];
    if (fault && fault.expiresAt > now) {
      const { state, observedAt, expiresAt, retryAt, windowSeconds, periodSeconds, confidence } =
        fault;
      const evidence =
        kind === 'loop'
          ? `Estimated period ${periodSeconds}s; ${confidence}% frame match`
          : `${fault.seconds}s of matching frames`;
      findings.push({
        kind,
        label:
          state === 'recovering'
            ? `${kind === 'loop' ? 'Loop' : 'Freeze'} recovery pending`
            : `${state === 'confirmed' ? 'Confirmed' : 'Suspected'} ${kind}`,
        evidence: [
          evidence,
          windowSeconds !== undefined ? `${windowSeconds.toFixed(1)}s continuous sample` : null,
          state === 'recovering'
            ? 'One clean check; another comparable check is needed'
            : state === 'suspected'
              ? 'Waiting for an independent check'
              : 'Matched in independent checks',
        ]
          .filter(Boolean)
          .join(' · '),
        observedAt,
        expiresAt,
        retryAt,
        confirmed: state === 'confirmed',
      });
    } else if (
      sample?.visual?.kind === kind &&
      (!health || sample.observationId !== health.lastObservationId) &&
      sample.completedAt > (health?.lastObservedAt ?? -Infinity) &&
      sample.completedAt + SOAK_CONTENT_EXPIRY_MS > now
    ) {
      const visual = sample.visual;
      findings.push({
        kind,
        label: `Suspected ${kind}`,
        evidence: `${visual.kind === 'loop' ? `Estimated period ${visual.periodSeconds}s; ${visual.confidence}% frame match` : `${visual.seconds}s of matching frames`} · ${describeSoakVideoCoverage(sample.coverage, visual)} · Waiting for an independent check`,
        observedAt: sample.completedAt,
        expiresAt: sample.completedAt + SOAK_CONTENT_EXPIRY_MS,
      });
    }
  }

  const match = soak?.holdingScreenMatch;
  if (match && match.observedAt + SOAK_CONTENT_EXPIRY_MS > now) {
    findings.push({
      kind: 'holding-screen',
      label: `Matched holding screen: ${match.label}`,
      evidence: 'Saved artwork matched; a match alone does not confirm a fault',
      observedAt: match.observedAt,
      expiresAt: match.observedAt + SOAK_CONTENT_EXPIRY_MS,
      referenceMatch: true,
    });
  } else if (holdingScreenAt !== undefined && holdingScreenAt + SOAK_CONTENT_EXPIRY_MS > now) {
    findings.push({
      kind: 'holding-screen',
      label: 'Holding screen reported',
      evidence: 'Viewer report; the sampler has not identified the artwork',
      observedAt: holdingScreenAt,
      expiresAt: holdingScreenAt + SOAK_CONTENT_EXPIRY_MS,
    });
  }

  const fresh = soak && now < soak.completedAt + SOAK_CONTENT_EXPIRY_MS;
  const clear = health?.clear;
  const status = !soak
    ? 'Video unverified'
    : !fresh
      ? 'Video check out of date'
      : !last?.videoCoverage || last.videoCoverage.reason
        ? 'Latest video check unverified'
        : clear && now < clear.observedAt + SOAK_CONTENT_EXPIRY_MS
          ? 'Recently checked: no active fault in the tested range'
          : 'Recently sampled';
  return { findings, status };
}
