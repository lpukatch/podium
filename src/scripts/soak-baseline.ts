import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { soakStream } from '../lib/probe';
import {
  matchingSoakLoops,
  SOAK_CONTENT_MIN_WINDOW_SECONDS,
  type SoakLoopCandidate,
} from '../lib/soak-visual';

// The caller supplies an FFmpeg executable (or a resource-reporting wrapper).
// Each mode reads the same local fixture through the production soak path.
async function main() {
  const [fixture, ffmpegPath, mode, width, height, seconds, fingerprintFile] =
    process.argv.slice(2);
  const inputWidth = Number(width);
  const inputHeight = Number(height);
  const duration = Number(seconds);
  if (
    !fixture ||
    !ffmpegPath ||
    (mode !== 'copy' && mode !== 'sample' && mode !== 'seed' && mode !== 'early') ||
    ((mode === 'seed' || mode === 'early') && !fingerprintFile) ||
    [inputWidth, inputHeight, duration].some((value) => !Number.isSafeInteger(value) || value <= 0)
  ) {
    throw new Error(
      'Usage: soak-baseline <fixture.ts> <ffmpeg> <copy|sample|seed|early> <width> <height> <seconds> [fingerprint.json]',
    );
  }
  const knownLoop: SoakLoopCandidate | undefined =
    fingerprintFile && (mode === 'sample' || mode === 'early')
      ? JSON.parse(readFileSync(fingerprintFile, 'utf8'))
      : undefined;
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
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
      sampleVideo: mode !== 'copy' && { width: inputWidth, height: inputHeight },
      experimentalKnownLoop: mode === 'early' ? knownLoop : undefined,
      onConnect: () => {
        opens += 1;
      },
      onDisconnect: (ms) => {
        connectionMs += ms;
      },
    });
    const usage = process.cpuUsage(cpu);
    const observation = result.contentObservation;
    const loop = observation?.candidates.loop;
    const adequateLoop =
      loop &&
      !observation.candidates.freeze &&
      loop.windowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS
        ? loop
        : undefined;
    if (mode === 'seed') {
      if (!adequateLoop || !fingerprintFile)
        throw new Error('No adequate loop to use as a reference');
      writeFileSync(fingerprintFile, JSON.stringify(adequateLoop));
    }
    const verifiedRepeat = Boolean(
      adequateLoop && knownLoop && matchingSoakLoops(knownLoop, adequateLoop),
    );
    console.log(
      JSON.stringify({
        mode,
        opens,
        requests,
        connectionMs,
        nodeCpuMs: (usage.user + usage.system) / 1000,
        visual: result.diagnostics?.visual,
        coverage: result.diagnostics?.videoCoverage,
        completedObservation: Boolean(result.contentObservation),
        exitedEarly: Boolean(observation?.loopOnly),
        verifiedRepeat,
        confirmationMs: verifiedRepeat ? connectionMs : undefined,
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
