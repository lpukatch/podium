import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { HOLDING_LABEL_LIMIT } from '@/lib/holding-screens';
import { readJson } from '@/lib/http-body';
import { isPlaybackSymptom } from '@/lib/playback-reports';
import { snapshot } from '@/lib/server/state';
import { Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

function reportList(store: Store, channelId: number) {
  return NextResponse.json({
    reports: store.playbackReports(channelId),
    references: store.holdingReferences(),
  });
}

export function GET(request: Request) {
  const channelId = Number(new URL(request.url).searchParams.get('channelId'));
  if (!Number.isSafeInteger(channelId) || channelId <= 0) {
    return NextResponse.json({ error: 'Invalid channel.' }, { status: 400 });
  }
  const store = new Store(loadConfig().dbPath);
  try {
    return reportList(store, channelId);
  } finally {
    store.close();
  }
}

export async function POST(request: Request) {
  const read = await readJson<{
    channelId?: number;
    streamId?: number | null;
    symptom?: unknown;
  }>(request);
  if (!read.ok) return NextResponse.json({ error: read.message }, { status: read.status });
  const { channelId = 0, streamId = null, symptom } = read.value ?? {};
  if (
    !Number.isSafeInteger(channelId) ||
    channelId <= 0 ||
    (streamId !== null && (!Number.isSafeInteger(streamId) || streamId <= 0)) ||
    !isPlaybackSymptom(symptom) ||
    (streamId === null &&
      (symptom === 'content_recheck' || symptom === 'incorrect_content_finding'))
  ) {
    return NextResponse.json({ error: 'Invalid playback report.' }, { status: 400 });
  }

  const catalogue = await snapshot().catch(() => null);
  if (!catalogue) {
    return NextResponse.json(
      { error: 'Could not verify the channel. Try again.' },
      { status: 503 },
    );
  }
  const channel = catalogue.channels.find((row) => row.id === channelId);
  if (!channel || (streamId !== null && !channel.streams.includes(streamId))) {
    return NextResponse.json({ error: 'Channel or assigned stream not found.' }, { status: 404 });
  }

  const store = new Store(loadConfig().dbPath);
  try {
    const streamHash = catalogue.streams.find(({ id }) => id === streamId)?.streamHash;
    store.reportPlayback({ channelId, streamId, symptom }, streamHash);
    return reportList(store, channelId);
  } finally {
    store.close();
  }
}

export async function PATCH(request: Request) {
  const read = await readJson<{
    channelId?: number;
    reportId?: number;
    sampleAt?: number;
    label?: unknown;
    referenceId?: number;
    enabled?: boolean | null;
  }>(request);
  if (!read.ok) return NextResponse.json({ error: read.message }, { status: read.status });
  const {
    channelId = 0,
    reportId = 0,
    sampleAt = 0,
    label,
    referenceId,
    enabled,
  } = read.value ?? {};
  if (!Number.isSafeInteger(channelId) || channelId <= 0) {
    return NextResponse.json({ error: 'Invalid channel.' }, { status: 400 });
  }
  if (referenceId !== undefined) {
    if (
      !Number.isSafeInteger(referenceId) ||
      referenceId <= 0 ||
      (typeof enabled !== 'boolean' && enabled !== null)
    ) {
      return NextResponse.json({ error: 'Invalid holding-screen reference.' }, { status: 400 });
    }
    const store = new Store(loadConfig().dbPath);
    try {
      if (!store.updateHoldingReference(referenceId, enabled)) {
        return NextResponse.json({ error: 'Reference not found.' }, { status: 404 });
      }
      return reportList(store, channelId);
    } finally {
      store.close();
    }
  }
  const name = typeof label === 'string' ? label.trim() : '';
  if (
    !name ||
    name.length > HOLDING_LABEL_LIMIT ||
    !Number.isSafeInteger(reportId) ||
    reportId <= 0 ||
    !Number.isSafeInteger(sampleAt) ||
    sampleAt <= 0
  ) {
    return NextResponse.json(
      { error: 'A reference label and a recent sample are required.' },
      { status: 400 },
    );
  }
  const catalogue = await snapshot().catch(() => null);
  if (!catalogue) {
    return NextResponse.json(
      { error: 'Could not verify the channel. Try again.' },
      { status: 503 },
    );
  }
  const channel = catalogue.channels.find((row) => row.id === channelId);
  if (!channel) return NextResponse.json({ error: 'Channel not found.' }, { status: 404 });
  const assigned = new Set(channel.streams);
  const identities = new Map(
    catalogue.streams
      .filter((stream) => assigned.has(stream.id))
      .map((stream) => [stream.id, stream.streamHash]),
  );
  const store = new Store(loadConfig().dbPath);
  try {
    const outcome = store.rememberHoldingScreen(channelId, reportId, sampleAt, name, identities);
    if (outcome !== 'saved') {
      return NextResponse.json(
        {
          error:
            outcome === 'full'
              ? 'The reference library is full. Delete a reference before adding another.'
              : 'This sample is no longer available. Submit a fresh holding-screen report.',
        },
        { status: 409 },
      );
    }
    return reportList(store, channelId);
  } finally {
    store.close();
  }
}
