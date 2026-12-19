// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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
