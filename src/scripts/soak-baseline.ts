import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { soakStream } from '../lib/probe';

// The caller supplies an FFmpeg executable (or a resource-reporting wrapper).
// Each mode reads the same local fixture through the production soak path.
async function main() {
  const [fixture, ffmpegPath, mode, width, height, seconds] = process.argv.slice(2);
  const inputWidth = Number(width);
  const inputHeight = Number(height);
  const duration = Number(seconds);
  if (
    !fixture ||
    !ffmpegPath ||
    (mode !== 'copy' && mode !== 'sample') ||
    [inputWidth, inputHeight, duration].some((value) => !Number.isSafeInteger(value) || value <= 0)
  ) {
    throw new Error(
      'Usage: soak-baseline <fixture.ts> <ffmpeg> <copy|sample> <width> <height> <seconds>',
    );
  }
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'video/mp2t' });
    const input = createReadStream(fixture);
    input.on('error', () => response.destroy());
    response.on('close', () => input.destroy());
    input.pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture server port');
    let opens = 0;
    let connectionMs = 0;
    const cpu = process.cpuUsage();
    const result = await soakStream(`http://127.0.0.1:${address.port}/fixture.ts`, {
      ffmpegPath,
      seconds: duration,
      maxDeadConnections: 1,
      sampleVideo: mode === 'sample' && { width: inputWidth, height: inputHeight },
      onConnect: () => {
        opens += 1;
      },
      onDisconnect: (ms) => {
        connectionMs += ms;
      },
    });
    const usage = process.cpuUsage(cpu);
    console.log(
      JSON.stringify({
        mode,
        opens,
        connectionMs,
        nodeCpuMs: (usage.user + usage.system) / 1000,
        visual: result.diagnostics?.visual,
        coverage: result.diagnostics?.videoCoverage,
        completedObservation: Boolean(result.contentObservation),
        drops: result.drops,
        failedDials: result.failedDials,
      }),
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
