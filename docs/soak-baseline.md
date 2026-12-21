# Phase 5 soak baseline (#674, #657)

## Deployed check: 2026-12-21 UTC

`kubectl` showed one ready `iptv/podium` replica, zero restarts, and a healthy web
and worker on `1.20.0+g3db14e7`, which includes #676, #677 and #683. One resource
snapshot showed 69 millicores and 434 MiB against a 2 GiB memory limit. This is a
snapshot, not peak usage.

The 24-hour cache held 1,043 latest results: 201 with sampled video (83 scoped to
a programme), 370 sampler busy, 298 sampler reserved, 172 without known video,
and two with insufficient coverage. These are latest rows, not attempts or
event coverage. There was no retained recovery attempt. Channel 24502 had
151647 first and 217330 second, retaining its sources; reorder 5881 attributed
that order to ordinary ranking. In the controlled replay, an active demotion
did wake outside the window. The viewer gate blocked the soak, and a saved
sampler-busy attempt delayed the next wake without recording recovery. Teamarr
was configured and automatic penalties were off. Eligibility explanations were
checked against local fixtures, including shared and unassigned streams; the
live rule-check POST saves its input and was not used for the check.

## Read the new baseline

Run `node .ci/scripts/report-soak-coverage.mjs /path/to/podium.db 24` against a
Podium database. `baseline: null` means the database predates the telemetry.
The new totals and exclusive delay buckets are also available from `/api/metrics`
as `podium_soak_baseline`. No stream, provider, channel or programme labels are
exported. Hour buckets expire after seven days.

The report prints `baselineWindow` separately from `since`: baseline totals use
the current UTC hour bucket and the preceding buckets in the requested range.
A one-hour baseline covers the current partial hour only.

`eligible` counts candidate opportunities per worker pass. `eligible_programmes`
counts distinct eligible live screening programmes over `baselineWindow`, with
a cap of 4,096 retained hashes. `attempted_programmes` and `adequate_programmes`
count distinct programmes that reached those stages. These are lower bounds
if the cap is reached.
`attempted` counts first opens; `reopens` counts subsequent opens during the same
soak. Connection-seconds cover open attempts, including failures and cuts, and
exclude cooldown. `adequate` uses the minimum contiguous coverage for an
observation; it does not mean the check covered the entire period range, produced
a correct verdict or verified recovery. Delay starts at the persisted request
time or the known event or retry due time. Where no due time is known, it starts
at planning. The report gives the upper bounds of the median and p95 delay
buckets. Divide the free and usable slot totals by `passes` to get the average
slots per pass. `mean_available_memory_bytes` is already averaged per pass.
A phase with no slots counts as a capacity-blocked pass without
enumerating the catalogue. An interruption can lose the current phase's
aggregate, but cannot discard previously saved hours.

## Local 2160p HEVC pair

AMD Ryzen AI 5 340, Linux, FFmpeg n9.1, 25 fps, 50 seconds per run. Both modes
read the same synthetic 15-second motion clip from a local HTTP endpoint. Each
opened one connection; neither reopened. Audio analysis was off. The sampled
run used the current video sampler and FFmpeg thread limits.

| Mode | FFmpeg CPU | FFmpeg peak RSS | 2 GiB cgroup peak | Node CPU | Connection | Loop result |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Copy only | 0.26 s | 56.3 MiB | 81.7 MiB | 0.17 s | 50.011 s | Unknown (no video analysis) |
| Current sampler | 16.68 s | 169.0 MiB | 189.5 MiB | 0.21 s | 50.013 s | Missed loop; reported a freeze candidate |

Sampling added 16.42 FFmpeg CPU-seconds, 112.6 MiB of FFmpeg peak RSS and
107.8 MiB of peak memory in the isolated benchmark cgroup.
The sampled run had 51 usable frames and covered periods up to 25 seconds.
It produced zero correct loop classifications, so cost per correct loop verdict
is undefined for this pair. The 9×8 signature treated the synthetic motion as
static. The cgroup ran only the benchmark processes; it does not measure the
full Podium deployment's peak memory, field accuracy, or viewer impact.

A separate 42-second run of a 15-second luminance-changing control correctly
found a 15-second loop with one connection, 12.26 FFmpeg CPU-seconds, 165.6 MiB
peak FFmpeg RSS and 0.15 Node CPU-seconds. That is about 4.8 correct single-sample
candidates per CPU-minute or 1.4 per connection-minute on this easy control. It
does not measure independent confirmation. To generate it, replace the first
command's source with `nullsrc=size=96x54:rate=25:duration=15` and use
`-vf "geq=lum='16+mod(floor(T)*37,209)':cb=128:cr=128,scale=3840:2160"`.

Reproduce the pair from the repository root. Install dependencies first and
use a scratch directory so the media and results stay out of Git:

```sh
work=$(mktemp -d)
ffmpeg -nostdin -hide_banner -loglevel error -y \
  -f lavfi -i 'testsrc2=size=480x270:rate=25:duration=15' \
  -vf scale=3840:2160 -filter_threads 1 -c:v libx265 -preset ultrafast \
  -x265-params 'pools=2:frame-threads=1:log-level=error:keyint=50:repeat-headers=1' \
  "$work/loop.mp4"
ffmpeg -nostdin -hide_banner -loglevel error -y -stream_loop 7 \
  -i "$work/loop.mp4" -c copy "$work/loop.ts"
cp .ci/scripts/measure-soak-ffmpeg.py "$work/measure"
chmod +x "$work/measure"
for mode in copy sample; do
  systemd-run --user --scope --property=MemoryMax=2G sh -c '
    SOAK_RESOURCE_FILE="$1/$2.resources" \
      node_modules/.bin/tsx src/scripts/soak-baseline.ts \
      "$1/loop.ts" "$1/measure" "$2" 3840 2160 50 &&
    cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.peak"
  ' _ "$work" "$mode"
done
```

The resource files list sampled FFmpeg CPU-seconds and peak RSS in KiB.
Use a dedicated, identically limited container for subsequent comparisons and
record its peak memory separately.

## Gates for #679–#682

Collect field telemetry on eligible automatic checks under the same viewer and
provider limits. For a first field gate, independently label at least 30
ordinary-soak results across event and linear channels, plus at least 10 known
fault observations. Use ordinary scheduled and viewer-requested checks:
ordinary sport, static and low-motion shots, promos/replays, intentional slates
(coordinate with #673), short and long loops, intermittent faults, and weak or
fragmented coverage. Count both missed faults and false positives by fault
kind; keep unknowns separate. For deadline recovery, replay #5354 → #5365 and
compare p95 wait plus a complete soak and cooldown with the remaining hold.
Require a live outside-window completion when capacity permits. Under pressure,
do not wake solely for the blocked target again before five minutes unless
capacity changes or a paced manual request is due. Require zero viewer
disruption, extra provider opens, decoder concurrency above one, and false
demotions on the labelled negatives. Allow no missed-fault regression.
Give #597 the observed capacity and wait distributions once collected.

#678 history is advisory and expires after seven days, with a 2,048-row global
cap. A changed stream hash or programme invalidates the entry even before
pruning. Pre-existing results remain readable; history starts with new
independent confirmations. Record fresh agreement before acting.

Keep the current scheduling and ranking defaults until #657 has field evidence
and #674 has a comparable baseline. #680 requires at least 25% lower incremental
CPU per verified 4K repeat with no peak-memory or accuracy regression. #681
requires #678 and #679, fresh positive evidence to extend a hold and two
independent adequate clean samples to recover. #682 must expose those decisions
and rollback before wider rollout.
