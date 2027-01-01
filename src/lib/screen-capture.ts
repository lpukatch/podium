import { crc32, deflateSync } from 'node:zlib';
import type { HoldingFingerprint } from './holding-screens';

export const SCREEN_WIDTH = 360;
export const SCREEN_HEIGHT = 208;
export const SCREEN_REVIEW_TTL_MS = 7 * 86_400_000;
export const SCREEN_REVIEW_LIMIT = 128;

export interface ScreenCapture {
  capturedAt: number;
  fingerprint: HoldingFingerprint;
  png: Buffer;
}

export interface ScreenReviewSource {
  channel: string | null;
  programme: string | null;
  stream: string;
  provider: string;
}

export interface ScreenReviewGroup {
  id: number;
  captures: (ScreenReviewSource & { id: number; capturedAt: number })[];
}

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export function screenPng(pixels: Uint8Array): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SCREEN_WIDTH);
  header.writeUInt32BE(SCREEN_HEIGHT, 4);
  header[8] = 8; // Eight-bit grayscale.
  const scanlines = Buffer.alloc((SCREEN_WIDTH + 1) * SCREEN_HEIGHT);
  for (let y = 0; y < SCREEN_HEIGHT; y++) {
    const start = y * SCREEN_WIDTH;
    scanlines.set(pixels.subarray(start, start + SCREEN_WIDTH), y * (SCREEN_WIDTH + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
