'use client';

import { useEffect, useState } from 'react';
import {
  CHANNEL_VIEW_KEYS,
  type ChannelView,
  readChannelView,
  writeChannelView,
} from '@/lib/channel-view';

interface SavedView {
  name: string;
  criteria: string;
}

const STORAGE_KEY = 'podium.saved-channel-views.v1';
const button =
  'rounded-lg border border-[var(--color-line)] px-3 py-1.5 text-sm hover:border-[var(--color-accent)] disabled:opacity-50';

function readViews(): SavedView[] {
  const raw = localStorage.getItem(STORAGE_KEY);
  const data: unknown = raw === null ? [] : JSON.parse(raw);
  if (
    !Array.isArray(data) ||
    data.some((item) => typeof item?.name !== 'string' || typeof item?.criteria !== 'string')
  ) {
    throw new Error('Cannot read saved views.');
  }
  return data;
}

function readCriteria(criteria: string) {
  const params = new URLSearchParams(criteria);
  for (const key of params.keys()) {
    if (!CHANNEL_VIEW_KEYS.includes(key)) return null;
  }
  return readChannelView(params);
}

const nameKey = (name: string) => name.trim().toLowerCase();

export function SavedChannelViews({
  view,
  onOpen,
}: {
  view: ChannelView;
  onOpen: (view: ChannelView) => void;
}) {
  const [views, setViews] = useState<SavedView[]>([]);
  const [selected, setSelected] = useState('');
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const chosen = views.find((entry) => entry.name === selected);
  const criteria = chosen ? readCriteria(chosen.criteria) : null;

  useEffect(() => {
    const refresh = () => {
      try {
        setViews(readViews());
      } catch {
        setMessage('Saved views are unavailable in this browser.');
      }
    };
    refresh();
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY || event.key === null) refresh();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const save = (operation: 'create' | 'rename' | 'update' | 'delete') => {
    try {
      const current = readViews();
      const index = current.findIndex((entry) => entry.name === selected);
      if (operation !== 'create' && index === -1) {
        setViews(current);
        setMessage('That view is no longer saved. Select another view.');
        return;
      }
      const nextName = operation === 'create' || operation === 'rename' ? name.trim() : selected;
      if (!nextName) {
        setMessage('Enter a name for this view.');
        return;
      }
      if (
        (operation === 'create' || operation === 'rename') &&
        current.some(
          (entry, position) =>
            (operation === 'create' || position !== index) &&
            nameKey(entry.name) === nameKey(nextName),
        )
      ) {
        setMessage('A view with that name already exists.');
        return;
      }
      const params = new URLSearchParams();
      writeChannelView(params, view);
      if (operation === 'create') current.push({ name: nextName, criteria: params.toString() });
      else if (operation === 'delete') current.splice(index, 1);
      else if (operation === 'rename') current[index] = { ...current[index]!, name: nextName };
      else current[index] = { name: nextName, criteria: params.toString() };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
      setViews(current);
      setSelected(operation === 'delete' ? '' : nextName);
      setName(operation === 'delete' ? '' : nextName);
      setMessage(operation === 'delete' ? 'View deleted.' : 'View saved.');
    } catch {
      setMessage('Could not save changes in this browser.');
    }
  };

  return (
    <section className="mt-4 border-t border-[var(--color-line)] pt-3" aria-label="Saved views">
      <p className="text-sm font-medium">Saved views</p>
      <p className="mb-2 text-xs text-[var(--color-muted)]">
        Saved in this browser. Views store filters and sort order; matching channels can change.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Choose a saved view"
          className={button}
          value={chosen?.name ?? ''}
          onChange={(event) => {
            setSelected(event.target.value);
            setName(event.target.value);
            setMessage('');
          }}
        >
          <option value="">Choose a view</option>
          {views.map((entry) => (
            <option key={entry.name}>{entry.name}</option>
          ))}
        </select>
        <button
          type="button"
          className={button}
          disabled={!criteria}
          onClick={() => {
            if (criteria) onOpen(criteria);
          }}
        >
          Open
        </button>
        <input
          aria-label="Saved view name"
          className={`${button} min-w-0`}
          maxLength={80}
          placeholder="View name"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <button type="button" className={button} onClick={() => save('create')}>
          Save as new
        </button>
        <button type="button" className={button} disabled={!chosen} onClick={() => save('rename')}>
          Rename
        </button>
        <button type="button" className={button} disabled={!chosen} onClick={() => save('update')}>
          Update with current filters
        </button>
        <button type="button" className={button} disabled={!chosen} onClick={() => save('delete')}>
          Delete view
        </button>
      </div>
      {chosen && !criteria && (
        <p role="status" className="mt-2 text-sm">
          This view contains an unavailable filter and cannot be opened.
        </p>
      )}
      {message && (
        <p role="status" className="mt-2 text-sm">
          {message}
        </p>
      )}
    </section>
  );
}
