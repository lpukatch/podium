// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { describeSettings, GROUPS } from '@/lib/settings';
import { SettingsView } from './settings-view';

/**
 * The mobile-keyboard half of the negative-penalty fix (#658).
 *
 * The Settings API accepting negative values is tested at the route; this pins
 * the other half: a signed field has to keep the standard keyboard, because
 * `inputMode="numeric"` opens digit pads on mobile that carry no minus sign --
 * which is how the −100,000 to −1 range became unenterable on a phone in the
 * first place. A non-negative field keeps the digit pad.
 */
it('keeps the numeric keypad off signed penalty fields and on non-negative ones', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetchMock = vi.fn<typeof fetch>((input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === '/api/settings') {
      return Promise.resolve(
        Response.json({
          fields: describeSettings({}, {}),
          groups: GROUPS,
          effective: { dryRun: true, hasCredentials: false },
        }),
      );
    }
    // The connect panel polls its own endpoint; it treats failure as a note.
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  });
  vi.stubGlobal('fetch', fetchMock);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(SettingsView, {}));
    });
    const penaltyInput = (key: string) =>
      container.querySelector<HTMLInputElement>(`#settings-field-${key} input`);
    expect(penaltyInput('PODIUM_TEAMARR_LOOP_PENALTY')?.getAttribute('inputmode')).toBeNull();
    expect(penaltyInput('PODIUM_TEAMARR_FREEZE_PENALTY')?.getAttribute('inputmode')).toBeNull();
    expect(penaltyInput('PODIUM_AUTO_ASSIGN_MAX')?.getAttribute('inputmode')).toBe('numeric');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
