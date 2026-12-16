// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PlaybackReports } from './playback-reports';

it('keeps a newly queued diagnostic visible when the initial report list arrives late', async () => {
  const initial = Promise.withResolvers<Response>();
  const poll = Promise.withResolvers<Response>();
  const report = {
    id: 1,
    symptom: 'looping',
    streamId: 2,
    lastSeenAt: '2026-12-15T00:00:00Z',
    occurrences: 1,
    status: 'queued',
  };
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValueOnce(Response.json({ reports: [report] }))
    .mockReturnValueOnce(poll.promise);
  vi.stubGlobal('fetch', fetchReports);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        createElement(PlaybackReports, { channelId: 1, streams: [{ id: 2, name: 'HD' }] }),
      );
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    expect(container.textContent).toContain('Diagnostic queued');

    await act(async () => {
      initial.resolve(Response.json({ reports: [] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain('Diagnostic queued');

    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetchReports).toHaveBeenCalledTimes(3);
    await act(async () => {
      poll.resolve(Response.json({ reports: [{ ...report, status: 'running' }] }));
    });
    expect(container.textContent).toContain('Diagnostic running');
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
