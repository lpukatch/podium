# Video sampling cost in soaks

A soak holds a stream connection open to measure reliability. It can also decode video to look for freezes and repeated pictures. The sampler compares 9×8 grayscale images. Decoding the full-size input costs more than comparing the small images.

## Run the comparison

Run this command on Linux with Node 26 and FFmpeg with `libx265`:

```sh
node .ci/scripts/benchmark-soak-video.mjs
```

The benchmark creates 24-second, 60 fps, 10-bit HEVC transport streams at 1080p and 2160p. It uses four fixtures: a static slate, a six-second animation, the same animation with a six-second keyframe interval, and non-repeating motion with changing scenes. It deletes the temporary media when the run ends.

Each fixture runs three ways: transport copy only, the normal sampler, and the same sampler with keyframe-only decoding. A keyframe is a video frame the decoder can read independently. The benchmark measures CPU time for the FFmpeg process and subtracts the copy-only cost for the same fixture. It scales the result to one minute of media. Peak resident memory (RSS) is the most physical memory held by the measured process. FFmpeg has no child processes in this run, so its peak RSS covers the decoder process tree. The figures exclude the Node harness and fixture encoding.

Detection time comes from the media timestamp of the first finding. The benchmark runs without live pacing, so this value is not elapsed time on a live connection. The benchmark uses Podium's detector and passes the timestamp of each frame to it. A gap greater than 1.5 seconds ends a continuous observation window. Sparse samples alone do not establish a clean window or a period.

## Results

These results come from one run on an AMD Ryzen AI 5 340 with FFmpeg 9.1. Each cell shows CPU seconds per media minute and peak RSS in MiB. The two video columns show CPU time above the copy-only baseline.

| Resolution and fixture | Copy CPU / RSS | Normal extra CPU / RSS | Keyframes extra CPU / RSS |
| --- | ---: | ---: | ---: |
| 1080p slate | 0.02 / 73.8 | 8.74 / 104.1 | 0.30 / 74.7 |
| 1080p animation | 0.03 / 74.7 | 8.68 / 104.1 | 0.30 / 74.7 |
| 1080p long keyframe interval | 0.02 / 76.0 | 10.65 / 103.7 | 0.09 / 76.0 |
| 1080p sports motion | 0.03 / 76.0 | 13.04 / 104.9 | 0.17 / 76.0 |
| 4K slate | 0.02 / 76.0 | 29.47 / 257.7 | 0.76 / 133.7 |
| 4K animation | 0.02 / 76.0 | 34.14 / 258.0 | 0.74 / 133.5 |
| 4K long keyframe interval | 0.02 / 76.0 | 25.53 / 257.9 | 0.15 / 110.2 |
| 4K sports motion | 0.03 / 76.0 | 30.03 / 258.2 | 0.38 / 134.9 |

At both resolutions, the normal sampler found the slate at 12 seconds. It found the six-second loop at 11 seconds with either keyframe interval. Keyframe-only decoding matched the slate and short-interval results, but missed the six-second loop with six-second keyframes. It sampled only four frames for that fixture and could not measure a continuous window. Neither mode reported a finding on sports motion. The two-second keyframe interval also left the sports fixture without continuous coverage in keyframe-only mode.

Use normal sampling from the start of the existing connection. This gives ambiguous feeds the full observation budget. A sparse first pass would spend part of that budget on frames that can miss a loop. The benchmark compares both modes, but no live soak starts in sparse mode.

These fixtures compare decoder work and repeat detection under controlled conditions. They do not measure the cost of a live provider connection, or the false-positive rate on broadcasts.

## Check coverage on a running release

Record the versions from `/api/health` and `/api/health/worker`. With read access to the running release's Podium database, run this command with Node 26:

```sh
node .ci/scripts/report-soak-coverage.mjs /app/data/podium.db 24
```

The command checks the content-health schema and reports aggregate sampled duration, coverage reasons, and saved-screen counts. It opens the database read-only and omits stream IDs, programme IDs, and fingerprints. Use a consistent SQLite backup if you cannot run it against the database in place.

Each stream contributes only its latest completed soak. A skip can replace an earlier measured result. `not_recorded` means the result has no video coverage record. A nonzero duration means samples were taken; it does not establish that the feed was clear. `programme` counts completed soaks with a programme context, so it does not tell you how many eligible events went unmeasured.

`retainedContentEvidence` counts stored findings on those streams. `recovering` means a confirmed fault had one clean follow-up and still needs another. If any confirmed fault on the stream still has no clean follow-up, the stream counts as `confirmed`. These counts include older evidence preserved across soaks and do not account for expiry or the current programme. Use the channel preview for the current verdict.

For the field gate, record eligible events and delivered first slots separately. Record how long targeted requests waited to start and whether the provider had a spare connection. Compare FFmpeg CPU and peak RSS against a copy-only baseline for the same live feed before comparing the results with the fixture table. Verify the artwork with an operator before saving a screen. Record matches, false positives, recovery, and expiry on representative broadcasts before enabling ranking changes.

## Default limits

Podium uses the normal sampler when resources allow. It keeps one soak media sampler per process and uses one decoder and filter thread for video. The decoder accepts up to 9,437,184 pixels per frame. This allows room for coded-frame padding around 4K video. Podium also defers video sampling if less than 512 MiB of memory is available when it opens a soak connection. This is a headroom threshold, not a hard memory cap.

If Podium defers the sampler, it records the reason and continues the connection check. If a size change stops the decoder, Podium can retry without video after the normal cooldown, within the original time budget. Viewer cancellation and provider connection limits still apply. Podium keeps only a bounded history of signatures and does not save the video. The ordinary short probe path is unchanged, and idle workers do not start a sampler.
