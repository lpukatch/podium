// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamSearch } from './stream-search';

function searchResponse(
  normalized: string,
  owners: number[] = [],
  claimedBy: string | null = null,
  containsFragment = false,
  sections = containsFragment ? [{ name: 'US East', count: 1 }] : [],
) {
  return Response.json({
    total: 1,
    truncated: false,
    groups: [
      {
        normalized,
        count: 2,
        providers: ['Provider C', 'Provider D'],
        samples: [`${normalized} HD`],
        claimedBy,
        claimedByChannelIds: owners,
        prefixes: [
          { name: 'US', count: 1 },
          { name: 'CA', count: 1 },
        ],
        containsFragment,
        sections,
      },
    ],
  });
}

describe('stream search', () => {
  let container: HTMLDivElement;
  let root: Root;
  const fetchStreams = vi.fn<typeof fetch>();
  const addContains = vi.fn<(needle: string) => void>();

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fetchStreams.mockReset();
    addContains.mockReset();
    vi.stubGlobal('fetch', fetchStreams);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        createElement(StreamSearch, {
          channelId: 71795,
          onAdd: vi.fn(),
          onAddContains: addContains,
        }),
      ),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function enter(value: string) {
    const input = container.querySelector('input')!;
    await act(async () => {
      // Set the DOM value without using React's value-tracking setter.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function waitForSearch() {
    await act(async () => vi.advanceTimersByTimeAsync(250));
  }

  it('keeps newer results when an older search succeeds late', async () => {
    const nbc = Promise.withResolvers<Response>();
    fetchStreams.mockReturnValueOnce(nbc.promise).mockResolvedValueOnce(searchResponse('CBS News'));

    await enter('NBC');
    await waitForSearch();
    await enter('CBS');
    expect(fetchStreams.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await waitForSearch();
    expect(container.textContent).toContain('CBS News');
    await act(async () => {
      nbc.resolve(searchResponse('NBC News'));
      // Let the fetch and body continuations finish before React flushes.
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain('CBS News');
    expect(container.textContent).not.toContain('NBC News');
  });

  it('keeps results cleared when an older search succeeds late', async () => {
    const abc = Promise.withResolvers<Response>();
    fetchStreams.mockReturnValueOnce(abc.promise);
    await enter('ABC');
    await waitForSearch();
    await enter('');
    expect(fetchStreams.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      abc.resolve(searchResponse('ABC News'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).not.toContain('ABC News');
    expect(container.textContent).not.toContain('+ alias');
  });

  it('keeps newer results when an older search fails late', async () => {
    const nbc = Promise.withResolvers<Response>();
    fetchStreams.mockReturnValueOnce(nbc.promise).mockResolvedValueOnce(searchResponse('CBS News'));

    await enter('NBC');
    await waitForSearch();
    await enter('CBS');
    await waitForSearch();
    expect(container.textContent).toContain('CBS News');
    await act(async () => {
      nbc.resolve(new Response(null, { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('CBS News');
  });

  it('retries the same search after a failure', async () => {
    fetchStreams.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fetchStreams.mockResolvedValueOnce(searchResponse('NBC News'));

    await enter('NBC');
    await waitForSearch();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not search streams',
    );

    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry',
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('searching');
    await waitForSearch();
    expect(fetchStreams.mock.calls.map(([url]) => url)).toEqual([
      '/api/streams?q=NBC',
      '/api/streams?q=NBC',
    ]);
    expect(container.querySelector('input')?.value).toBe('NBC');
    expect(container.textContent).toContain('NBC News');
  });

  it('keeps results and does not refetch after a whitespace-only edit', async () => {
    fetchStreams.mockResolvedValueOnce(searchResponse('NBC News'));
    await enter('NBC');
    await waitForSearch();
    expect(container.textContent).toContain('NBC News');

    await enter(' NBC ');
    expect(container.textContent).toContain('NBC News');
    await waitForSearch();
    expect(fetchStreams).toHaveBeenCalledTimes(1);
  });

  it('offers contains for a matching variant even when the displayed name does not match', async () => {
    fetchStreams.mockResolvedValueOnce(searchResponse('WRC-NBC-News-Washington', [], null, true));
    await enter(' nbc News ');
    await waitForSearch();

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-expanded]')?.click());
    const section = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.startsWith('US East'),
    );
    expect(section).toBeDefined();
    await act(async () => section?.click());
    expect(addContains).toHaveBeenCalledWith('@"US East" nbc News');
  });

  it('keeps alias narrowing available when the group has no contains fragment', async () => {
    fetchStreams.mockResolvedValueOnce(searchResponse('NBC News'));
    await enter('NBC News');
    await waitForSearch();

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-expanded]')?.click());
    expect(container.textContent).toContain('Alias for one region');
    expect(container.textContent).not.toContain('Contains “NBC News”');
  });

  it('offers section narrowing when contains is the only rule action', async () => {
    fetchStreams.mockResolvedValueOnce(
      searchResponse('NBC News Boston', [71795], 'This channel', true, [{ name: 'US', count: 1 }]),
    );
    await enter('NBC News');
    await waitForSearch();

    const disclosure = container.querySelector<HTMLButtonElement>('[aria-expanded]');
    expect(disclosure?.textContent).toContain('Narrow to a section or region');
    await act(async () => disclosure?.click());
    expect(container.textContent).toContain('Contains “NBC News”, only in:');
    expect(container.textContent).not.toContain('Alias for one region');
    const section = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.startsWith('US'),
    );
    await act(async () => section?.click());
    expect(addContains).toHaveBeenCalledWith('@US NBC News');
  });

  it('still offers an anywhere rule when no section can scope the fragment', async () => {
    fetchStreams.mockResolvedValueOnce(searchResponse('NBC News Boston', [71795], null, true, []));
    await enter('NBC News');
    await waitForSearch();

    const disclosure = container.querySelector<HTMLButtonElement>('[aria-expanded]');
    expect(disclosure?.textContent).toContain('Show contains rule');
    await act(async () => disclosure?.click());
    expect(container.textContent).not.toContain('only in:');
    const anywhere = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'anywhere',
    );
    await act(async () => anywhere?.click());
    expect(addContains).toHaveBeenCalledWith('NBC News');
  });

  it.each([
    {
      owners: [12, 71795],
      claimedBy: 'Another channel',
      label: 'claimed by this channel',
      disabled: true,
    },
    { owners: [12], claimedBy: '71795', label: 'claimed by 71795', disabled: false },
    { owners: [], claimedBy: null, label: null, disabled: false },
  ])(
    'shows the alias action for claims $owners',
    async ({ owners, claimedBy, label, disabled }) => {
      fetchStreams.mockResolvedValueOnce(searchResponse('NBC', owners, claimedBy));
      await enter('NBC');
      await waitForSearch();

      if (label) expect(container.textContent).toContain(label);
      else expect(container.textContent).not.toContain('claimed by');
      const alias = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === (disabled ? 'Already claimed' : '+ alias'),
      );
      expect(alias?.disabled).toBe(disabled);
      expect(container.textContent?.includes('Narrow to a section or region')).toBe(!disabled);
    },
  );
});
