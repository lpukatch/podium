import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { readJson } from '@/lib/http-body';
import { isPlaybackSymptom } from '@/lib/playback-reports';
import { snapshot } from '@/lib/server/state';
import { Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

function openReports(channelId: number) {
  const store = new Store(loadConfig().dbPath);
  try {
    return store.playbackReports(channelId);
  } finally {
    store.close();
  }
}

export function GET(request: Request) {
  const channelId = Number(new URL(request.url).searchParams.get('channelId'));
  if (!Number.isSafeInteger(channelId) || channelId <= 0) {
    return NextResponse.json({ error: 'Invalid channel.' }, { status: 400 });
  }
  return NextResponse.json({ reports: openReports(channelId) });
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
    store.reportPlayback({ channelId, streamId, symptom });
    return NextResponse.json({ reports: store.playbackReports(channelId) });
  } finally {
    store.close();
  }
}
