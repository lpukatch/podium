# Phase 5 soak baseline (#674, #657)

## December 31, 2026: matched UTC field windows

The deployed web and worker reported `1.21.0+g1f6e5cd`; the pod was ready by
17:17 UTC. The table compares phase-start buckets for 18:00–03:00 UTC on
consecutive days. The first window is a reference for the same hours on the
previous day. The windows match in clock time but do not control for the
programmes, accounts, viewer demand or builds that supplied the work.
No new provider diagnostics ran.

| Work | Eligible / first attempts / adequate | Median / p95 start delay upper bound | Blocked by deadline | Opens / reopens | Connection-seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Event, Dec 30 → Dec 31 | 3,689 / 52 / 41 → 3,725 / 80 / 72 | 30 / 30 min → 30 / 30 min | 1,085 → 1,142 | 55 / 3 → 80 / 0 | 10,912 → 18,414 |
| Confirmation, Dec 30 → Dec 31 | 92 / 47 / 35 → 25 / 15 / 15 | 10 / 30 min → 2 / 15 min | 10 → 6 | 49 / 2 → 15 / 0 | 9,059 → 3,601 |
| Recovery, Dec 30 → Dec 31 | 6 / 3 / 2 → 2 / 0 / 0 | 2 / 30 min → no starts | 0 → 2 | 3 / 0 → 0 / 0 | 720 → 0 |

No routine checks started in either window. Retained programme counts went
from 341 eligible and 39 adequate to 397 eligible and 68 adequate. The table
counts opportunities per pass; the programme counts deduplicate retained
entries and can undercount a historical window. In the second window sampler
reservations blocked 2,385 event opportunities. Four of 19 due confirmation
cycles and the one due recovery cycle expired without a verdict. The
scheduler's deadline counter counts opportunities it could not fit; it is
separate from a cycle expiring without a verdict.

For #597, the windows averaged 10.7 → 11.6 free slots and 8.3 → 8.7 usable slots
per pass (107 → 99 passes). Mean available memory was 1,576 → 1,469 MiB.
Event work still had a 30-minute median and p95 delay bucket ceiling in both
windows. The slot figures are aggregate pass snapshots and cannot size a
single provider's capacity or predict an overnight routine pass.

In the same windows, whole-container CPU averaged 341 → 358 millicores
and the peak sampled working set was 853 → 734 MiB, using one-minute
monitoring samples. The current pod's cgroup peak since start was about
1,606 MiB against a 2 GiB limit; that peak covers a different interval and
includes memory outside the working set.

Accepted buffering deliveries matched to a viewer went from 25 to 3, and
accepted switch notifications went from 18 to 2. The monitored Dispatcharr's
active-client gauge summed to about 6.02 → 2.08 client-hours (537 → 540
one-minute samples out of 540). That gauge is an exposure proxy, not a
viewer-only denominator, and traffic differed across the windows. The
delivery counts do not link incidents to sampler use. Neither these counts
nor whole-container metrics establish viewer impact or decoder-only cost.

To reproduce the two retained windows while the hour buckets are available:

```sh
node .ci/scripts/report-soak-coverage.mjs /path/to/podium.db 9 --end-hour 2026-12-31T03:00:00Z
node .ci/scripts/report-soak-coverage.mjs /path/to/podium.db 9 --end-hour 2027-01-01T03:00:00Z
```

## Overnight production baseline: December 22, 2026

At 09:34 Eastern, the web and worker both returned HTTP 200 on
`1.20.0+gf5a1aef`. The report covers UTC buckets from December 21 15:00
through December 22 14:34. No diagnostic ran to collect this report.

| Work | Eligible / attempts / adequate | Median / p95 delay bucket ceiling | Opens / reopens | Connection-seconds |
| --- | ---: | ---: | ---: | ---: |
| Confirmation | 50 / 6 / 5 | 30 min / 60 min | 6 / 0 | 1,440 |
| Event | 302 / 22 / 20 | 30 min / 30 min | 28 / 6 | 5,000 |
| Routine | 70,569 / 1,410 / 165 | >60 min / >60 min | 1,749 / 339 | 238,715 |
| Recovery | 0 / 0 / 0 | No starts | 0 / 0 | 0 |

Twenty of 172 distinct eligible event programmes received adequate coverage
(11.6%). Reservations blocked 43 confirmation and 237 event opportunities.
Routine work recorded 802 busy and 200 reserved sampler outcomes. The deployed
planner admitted at most one targeted check per pass. It gave screening priority
over confirmation and released routine media work to compete after the reservation.

Across 34 passes, the worker averaged 11.6 free slots, 8.8 usable slots and
1,445 MiB of available memory. Two passes had no usable capacity. The pod
snapshot showed 58m CPU and 582 MiB working set. Peak cgroup memory since pod
start was 817 MiB against 2 GiB. The 69,084 routine provider deferrals include
per-pass lane quotas. They do not measure provider refusals or establish how
much capacity a specific provider had when a candidate was ready.

USA 4K (217330, channel 24502) was still waiting on a 180-second catalogue-wide
check queued at 17:28 Eastern the previous day. Its separate targeted diagnostic
completed December 20 at 21:22 Eastern with a suspected loop. Of 2,009 remaining
bulk requests, 514 catalogued streams shared its provider and 275 had lower
stream IDs. Equal timestamps drain by stream ID. The catalogue showed 81029 first
and 217330 second. The deployed history table was empty, with no automatic
recovery attempts recorded. Neither the order nor expiry proves recovery.

### Scheduler comparison

The local replay runs three targeted diagnostics in one overnight pass with a
peak of one media sampler. The previous planner admitted one. The USA replay
uses the stored due time after restart. A 180-second bulk request shares the
confirmation's 240-second connection if the stream and programme agree. A busy
sampler leaves the evidence suspected.

The scheduler admits serial media checks only when they fit the pass and
individual deadlines. It reserves a provider lane slot for pending serial work
while letting reliability checks use spare slots. It records `blocked_lane_quota`
separately from `blocked_provider`. Compare these counters on the approved
deployment before attributing further delays to providers. The replay does not
establish live coverage or a resource savings percentage.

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
A one-hour baseline covers the current partial hour only. Use `--end-hour`
with a UTC hour boundary to compare complete windows. The boundary is
exclusive. Soak baseline totals are attributed to phase start and only include
phases saved by the time the report runs. Historical runs use retained rows:
newer results can replace latest soak rows or move a programme's last eligible,
attempted or adequate hour forward.

`playbackSignals` counts retained, accepted Dispatcharr buffering, switch and
error deliveries. Only buffering can have a saved viewer match. An empty
array means no such deliveries were retained for the window; `null` means the
database schema cannot provide the breakdown. These are neither viewer hours
nor estimates of viewer disruption.

`eligible` counts candidate opportunities per worker pass. `eligible_programmes`
counts distinct eligible live screening programmes over `baselineWindow`, with
a cap of 4,096 retained hashes. `attempted_programmes` and `adequate_programmes`
count distinct programmes that reached those stages. These are lower bounds
if the cap is reached.
`attempted` counts first opens; `reopens` counts subsequent opens during the same
soak. On builds that record retry reasons, `reopens_after_drop`,
`reopens_after_failed_dial`, and `reopens_after_sampler_fallback` split those
reopens by how the preceding attempt ended. An early exit without media evidence
counts towards the failed-dial limit even if the connection lasted
several seconds. If the budget expires with no media, the attempt counts as
a failed dial, not a clean hold or a drop. `failed_dials` counts all failed
attempts, including those that do not lead to a retry. Their elapsed time
still counts in connection-seconds. A failed dial does not identify who ended
the connection or prove a provider refusal. Older buckets have only the
aggregate reopen count. `drops` counts the soak legs this build ended as
dropped, after the failed-dial and account-crowding filters. Soaks that
write stability ledger legs (sweep soaks and requests other than diagnostic
and viewer-failure ones) keep their phase totals and ledger rows in
agreement; targeted, diagnostic and viewer-failure soaks count drops
without a ledger row. Hour buckets recorded before this measure existed
carry no `drops` at all. Failed dials and
legs cut off because the soak's own account ran out of room never count as
drops; that whole soak is `blocked_provider` and contributes nothing here.
`access_denied` counts checks that stop after an explicit HTTP 401 or 403
before usable media arrives. Podium does not immediately retry that request.
If a proxy hides the status, the regular failed-dial limit still applies.
Connection-seconds cover open attempts, including failures and cuts, and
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
`blocked_deadline` means there was too little time for a complete check.
It does not record a recovery or a partial verdict.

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
    sleep 0.4 &&
    cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.peak"
  ' _ "$work" "$mode"
done
```

The resource files list sampled FFmpeg CPU-seconds and peak RSS in KiB.
Use a dedicated, identically limited container for subsequent comparisons and
record its peak memory separately.

### December 22 paired duration experiment (#680)

Repeat the copy and sample runs at 50 and 35 seconds on each clip above.
This run used the same CPU model, FFmpeg version, pacing, and 2 GiB cgroup limit.
Each run used one loopback connection, no reopens and one decoder for sampling.

| 15 s fixture | Connection | FFmpeg copy / sample CPU | Incremental FFmpeg CPU | Sample peak RSS / cgroup | Sample result |
| --- | ---: | ---: | ---: | ---: | --- |
| Low-motion loop | 50.019 s | 0.25 / 19.27 s | 19.02 s | 169.0 / 190.6 MiB | Freeze candidate |
| Low-motion loop | 35.015 s | 0.21 / 11.48 s | 11.27 s | 168.9 / 190.3 MiB | Freeze candidate |
| Luminance control | 50.018 s | 0.23 / 13.37 s | 13.14 s | 164.3 / 181.3 MiB | 15 s loop candidate |
| Luminance control | 35.018 s | 0.19 / 10.38 s | 10.19 s | 163.2 / 177.9 MiB | 15 s loop candidate |

The 35-second control used 22.5% less incremental CPU and 30% less connection
time. It generated one correct candidate. It did not measure independent
confirmation. The low-motion loop saved 40.7% CPU but still had zero correct
loop classifications. Peak memory fell slightly in both sampled runs.

The shorter run tested periods only through 18 seconds. General loop checks
still need their full observation window.

### Known-loop early exit (#680)

The low-motion fixture changes across the 9×8 grayscale grid even when its
edge bits and average brightness stay similar. The detector now compares
12 region averages from that grid. It uses the same decoded frames and sampling
rate. Older fingerprints can still match in the evidence ledger.

The benchmark can stop the first connection early after two fresh, continuous
cycles match a reference. The sample also needs at least 24 seconds of continuous
video. If the sample is inconclusive, the benchmark continues on the same
connection. A shortened positive observation does not count toward freeze
recovery. Checks that request audio or a holding-screen sample use the full
budget.

Use the low-motion fixture and the measurement wrapper from the earlier example.
Run `seed` first to save the fingerprint from a full observation in `loop.json`.
Use `sample` and `early` with that file and the same 50-second budget. Each run
starts a fresh HTTP connection. The `verifiedRepeat` field reports agreement
with the reference on that connection.

```sh
for mode in seed sample early; do
  systemd-run --user --scope --property=MemoryMax=2G sh -c '
    SOAK_RESOURCE_FILE="$1/$2.resources" \
      node_modules/.bin/tsx src/scripts/soak-baseline.ts \
      "$1/loop.ts" "$1/measure" "$2" 3840 2160 50 "$1/loop.json" &&
    sleep 0.4 &&
    cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.peak"
  ' _ "$work" "$mode"
done
```

Run the copy control at both measured connection durations, rounded to the
nearest second. Subtract the copy CPU time from each sampled run. For a
nonmatch, run `early` on the luminance control using the low-motion reference.
Use a new cgroup for each run so that the peak memory covers only that run.
For the 1080p comparison, change the fixture scale and the run dimensions to
1920×1080.

#### Paired results

These runs used a Ryzen AI 5 340, FFmpeg n9.1, and a 2 GiB cgroup limit.
The fixed and early runs each verified one 15-second repeat. Each run used one
HTTP request and had zero drops and zero failed dials. The copy controls ran for
50 and 29 seconds.

| Fixture | Connection and time to verdict, fixed → early | FFmpeg copy / sample CPU, fixed → early | Incremental CPU per verified repeat | Peak FFmpeg RSS, fixed → early | Peak cgroup memory, fixed → early |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2160p low-motion loop | 50.02 → 28.61 s | 0.20 / 14.33 → 0.14 / 7.56 s | 14.13 → 7.42 s (47.5% lower) | 180.87 → 168.91 MiB | 205.84 → 190.44 MiB |
| 1080p low-motion loop | 50.01 → 28.59 s | 0.19 / 4.77 → 0.12 / 2.60 s | 4.58 → 2.48 s (45.9% lower) | 86.45 → 86.30 MiB | 105.40 → 105.58 MiB |

The 4K luminance control did not match the low-motion reference. It used one
connection for the full 50.01 seconds and reported its own 15-second loop.
The separate video benchmark kept the expected slate, six-second loop, and
non-repeating motion results at both resolutions. A 41-second tiled HEVC loop
needed the longer window. The shortened and fragmented samples were inconclusive.
A 41-second cut of the moving test pattern had a shorter near-repeat and did not
reliably establish the outer period.

The measured 4K pair passed the CPU target and used less peak memory. The
1080p cgroup peak increased by 0.18 MiB even though FFmpeg's peak RSS fell.
These pairs do not establish memory or accuracy across fixtures in the field.
Keep decoder defaults and leave early exit in the benchmark.

### December 31 repeat on the deployed source revision

Run the same low-motion 15-second 2160p HEVC fixture and wrapper, on
`1f6e5cd` with FFmpeg n9.1 and a Ryzen AI 5 340. Seed the reference first.
Use a fresh 2 GiB cgroup for each measurement. Run `sample` and `early` with
the same 50-second budget, and run the paired `copy` controls for 50 and 29
seconds. The seed only produces a reference and is excluded from the cost
comparison, as it is reused by both measured modes.

| Mode | Loopback connection | FFmpeg CPU | FFmpeg peak RSS | Peak cgroup memory | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| Copy, fixed control | 50.01 s | 0.30 s | 56.34 MiB | 83.67 MiB | Unknown |
| Normal video sampling | 50.02 s | 19.36 s | 169.03 MiB | 195.03 MiB | Verified 15 s repeat |
| Copy, short control | 29.02 s | 0.20 s | 56.05 MiB | 80.56 MiB | Unknown |
| Experimental known-loop early exit | 28.64 s | 10.41 s | 168.89 MiB | 190.19 MiB | Verified 15 s repeat |

One connection per run; no reopens, failed dials, or drops. The matched
copy-subtracted FFmpeg cost per verified repeat fell from 19.06 to 10.21
CPU-seconds (46.4%). That is 3.15 → 5.88 verified repeats per incremental
decoder CPU-minute and 1.20 → 2.09 per loopback connection-minute. Returning
the result took 21.38 seconds less connection time. There were two correct
positive verdicts and two copy-only unknowns. This single positive fixture
cannot estimate false positives or misses; the earlier fixture matrix and
field labels are separate evidence. No provider connection or viewer session
was used in this comparison.

## Gates for #679–#682

Collect field telemetry on eligible automatic checks under the same viewer and
provider limits. For a first field gate, independently label at least 30
ordinary-soak results across event and linear channels, plus at least 10 known
fault observations. Use ordinary scheduled and viewer-requested checks:
ordinary sport, static and low-motion shots, promos/replays, intentional slates
(coordinate with #673), short and long loops, intermittent faults, and weak or
fragmented coverage. Count both missed faults and false positives by fault
kind; keep unknowns separate. For each field label, record the expected
content state and the time span the operator could verify on an existing
viewer session. Compare that label with the automatic observation of the
same programme and time span. Leave samples without an independent label
unknown, and count incomplete negatives separately from verified clean
observations. Use #673 for artwork-specific labels and negatives.

For deadline recovery, replay #5354 → #5365 and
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

Use the #674 baseline to compare the scheduler on the approved deployment.
Keep decoder and ranking defaults until #657 has field evidence. #680 requires
at least 25% lower incremental CPU per verified 4K repeat with no peak-memory
or accuracy regression. #681
requires #678 and #679, fresh positive evidence to extend a hold and two
independent adequate clean samples to recover. #682 must expose those decisions
and rollback before wider rollout. The December 31 window and fixture
comparison do not meet the field gate: there is no matched viewer exposure
or independently labelled field set, and the due recovery expired without
a verdict.

## Follow-up verdict timing

The coverage report includes `followUps` on databases that have the follow-up
ledger. It counts a confirmation or recovery cycle once, in the window that
contains its original due time. Its first start and verdict can be in later UTC
hours. The report uses the state at `observedAt`, even when selecting an
earlier due-time window. A verdict at the exact
expiry time is late. A cycle with no verdict remains pending until expiry or
until newer evidence replaces it.

Adequate media remains a separate measurement. For recovery, one clean check
does not deliver a verdict; the report distinguishes a reconfirmed fault from
verified recovery. The report only covers cycles the scheduler observed and the
ledger still retains (up to seven days and 50,000 cycles). Work from older
versions or periods when the scheduler could not observe a cycle is unknown.
