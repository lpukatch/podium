import { describe, expect, it, vi } from 'vitest';
import { DispatcharrClient } from './dispatcharr';
import { TeamarrClient } from './teamarr-client';
import { boundedResponse, CONTROL_RESPONSE_BYTES } from './upstream-body';

describe('bounded upstream responses', () => {
  it('preserves status and JSON within the cap', async () => {
    const response = await boundedResponse(
      new Response('{"ok":true}', {
        status: 201,
        headers: { 'x-test': 'kept' },
      }),
      64,
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('x-test')).toBe('kept');
    expect(await response.json()).toEqual({ ok: true });
  });

  it('preserves bodyless responses', async () => {
    expect((await boundedResponse(new Response(null, { status: 204 }), 4)).status).toBe(204);
  });

  it('cancels a body that exceeds the byte limit without a declared length', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel,
    });
    await expect(boundedResponse(new Response(body), 15)).rejects.toThrow('exceeds 15 bytes');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('refuses a declared oversized body before consuming it', async () => {
    const response = new Response('small', { headers: { 'content-length': '1000' } });
    await expect(boundedResponse(response, 10)).rejects.toThrow('exceeds 10 bytes');
  });

  it('counts UTF-8 bytes rather than characters', async () => {
    await expect(boundedResponse(new Response('éé'), 3)).rejects.toThrow('exceeds 3 bytes');
    expect(await (await boundedResponse(new Response('éé'), 4)).text()).toBe('éé');
  });

  it('replaces wire encoding headers with the decoded length', async () => {
    const rebuilt = await boundedResponse(
      new Response('plain', { headers: { 'content-encoding': 'gzip', 'content-length': '9' } }),
      64,
    );
    expect(rebuilt.headers.get('content-encoding')).toBeNull();
    expect(rebuilt.headers.get('content-length')).toBe('5');
    expect(await rebuilt.text()).toBe('plain');
  });

  it('keeps the Dispatcharr timeout active after headers arrive', async () => {
    vi.useFakeTimers();
    const readingBody = vi.fn();
    const aborted = vi.fn();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            signal?.addEventListener('abort', () => {
              aborted();
              controller.error(signal.reason);
            });
          },
          pull() {
            readingBody();
            // Leave the read pending until the request deadline aborts it.
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    });
    try {
      const client = new DispatcharrClient('http://dispatcharr.test', { apiKey: 'test' }, 200);
      const result = client.providers().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(readingBody).toHaveBeenCalledOnce();
      expect(aborted).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(200);
      expect(aborted).toHaveBeenCalledOnce();
      expect(await result).toMatchObject({
        name: 'TimeoutError',
        message: 'Dispatcharr request timed out',
      });
    } finally {
      fetch.mockRestore();
      vi.useRealTimers();
    }
  });

  it('bounds Dispatcharr login and Teamarr bodies through their clients', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response('x'.repeat(CONTROL_RESPONSE_BYTES + 1)));
    // The exact message: a substring like 'exceeds' would also match some
    // reach failure, and the point here is which failure fired.
    const oversized = `Upstream response exceeds ${CONTROL_RESPONSE_BYTES} bytes`;
    try {
      await expect(
        new DispatcharrClient('http://d', { username: 'u', password: 'p' }).login(),
      ).rejects.toThrow(oversized);
      // Teamarr reached its server and got too much back — the limit error
      // survives, not the "Could not reach" wrong-address message.
      await expect(new TeamarrClient('http://t').rules()).rejects.toThrow(oversized);
    } finally {
      globalThis.fetch = original;
    }
  });
});
