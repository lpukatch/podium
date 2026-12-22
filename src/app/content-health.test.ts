// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { AttentionFinding } from '@/lib/attention';
import { AttentionInbox } from './attention-inbox';
import { StreamContent } from './content-health';

it('labels stream actions and announces the result of an assigned-stream recheck', async () => {
  const fetchReport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ reports: [] }));
  vi.stubGlobal('fetch', fetchReport);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(StreamContent, {
          channelId: 7,
          row: { id: 4, raw: 'Sports HD', assigned: true, lastSoak: null, holdingScreenAt: 1000 },
          now: 1500,
          onChanged: vi.fn(),
        }),
      );
    });
    expect(container.querySelector('fieldset legend')?.textContent).toBe(
      'Video content on Sports HD',
    );
    expect(container.textContent).toContain('Holding screen reported');
    expect(container.textContent).toContain('No ranking penalty is applied');
    const recheck = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Recheck content on Sports HD"]',
    );
    expect(recheck).not.toBeNull();
    await act(async () => recheck?.click());
    expect(fetchReport).toHaveBeenCalledWith(
      '/api/playback-reports',
      expect.objectContaining({
        body: JSON.stringify({ channelId: 7, streamId: 4, symptom: 'content_recheck' }),
      }),
    );
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Recheck requested');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('announces that a finding moved to the hidden list after its active row disappears', async () => {
  const now = Date.now();
  const finding: AttentionFinding = {
    channelId: 7,
    channel: 'Sports',
    groupId: null,
    kind: 'loop',
    group: 'reliability',
    evidence: 'Matching frames',
    content: {
      kind: 'loop',
      label: 'Suspected loop',
      observedAt: now,
      expiresAt: now + 60_000,
      evidence: 'Matching frames',
      streamId: 4,
      stream: 'Sports HD',
      primary: true,
      usableAlternative: false,
      intentional: false,
    },
  };
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          findings: [
            finding,
            {
              channelId: 8,
              channel: 'News',
              groupId: null,
              kind: 'no-backup',
              group: 'coverage',
              evidence: 'No other streams',
            } satisfies AttentionFinding,
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(
        Response.json({ findings: [{ ...finding, hidden: { until: null } }] }),
      ),
  );
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    const renderInbox = (filter: '' | 'playback') =>
      act(async () =>
        root.render(
          createElement(AttentionInbox, { revision: 0, filter, onFilterChange: vi.fn() }),
        ),
      );
    await renderInbox('');
    expect(container.textContent).toContain('News');
    await renderInbox('playback');
    expect(container.textContent).not.toContain('News');
    const exemption = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Intentional-loop exemption for Sports HD on Sports"]',
    );
    expect(exemption).not.toBeNull();
    await act(async () => exemption?.click());
    expect(container.contains(exemption)).toBe(false);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'The finding moves to the hidden list',
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
