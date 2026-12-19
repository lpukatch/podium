// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PlaybackReports } from './playback-reports';

const report = {
  id: 1,
  symptom: 'looping',
  streamId: 2,
  lastSeenAt: '2026-12-15T00:00:00Z',
  occurrences: 1,
  status: 'queued',
};

async function withReports(
  fetchReports: typeof fetch,
  test: (container: HTMLElement) => Promise<void>,
) {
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
    await test(container);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

it('keeps a newly queued diagnostic visible when the initial report list arrives late', async () => {
  const initial = Promise.withResolvers<Response>();
  const poll = Promise.withResolvers<Response>();
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValueOnce(Response.json({ reports: [report] }))
    .mockReturnValueOnce(poll.promise);

  await withReports(fetchReports, async (container) => {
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
  });
});

it.each([
  ['a service error', () => new Response(null, { status: 503 })],
  ['a response missing the report list', () => Response.json({})],
] as const)(
  'recovers a queued diagnostic after the initial read gets %s',
  async (_reason, failedRead) => {
    const fetchReports = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(failedRead())
      .mockResolvedValueOnce(Response.json({ reports: [report] }))
      .mockResolvedValueOnce(Response.json({ reports: [{ ...report, status: 'running' }] }));

    await withReports(fetchReports, async (container) => {
      expect(fetchReports).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toContain('Diagnostic queued');

      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(container.textContent).toContain('Diagnostic queued');

      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(fetchReports).toHaveBeenCalledTimes(3);
      expect(container.textContent).toContain('Diagnostic running');
    });
  },
);

it('stops retrying after the report list loads successfully with no diagnostics', async () => {
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError('Network error'))
    .mockResolvedValueOnce(Response.json({ reports: [] }));

  await withReports(fetchReports, async () => {
    await act(async () => vi.advanceTimersByTimeAsync(15000));
    expect(fetchReports).toHaveBeenCalledTimes(2);
  });
});

it.each([
  ['a network failure', () => Promise.reject(new TypeError('Network error'))],
  [
    'an HTML gateway error',
    () => Promise.resolve(new Response('<h1>Bad Gateway</h1>', { status: 502 })),
  ],
  [
    'a JSON service error',
    () => Promise.resolve(Response.json({ error: 'Service unavailable' }, { status: 503 })),
  ],
  ['a success response missing the report list', () => Promise.resolve(Response.json({}))],
] as const)('finds a saved diagnostic after %s without resubmitting', async (_reason, submit) => {
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ reports: [] }))
    .mockImplementationOnce(submit)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ reports: [report] }))
    .mockResolvedValueOnce(Response.json({ reports: [{ ...report, status: 'running' }] }));

  await withReports(fetchReports, async (container) => {
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    expect(fetchReports).toHaveBeenNthCalledWith(
      3,
      '/api/playback-reports?channelId=1',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Could not confirm that the report was saved. Check the list before trying again.',
    );

    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain('Diagnostic queued');

    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain('Diagnostic running');
    expect(
      fetchReports.mock.calls.filter(([, options]) => options?.method === 'POST'),
    ).toHaveLength(1);
  });
});

const invalidReport = 'Invalid playback report.';

it('offers an explicit save action for a sampled holding-screen report', async () => {
  const sampleAt = Date.UTC(2026, 11, 19);
  const sampled = {
    ...report,
    symptom: 'holding_screen',
    status: 'complete',
    holdingSampleAt: sampleAt,
  };
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ reports: [sampled], references: [] }))
    .mockResolvedValueOnce(
      Response.json({
        reports: [{ ...sampled, holdingSampleAt: undefined }],
        references: [
          {
            id: 1,
            label: 'Sling',
            kind: 'static',
            capturedAt: sampleAt,
            enabled: true,
            lastMatchedAt: null,
          },
        ],
      }),
    );

  await withReports(fetchReports, async (container) => {
    const label = container.querySelector<HTMLInputElement>('input[name="label"]')!;
    label.value = 'Sling';
    await act(async () => {
      label.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const [, options] = fetchReports.mock.calls[1]!;
    expect(options?.method).toBe('PATCH');
    expect(JSON.parse(String(options?.body))).toEqual({
      channelId: 1,
      reportId: 1,
      sampleAt,
      label: 'Sling',
    });
    expect(container.textContent).toContain('Holding screen remembered.');
    expect(container.textContent).toContain('Saved holding screens (1)');
    expect(container.textContent).not.toContain('Remember holding screen');
  });
});

it.each([
  ['JSON', Response.json({ error: invalidReport }, { status: 400 }), invalidReport],
  ['HTML', new Response('<h1>Bad Request</h1>', { status: 400 }), 'Could not submit report.'],
] as const)('shows a %s rejection without a reload', async (_format, response, message) => {
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ reports: [] }))
    .mockResolvedValueOnce(response);

  await withReports(fetchReports, async (container) => {
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(
      fetchReports.mock.calls.map(([url, options]) => [url, options?.method ?? 'GET']),
    ).toEqual([
      ['/api/playback-reports?channelId=1', 'GET'],
      ['/api/playback-reports', 'POST'],
    ]);
  });
});

it('keeps a saved report when an in-flight poll returns an older list', async () => {
  const submission = Promise.withResolvers<Response>();
  const poll = Promise.withResolvers<Response>();
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ reports: [report] }))
    .mockReturnValueOnce(submission.promise)
    .mockReturnValueOnce(poll.promise);

  await withReports(fetchReports, async (container) => {
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(fetchReports).toHaveBeenCalledTimes(3);

    await act(async () => {
      submission.resolve(Response.json({ reports: [{ ...report, occurrences: 2 }] }));
    });
    expect(container.textContent).toContain('2 reports');

    await act(async () => {
      poll.resolve(Response.json({ reports: [report] }));
    });
    expect(container.textContent).toContain('2 reports');
  });
});

it('keeps a diagnostic running when an older poll returns queued after a newer poll', async () => {
  const older = Promise.withResolvers<Response>();
  const newer = Promise.withResolvers<Response>();
  const fetchReports = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ reports: [report] }))
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(newer.promise);

  await withReports(fetchReports, async (container) => {
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(fetchReports).toHaveBeenCalledTimes(3);

    await act(async () => {
      newer.resolve(Response.json({ reports: [{ ...report, status: 'running' }] }));
    });
    expect(container.textContent).toContain('Diagnostic running');

    await act(async () => {
      older.resolve(Response.json({ reports: [report] }));
    });
    expect(container.textContent).toContain('Diagnostic running');
  });
});

it.each([
  ['a service error', () => new Response(null, { status: 503 })],
  ['a response with a non-array report list', () => Response.json({ reports: {} })],
] as const)(
  'applies an older successful poll after a newer poll gets %s',
  async (_reason, failedRead) => {
    const older = Promise.withResolvers<Response>();
    const newer = Promise.withResolvers<Response>();
    const fetchReports = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ reports: [report] }))
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);

    await withReports(fetchReports, async (container) => {
      await act(async () => vi.advanceTimersByTimeAsync(10000));
      expect(fetchReports).toHaveBeenCalledTimes(3);

      await act(async () => {
        newer.resolve(failedRead());
      });
      expect(container.textContent).toContain('Diagnostic queued');

      await act(async () => {
        older.resolve(Response.json({ reports: [{ ...report, status: 'running' }] }));
      });
      expect(container.textContent).toContain('Diagnostic running');
    });
  },
);
