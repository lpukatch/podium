'use client';

import { useEffect, useRef, useState } from 'react';
import {
  CHANNEL_ACTIONS,
  type ChannelAction,
  PALETTE_QUERY_LIMIT,
  type PaletteChannel,
  type PaletteResults,
  type PaletteStream,
} from '@/lib/palette-search';

const actionLabels: Record<ChannelAction, string> = {
  check: 'Check this channel',
  soak: 'Soak every stream',
  rules: 'Edit channel rules',
  history: 'View reorder history',
};
const control =
  'shrink-0 rounded-lg border border-[var(--color-line)] px-3 py-2 text-sm hover:border-[var(--color-accent)]';

interface Option {
  id: string;
  label: string;
  detail?: string;
  select: () => void;
}

export function CommandPalette({
  query,
  currentChannel,
  onOpen,
  onClose,
  onQuery,
  onChannel,
}: {
  query: string | null;
  currentChannel: PaletteChannel | null;
  onOpen: () => void;
  onClose: () => void;
  onQuery: (query: string) => void;
  onChannel: (channel: PaletteChannel, action?: ChannelAction) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [selection, setSelection] = useState<PaletteChannel | PaletteStream | null>(null);
  const [active, setActive] = useState(0);
  const [result, setResult] = useState<{ term: string; data: PaletteResults | null } | null>(null);
  const open = query !== null;
  const term = query?.trim() ?? '';

  useEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    el.showModal();
    input.current?.focus();
    return () => {
      el.close();
      const previous = returnFocus.current;
      if (previous?.isConnected && previous !== document.body) previous.focus();
      else launcher.current?.focus();
      setSelection(null);
      setActive(0);
      setResult(null);
    };
  }, [open]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== 'k'
      )
        return;
      event.preventDefault();
      if (event.repeat) return;
      if (open) onClose();
      else onOpen();
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [open, onOpen, onClose]);

  useEffect(() => {
    if (!open || term.length < 2) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(term)}`, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data: PaletteResults = await response.json();
        if (!signal.aborted) setResult({ term, data });
      } catch {
        if (!signal.aborted) setResult({ term, data: null });
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, term]);

  const updateQuery = (value: string) => {
    if (value.trim() !== term) setResult(null);
    setSelection(null);
    setActive(0);
    onQuery(value);
  };

  const choose = (row: PaletteChannel | PaletteStream) => {
    setSelection(row);
    setActive(0);
    input.current?.focus();
  };

  const channelOption = (channel: PaletteChannel): Option => ({
    id: `channel-${channel.id}`,
    label: channel.name,
    detail: [channel.group || 'Ungrouped', channel.alias && `Alias: ${channel.alias}`]
      .filter(Boolean)
      .join(' · '),
    select: () => choose(channel),
  });
  const search = result?.term === term ? result : null;
  const data = search?.data;
  const commandChannel =
    selection && 'backups' in selection ? selection : !term ? currentChannel : null;
  let options: Option[] = [];
  let message = '';
  if (selection && 'channels' in selection) {
    options = selection.channels.map(channelOption);
    message = options.length
      ? `Matching assigned channels${selection.channelCount > options.length ? ' (first 12 shown)' : ''}`
      : 'No assigned channel matches this search.';
  } else if (commandChannel) {
    options = [
      { id: 'open', label: 'Open channel', select: () => onChannel(commandChannel) },
      ...CHANNEL_ACTIONS.map((action) => ({
        id: action,
        label: actionLabels[action],
        select: () => onChannel(commandChannel, action),
      })),
    ];
  } else if (data) {
    options = [
      ...data.channels.map(channelOption),
      ...data.providers.map((provider) => ({
        id: `provider-${provider.id}`,
        label: provider.name,
        detail: 'Provider · show channels and streams',
        select: () => updateQuery(`provider:${provider.id}`),
      })),
      ...data.streams.map((stream) => ({
        id: `stream-${stream.id}`,
        label: stream.name,
        detail: ['Stream', stream.provider, stream.group].filter(Boolean).join(' · '),
        select: () => choose(stream),
      })),
    ];
    message =
      data.warning ??
      (options.length
        ? data.truncated
          ? 'Showing the first results. Narrow your search for more.'
          : ''
        : 'No results.');
  } else if (term.length >= 2) {
    message = search ? 'Could not search. Edit the query to try again.' : 'Searching…';
  } else {
    message = 'Enter at least two characters to search.';
  }
  const selectedIndex = Math.min(active, options.length - 1);
  const selected = options[selectedIndex];

  return (
    <>
      <button
        ref={launcher}
        type="button"
        className={control}
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+k Meta+k"
        onClick={onOpen}
      >
        Search{' '}
        <kbd className="ml-1 hidden text-xs text-[var(--color-muted)] md:inline">Ctrl/⌘ K</kbd>
      </button>
      <dialog
        ref={dialog}
        aria-labelledby="palette-heading"
        className="fixed inset-x-0 top-[10vh] mx-auto max-h-[80dvh] w-[calc(100%_-_2rem)] max-w-xl overflow-y-auto rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] p-4 text-[var(--color-ink)] shadow-xl backdrop:bg-black/60"
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
      >
        {open && (
          <>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 id="palette-heading" className="font-semibold">
                Search and commands
              </h2>
              <button type="button" className={control} onClick={onClose}>
                Close
              </button>
            </div>
            <input
              ref={input}
              role="combobox"
              aria-label="Search channels, aliases, providers and streams"
              aria-expanded={options.length > 0}
              aria-controls="palette-options"
              aria-activedescendant={selected && `palette-option-${selected.id}`}
              autoComplete="off"
              maxLength={PALETTE_QUERY_LIMIT}
              value={query}
              placeholder="Search or try is:dead backups:0"
              className="w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 focus:border-[var(--color-accent)]"
              onChange={(event) => updateQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || !selected) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  selected.select();
                } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  const direction = event.key === 'ArrowDown' ? 1 : -1;
                  const next = (selectedIndex + direction + options.length) % options.length;
                  setActive(next);
                  document
                    .getElementById(`palette-option-${options[next]?.id}`)
                    ?.scrollIntoView({ block: 'nearest' });
                }
              }}
            />
            {selection ? (
              <div className="mt-3 flex items-center gap-2">
                <button
                  type="button"
                  className={control}
                  onClick={() => {
                    setSelection(null);
                    setActive(0);
                    input.current?.focus();
                  }}
                >
                  Back
                </button>
                <p className="min-w-0 break-words font-medium">{selection.name}</p>
              </div>
            ) : (
              <p className="mt-2 text-xs text-[var(--color-muted)]">
                Combine <code>is:dead</code>, <code>is:unstable</code>, <code>is:unmeasured</code>,{' '}
                <code>provider:</code>, <code>backups:0</code>, <code>resolution:1080p</code> and{' '}
                <code>group:</code>. Use quotes around names with spaces. Backups count assigned
                streams after the first; resolution and status use cached measurements.
              </p>
            )}
            {!selection && commandChannel && (
              <p className="mt-3 font-medium">{commandChannel.name}</p>
            )}
            <p role="status" className="mt-2 text-sm text-[var(--color-muted)]">
              {message}
            </p>
            <div
              id="palette-options"
              role="listbox"
              aria-label="Search results and commands"
              className="mt-2 max-h-[45dvh] overflow-y-auto"
            >
              {options.map((option, index) => (
                <button
                  key={option.id}
                  id={`palette-option-${option.id}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === selectedIndex}
                  className={`block w-full rounded-lg px-3 py-2 text-left hover:bg-[var(--color-accent-soft)] ${index === selectedIndex ? 'bg-[var(--color-accent-soft)]' : ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    option.select();
                    input.current?.focus();
                  }}
                >
                  <span className="block break-words">{option.label}</span>
                  {option.detail && (
                    <span className="block break-words text-xs text-[var(--color-muted)]">
                      {option.detail}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs text-[var(--color-muted)]">
              ↑ ↓ to select · Enter to open · Esc to close. Copy the address to share this search.
            </p>
          </>
        )}
      </dialog>
    </>
  );
}
