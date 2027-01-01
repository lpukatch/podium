# Configuration

All environment variables. Everything here changes run time or correctness.

Everything on this list can also be set in **Settings**, which is stored and
wins over the environment. Podium starts with no credentials at all and says
so — the settings page is how you enter them, so it cannot be behind a process
that refused to boot without them. Passes wait quietly until they are there.

![The Settings page, showing what Podium is allowed to change and the pacing
knobs](images/settings.png)

A value still coming from the environment is labelled `from environment`, and
clearing a field in the UI hands it back — so a setting you changed once and
forgot cannot silently shadow the environment you thought you were running.

All of it — settings, rules, Teamarr rules — can be carried to another install
through **Settings → Backup & restore**; see
[usage.md](usage.md#backup-and-restore).

- [Connecting to Dispatcharr](#connecting-to-dispatcharr)
- [Who can reach it](#who-can-reach-it)
- [Pacing](#pacing)
- [Probing](#probing)
- [Writing back](#writing-back)
- [Concurrency](#concurrency)
- [When there is nothing to do](#when-there-is-nothing-to-do)

## Connecting to Dispatcharr

| Variable | Default | Notes |
| --- | --- | --- |
| `DISPATCHARR_URL` | `http://dispatcharr:9191` | a plain `http(s)` base, same rules as `PODIUM_TEAMARR_URL` below |
| `DISPATCHARR_API_KEY` | — | required, unless username/password |
| `DISPATCHARR_USERNAME` / `_PASSWORD` | — | JWT auth instead of an API key |
| `PODIUM_DATA_DIR` | `/app/data` | rules file, probe cache, run history |
| `PODIUM_ENABLE_WEB` / `_WORKER` | `true` | run the halves separately |
| `PORT` | `3456` | UI and API; 3000 is too crowded a default to sit on |

In Dispatcharr v0.33.0+, standard users are restricted from viewing upstream
stream URLs. Podium requires an admin or API-key credential with permission to
read upstream `url` values from `/api/channels/streams/` (both direct and proxy
probing skip streams whose `url` is empty or redacted); if those fields come
back empty or redacted, `Test Dispatcharr connection` surfaces a warning.
Dispatcharr v0.33.0 also separates XC API and Stream Endpoints IP allowlists,
so ensure Podium's address is allowed if you restrict access by IP.

## Who can reach it

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_ALLOWED_HOSTS` | — | extra hostnames Podium will answer to |
| `PODIUM_AUTH_TOKEN` | — | require a shared token on every request |
| `PODIUM_TRUST_PROXY` | `false` | believe `X-Forwarded-Host` and `X-Forwarded-Proto` |

Podium has no login, because a tool that manages one Dispatcharr on your own
network does not need accounts. It does need to be sure a request came from
*you*, and there are two ways it can be reached without being on your network at
all — both through a browser you already trust.

**Cross-site requests are refused.** Every write here is a JSON `POST` or `PUT`,
and nothing about being on a LAN stops a page you happen to be visiting from
sending one to `http://podium.lan:3456` — your browser is on the LAN. Podium
rejects any write whose `Origin` or `Sec-Fetch-Site` says it came from
somewhere else. This needs no configuration and cannot break a normal install.

**Unexpected hostnames are refused.** The other route in is DNS rebinding: an
attacker's domain answers first with their address, then with yours, and the
page that was loaded from it can then talk to Podium as its own origin. The
`Host` header is the part that cannot be faked, so Podium only answers to names
that cannot be pointed at you from outside:

- `localhost`, and any single-label name — `http://podium:3456` between
  containers, or a short Kubernetes service name. A rebinding attack needs a
  registrable domain, and every one of those has a dot in it.
- Loopback and private addresses: `127.0.0.0/8`, `10/8`, `172.16/12`,
  `192.168/16`, `169.254/16`, `100.64/10` (which is every Tailscale address),
  `::1`, `fc00::/7`, `fe80::/10`.
- Anything under `.local`, `.lan`, `.home`, `.home.arpa`, `.internal`,
  `.localdomain`, `.localhost` or `.ts.net`.

If you reach Podium at a real hostname — behind Caddy, Traefik, nginx, an
Ingress — name it, or it gets a 403 that says exactly this:

```sh
PODIUM_ALLOWED_HOSTS="podium.example.com"
```

Several are comma-separated, a leading dot is a subdomain wildcard
(`.example.com`, or `*.example.com` — the same rule), and `*` disables the
check entirely. A wildcard covers subdomains only; list `example.com` itself if
you want it too.

What that check does *not* cover, stated plainly, because both are deliberate:

- **Single-label names are accepted on their word.** A name with no dot cannot be
  registered, but it can be claimed on your own network — mDNS, LLMNR and NetBIOS
  all let a machine answer to `printer` or `nas`. Somebody already on your
  network could publish such a name, point it at Podium, and rebind it. They
  could also just talk to Podium directly, which is why this costs nothing on a
  default install; it matters only where `PODIUM_AUTH_TOKEN` is set and the
  attacker is on the network but does not have the token. The alternative is
  refusing `http://podium:3456` between containers and every short Kubernetes
  service name, which breaks the ordinary deployment to harden the unusual one.
  If that trade is wrong for you, name the host you actually use and nothing
  else: `PODIUM_ALLOWED_HOSTS` is checked first, but the built-in rules are
  additive, so the tighter setup is a token plus a proxy that only forwards the
  name you chose.
- **A request with no `Host` header at all is allowed through.** Rebinding is an
  attack a *browser* carries out, and a browser always sends `Host` — an HTTP/1.1
  request without one is rejected by the server before Podium sees it. Refusing
  it here would add nothing except a way to break odd clients.

**A token, if you have put it on the internet.** Setting `PODIUM_AUTH_TOKEN`
makes every request carry it: `Authorization: Bearer <token>`, an
`X-Podium-Token` header, or the `podium_token` cookie. Visiting
`http://podium.lan:3456/?token=<token>` once puts it in that cookie and takes it
back out of the URL, which is how you log a browser in without a login page.
`/api/health` is exempt so the container's own health check still works. It
reports the web process and version without reading the data directory or
SQLite. Configure Docker and Kubernetes liveness, readiness, and startup probes
to call `GET /api/health`. This route stays responsive if the data volume or
database is unavailable or locked.

`GET /api/health/worker` reports the worker heartbeat age for operators. It
reads SQLite, so do not use it for a probe. It requires the token when
`PODIUM_AUTH_TOKEN` is set. If Podium cannot read the data directory or
database, it returns HTTP 503 with `worker: "unknown"` and a sanitized
`detail` field with the failure reason. `/api/metrics` also requires the token,
so give Prometheus that token. See [Metrics](#metrics) for a scrape job.

**Behind a reverse proxy, say so.** Some proxies forward the browser's `Host`
header and some replace it with the address they are proxying to — nginx's
default is the latter, `proxy_set_header Host $proxy_host`. When it is replaced,
Podium sees `Host: 127.0.0.1:3456` while the browser sent
`Origin: https://podium.example.com`, decides they disagree, and refuses every
`POST`, `PUT` and `DELETE` as cross-site: the UI loads and nothing in it works.
The same hop is plain `http` even when the browser is on TLS, so the token
cookie loses its `Secure` flag and the `?token=` redirect points back at
`http://`.

```sh
PODIUM_TRUST_PROXY=true
PODIUM_ALLOWED_HOSTS="podium.example.com"
```

That makes Podium read `X-Forwarded-Host` and `X-Forwarded-Proto` instead. It is
off by default and should stay off unless a proxy really is in front, because
`Host` is what makes the rebinding check work — a page cannot change it, and
those two headers are ones any client can write. Behind a proxy that sets them,
the proxy is the only thing that can reach Podium and they are exactly as
trustworthy as it is. The host rules still apply to the forwarded name, so it
still has to be in `PODIUM_ALLOWED_HOSTS`.

If your proxy preserves the original `Host` — Caddy and Traefik do by default, and
so does nginx with `proxy_set_header Host $host` — you do not need this.

All of these are environment-only, and deliberately not on the Settings page: a
boundary you can move through the API it protects is not a boundary. None of it
is a substitute for not exposing Podium — it can reorder your channels and it
holds a Dispatcharr credential. One more thing worth knowing if you put it
behind a proxy you do not control: `?token=` is a query string, and query
strings end up in access logs. It is meant to be used once, from a browser, and
the redirect takes it back out of the URL — but the log entry on the way in has
already been written, so treat a token that has been through somebody else's
proxy as one worth rotating.

## Pacing

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_MAX_AGE_MS` | `86400000` | freshness target; the UI shows this in minutes |
| `PODIUM_TICK_MS` | `60000` | how often a pass is considered, not how long one takes |
| `PODIUM_IDLE_MAX_MS` | `1800000` | longest sleep when nothing is due; [see below](#when-there-is-nothing-to-do) |
| `PODIUM_LIVE_TTL_MS` | `86400000` | how long a working stream is trusted |
| `PODIUM_DEAD_TTL_MS` | `10800000` | how soon a stream that *just* died is rechecked |
| `PODIUM_DEAD_TTL_MAX_MS` | `86400000` | ceiling once that has backed off; [see below](#when-there-is-nothing-to-do) |
| `PODIUM_UNKNOWN_BITRATE_TTL_MS` | `1800000` | how soon an alive-but-unmeasured stream is tried again; [see below](#streams-whose-bitrate-never-resolved) |
| `PODIUM_MIN_FREE_SLOTS` | `1` | connections held back on a provider somebody is streaming from; [see below](#when-one-viewer-stops-everything) |
| `PODIUM_PAUSE_WHEN_WATCHING` | `true` | stop while anyone is streaming |
| `PODIUM_PROBE_IDLE_PROVIDERS` | `false` | narrow that pause to the provider being watched; [see below](#when-one-viewer-stops-everything) |
| `PODIUM_PROBE_WATCHED_PROVIDER` | `false` | probe that provider too, on its spare connections; [see below](#sharing-the-provider-being-watched) |
| `PODIUM_WATCHED_FREE_SLOTS` | `2` | connections held free on it while doing so |

### When one viewer stops everything

`PODIUM_PAUSE_WHEN_WATCHING` treats "somebody is watching" as a fact about the
house. It is really a fact about one provider account, and the gap between the
two shows up as soon as a session outlasts an evening. A DVR recording, or a
stream left running by accident, will hold the pause open for as long as it
lasts -- on one install that was nine hours and 523 passes that fetched the
channel list, saw a single session, and went back to sleep. The other providers
had spare connections the entire time.

`PODIUM_PROBE_IDLE_PROVIDERS=true` narrows the pause to the account being
streamed from. That account is yielded completely -- not trimmed to its spare
slots, closed -- and the rest carry on at their full connection count. A viewer
arriving mid-pass only stops the pass if they land on a provider it is actually
probing.

`PODIUM_MIN_FREE_SLOTS` is held back only on the providers somebody is
streaming from, whichever of these settings is on. Taking it off every provider
because one has a viewer closes each single-connection account for as long as
that viewer stays. The exception is a session Podium cannot place on a
provider: that viewer could be on any of them, so every provider keeps the
reserve. Note that this assumes closed connections free capacity promptly; if
you raise Dispatcharr's Stream Retry Timeout (see
[Recommended Dispatcharr settings](#recommended-dispatcharr-settings)),
connections linger while retrying.

Two things to know before turning it on:

- **It costs a catalogue fetch.** The plain pause settles the pass from the
  activity read alone, which is what lets it skip fetching every stream. Working
  out which provider to avoid needs those streams, so each pass during viewing
  now pays the full crawl.
- **It fails closed, and can look like it is doing nothing.** The mode is only
  safe while Podium can tell which provider *every* viewer is on. Dispatcharr
  names the M3U profile for each live session; if a single session names none,
  names one no active login claims, or the activity probe fails outright, the
  whole pass pauses exactly as before -- one viewer it cannot place is one
  provider it cannot rule out. The log says so in as many words, rather than
  blaming provider capacity, and names the providers it yielded to when it did
  place them.

It has no effect unless `PODIUM_PAUSE_WHEN_WATCHING` is on. Pausing switched off
already means competing for slots on every provider, and this setting only ever
relaxes a pause.

### Sharing the provider being watched

The mode above yields the watched account whole -- not trimmed to its spare
slots, closed. That is the right default and the wrong answer for one common
setup: the provider sorted to the top is usually the one being watched *because*
it is the best, and if it sells five connections, spending a whole game refusing
to touch four of them gives up ranking on the account that matters most.

`PODIUM_PROBE_WATCHED_PROVIDER=true` trims it instead of closing it. The account
keeps `PODIUM_WATCHED_FREE_SLOTS` connections free on top of the viewers already
on it, and whatever is left over is probed. Five connections, one viewer, the
default reserve of two: two slots to probe with. Nothing needs to be configured
per provider -- an account with one or two connections has nothing spare once a
viewer and the reserve are taken out, so it goes on yielding exactly as before.

The reserve is taken once per account rather than once per login, and capacity
is read as the largest single login's cap. Two logins on one provider are far
more often one account with five connections than two accounts with five each,
and the arithmetic is deliberately conservative about which it assumes.

Two connections rather than one because this is the account somebody is driving:
changing channel needs a slot for the new stream *before* the provider releases
the old one, and a dead connection may be held open for another half minute.
Raise it if anything other than Dispatcharr uses the same credentials -- Podium
paces against `max_streams` as Dispatcharr was told it, which is a belief about
the account rather than what the provider enforces, and another app on those
credentials is invisible to it. The failure it protects against is a viewer's
stream dying mid-game, so the cautious setting is the cheap one.

While an account is being shared, the run's viewer watchdog stops treating any
session on it as a reason to abort -- the viewer it is sharing with is on that
provider for the whole game -- and aborts on a session *beyond* the ones running
when the pass started. Changing channel is not an arrival: sessions are counted
per provider, so the same viewer moving around holds the count steady. As
everywhere else in this mode, a session Dispatcharr names no profile for still
stops the pass outright.

It needs `PODIUM_PROBE_IDLE_PROVIDERS` on, which in turn needs
`PODIUM_PAUSE_WHEN_WATCHING`. Without per-provider yielding there is no
"watched provider" to single out.

## Probing

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_ANALYZE_SECONDS` | `6` | biggest lever on run time |
| `PODIUM_PROBE_TIMEOUT_MS` | `20000` | whole-check budget: connecting, analysing and the sample together |
| `PODIUM_MEASURE_BITRATE` | `true` | sample each stream for a bitrate; off leaves ranking to declared resolution and claimed numbers |
| `PODIUM_MEASURE_SECONDS` | `5` | length of that sample; black-screen detection watches the same window |
| `PODIUM_MIN_BITRATE_KBPS` | `500` | below this counts as dead |
| `PODIUM_DETECT_BLACK` | `true` | black-screen detection |
| `PODIUM_BLACK_RATIO` | `0.8` | share of the sample that must be black for a stream to be flagged |
| `PODIUM_DEBUG` | `false` | log every check, passed and failed, with resolution, bitrate and timing detail, plus the last lines of a failed check's error output (URLs and credentials stripped); also follows a standard `DEBUG` env var (`1`, `true`, `podium`) until a value is saved in Settings -- the saved one then wins |
| `PODIUM_LANE_STAGGER_MS` | `0` | delay between starting each parallel check; quick checks and soaks stagger on the same setting |
| `PODIUM_USER_AGENT` | `VLC/3.0.14` | user agent for direct checks; replaced by the stream-profile agent when that switch below is on |
| `PODIUM_DIRECT_PROFILE_USER_AGENT` | `false` | apply the stream profile's user agent to direct checks, replacing the agent above |
| `PODIUM_PROBE_VIA_DISPATCHARR` | `false` | probe through Dispatcharr instead of directly at the provider |
| `PODIUM_SOAK_VIA_DISPATCHARR` | `false` | soak through Dispatcharr instead of directly at the provider |
| `PODIUM_PROBE_CLIENT_USER_AGENT` | `Podium-Probe/1` | identifies those probes in Dispatcharr activity reads |
| `PODIUM_STABILITY` | `true` | record how long streams hold |
| `PODIUM_STABILITY_POLL_MS` | `10000` | how often live sessions are sampled |
| `PODIUM_CONNECT_EVENTS` | `false` | subscribe to Dispatcharr's live stream events and let them charge the ledger |
| `PODIUM_CONNECT_URL` | *(empty)* | the base address Dispatcharr should call Podium back on; empty is off |
| `PODIUM_SOAK_WINDOW` | *(empty)* | hours the automatic soak sweep may run, `HH:MM-HH:MM`; empty is off |
| `PODIUM_SOAK_EVENT_CHECKS` | `false` | allow one automatic four-minute live event video check per worker pass outside the soak window |
| `PODIUM_SOAK_SCREEN_REVIEW` | `false` | let existing long video checks save still thumbnails for [later review](usage.md#reviewing-captured-screens) |
| `PODIUM_SOAK_SECONDS` | `180` | how long each soak holds its stream |
| `PODIUM_SOAK_AUDIO_EXEMPT_GROUP_IDS` | *(empty)* | comma-separated Dispatcharr group IDs where silence is expected |
| `PODIUM_SOAK_MAX_PER_CHANNEL` | `3` | how deep the sweep measures; `0` for all. Backup screening adds only drops to the stability ledger |
| `PODIUM_SOAK_MAX_AGE_MS` | `1209600000` | a stream observed more recently than this is left alone (14 days) |
| `PODIUM_SOAK_COOLDOWN_MS` | `10000` | rest after a soak connection closes before that slot opens another |
| `PODIUM_SOAK_SPARE_SLOTS` | `1` | connections per account soaks leave unused; never below one soak |

### Probing and soaking through Dispatcharr

By default the measurement is taken directly at the provider URL. Set `PODIUM_PROBE_VIA_DISPATCHARR=true` to probe `/proxy/ts/stream/<stream_hash>` through Dispatcharr instead, measuring the stream profile, proxy mode, account user agent and any transcode a viewer receives. Set `PODIUM_SOAK_VIA_DISPATCHARR=true` to hold that same playback path open during soaks; it is off by default to preserve direct soak behaviour. Proxy routing is useful when the origin behaves differently from playback or when the transcode is what should be ranked.

Each proxy probe or soak holds a provider connection while it runs. Podium requests MPEG-TS so the probe does not leave a native HLS session open after it stops. Set Dispatcharr's channel shutdown delay to `0` to release the connection when playback ends. Streams without a hash continue to connect directly.

Proxy probes identify themselves with `PODIUM_PROBE_CLIENT_USER_AGENT`. Keep its value unique: Podium excludes sessions whose clients all carry that agent from pacing and stability reads, but retains sessions shared with a real viewer.

Podium uses Dispatcharr's combined playback stats to count live playback, including native HLS, as well as catch-up and video on demand (VOD). If an older version of Dispatcharr does not have the combined endpoint, Podium counts only live playback.

#### Recommended Dispatcharr settings

Alongside setting channel shutdown delay to `0`, newer Dispatcharr releases expose proxy knobs under **Settings → Proxy → Advanced** that govern how Dispatcharr consumes the stream order Podium writes (older installs on the v0.29 baseline will not have all of these):

| Setting | Dispatcharr | Default | How it interacts with Podium |
| --- | --- | --- | --- |
| **Channel shutdown delay** | v0.29+ | — | Set to `0` so provider connections are released immediately when a proxy probe or soak ends. |
| **Stream Startup Timeout** / **Stream Idle Timeout** | v0.33+ | `8s` / `10s` | Startup sets how long a tune waits with no data before switching streams; Idle drives mid-stream health checks. Together they decide how quickly Dispatcharr gives up on a stream Podium ranked, and they shape proxy probe sessions when `PODIUM_PROBE_VIA_DISPATCHARR=true`. |
| **Max Connection Attempts** / **Stream Retry Timeout** | v0.34+ | `3` / `3s` | Sets how many tries a stream URL gets before failing over to the next-ranked stream, and how long startup waits for a free provider connection when every active M3U profile is full. That slot wait interacts with Podium's pacing: `PODIUM_MIN_FREE_SLOTS` ([above](#when-one-viewer-stops-everything)) assumes closed connections free capacity promptly, while a retry wait lets them linger. |
| **Validate Redirect URLs** | v0.31+ | On | For Redirect profiles: whether Dispatcharr probes the provider before handing off the URL so it can fail over to alternates. Turning it off trades that validation for lower channel-change latency, meaning Redirect clients rely directly on Podium's ranking without a pre-flight check. |

### Recording how long streams hold

`PODIUM_STABILITY` watches Dispatcharr's live sessions and records which stream
served, for how long, and when it failed over — the failure a five-second probe
cannot see. See [Stability](usage.md#stability-the-failure-a-check-cannot-see)
for what it does with that.

Stability is on by default. It makes one small GET request to `/proxy/ts/status`
per poll and writes a row only when a live viewing session ends. Rows expire
after two weeks.

Collecting is deliberately separate from acting on it. The Stability weight on
the Ranking page decides whether any of this changes an order, and it starts at
0 on an install that predates the feature. Leave the recording on even if you
have not turned that weight up, or the ledger will be empty on the day you do.

`PODIUM_STABILITY_POLL_MS` is a resolution rather than a load knob. The failure
worth catching runs in tens of seconds, so sampling much slower than ten misses
the legs it is meant to measure, and sampling much faster buys precision on a
figure reported per hour. A stream that drops faster than one interval is never
seen holding at all. It takes effect the next time the worker takes its lock.

From Dispatcharr v0.30.0 onward, failover rotation wraps back to the first
stream after a short cooldown once every stream has been tried, and a successful
connection clears the tried-set (earlier releases stuck on the last backup).
That means Podium's ordering beyond slot 0 is actively exercised during an
outage, and stability-ledger observations from pre-v0.30 Dispatcharr installs
will not match current rotation behaviour.

Reading that endpoint makes Dispatcharr sweep its own stale client entries as a
side effect. That is cleanup it does anyway and its own stats page polls the
same endpoint continuously, so a ten-second poll is well inside normal use — but
it is why this is a switch rather than an unconditional behaviour.

### Dispatcharr's live stream events

`PODIUM_CONNECT_EVENTS` lets Dispatcharr report stream failures and buffering
as they happen. On builds with the richer live-stream events (#1564), these
events name the stream involved:

- **`stream_switch`** — which stream the channel moved off, which one it moved
  to, and why. Podium closes the leg at the instant of the switch instead of at
  the next sample, and an operator's own switch (`reason: manual`) is recorded
  as a retune rather than billed to the stream it left as a failure.
- **`channel_error`** — the stall Dispatcharr could not switch away from. This
  is the one failure the poller structurally misses: when Dispatcharr gives up,
  the channel vanishes from `/proxy/ts/status`, and a vanished channel is
  charged to nobody because a viewer turning the TV off looks the same. The
  event names the stream that died, so the charge lands after all.
- **`channel_buffering`** shows brief stalls under Settings → Checking streams →
  Live playback diagnostics. Podium matches the channel and stream to the
  latest prior sample with confirmed viewer playback, up to 30 seconds old.
  Set a distinct `PODIUM_PROBE_CLIENT_USER_AGENT` so Podium can exclude its own
  probes. Podium stores no client details. Dispatcharr v0.35.0 can include speed
  relative to real time, seconds the buffer was empty, and seconds since the
  last buffering event. Older deliveries can omit these values. Buffering
  events do not change scores or queue soaks.

The sampling above stays on underneath. Events say *when*; only the samples say
*how long* — a delivery carries no watch time, so the poller remains what turns
viewing into minutes. A Dispatcharr without the events simply keeps the
inferred behaviour.

Setting it up needs one address: `PODIUM_CONNECT_URL`, the base URL Dispatcharr
can reach this install at (`http://podium:3456` between containers; inside
Kubernetes that is usually the service DNS, not the name a browser uses). With
the setting on, the worker manages one webhook per event: `Podium: stream switch`,
`Podium: channel error`, and `Podium: channel buffering`. It repairs changes to
these subscriptions, re-enables disabled ones, and removes obsolete ones.
Integrations in Dispatcharr's Connections list that are *not* Podium-named are
never touched. Turning the setting off (or clearing the address) takes Podium's
webhooks back down, so the switch is the whole contract. Each webhook carries a
token Podium generates into its own settings; a delivery without it is refused.

Queued deliveries are consumed — an event folded twice would charge a
failure twice — and one queued longer than a minute is dropped: by then it
describes a channel whose legs have moved on, and folding it late would close a
leg that is serving fine now. The failures it named are lost to the ledger,
which is the same undercount a sample that could not read the channel makes.

#### Queue diagnostics from viewer failures

When Connect is active and `PODIUM_SOAK_WINDOW` is set, Podium can queue a four-minute soak after a viewer failure.
The soak waits for quiet hours and spare provider capacity. Its results are advisory and do not change rankings.

[Dispatcharr's live proxy](https://github.com/Dispatcharr/Dispatcharr/blob/d45a431b93767724915403ce7ca9409f87b57298/apps/proxy/live_proxy/input/manager.py)
names the old stream in `stream_switch.previous_stream_id`. When a buffering timeout cannot switch streams,
it sends `channel_error` with `error_type: buffering_timeout` and the stalled `stream_id` when known.
Podium accepts automatic switch reasons `buffering_timeout`, `health_monitor`, and `max_retries_exceeded`.

The webhook does not identify the viewer or give an event time. Podium matches the delivery time, channel,
and failed stream against a prior `/proxy/ts/status` sample at most 30 seconds old.
The sample must show a client with a user agent different from `PODIUM_PROBE_CLIENT_USER_AGENT`.
Podium skips older builds that omit the required fields, preview streams, and failures that occur between polls without a match.
It ignores ordinary viewer stops, manual switches, and duplicate signals for the same stream within ten minutes.
The scheduling record retains only the stream ID and match time.

The Connect activity panel shows whether Podium has matched a failure to viewer playback. A working subscription
can remain in the waiting state if nobody experiences a matching failure.

**Settings → Checking streams → Dispatcharr live event activity** shows the
subscription check status, last accepted event, accepted delivery and receiver
error totals, subscription sync errors, and pending queue size. It refreshes
every ten seconds. A configured subscription is not proof of delivery; quiet
playback can legitimately produce no events.

The recent-deliveries table is separate from the processing queue, so emptying
the queue does not erase visibility. It shows the latest 25 deliveries from a
history bounded to 500 rows and 14 days, including the event, channel name (when
provided) or identifier, stream ids, switch reason/error type and receiver result.
Accepted means queued, not
necessarily attributed to a leg: missing stream ids and stale events may be
unusable. No raw bodies, authentication headers or tokens are retained in this
history. Receiver refusals carry fixed diagnostics, not untrusted body fields.

Totals persist beyond history retention and start when this version first opens
the database; earlier events cannot be reconstructed. Requests blocked by the
front-door access policy before the receiver runs are not counted. Transport
failures that never reach Podium remain visible in Dispatcharr's delivery logs.
The same view is available from `GET /api/connect/status`. `/api/metrics` exposes
`podium_connect_deliveries_total`, `podium_connect_receiver_errors_total`,
`podium_connect_sync_errors_total`, `podium_connect_pending_events`, and (after
the first accepted delivery) `podium_connect_last_received_timestamp_seconds`.

## Quality priors

Which probes the learned priors — and the Teamarr rules exported from them —
are allowed to measure. These are the **Settings → App settings → Learn & export → Which results to learn from** fields, and
setting them in the environment is the same as editing them there: everything
below is stored, so a value set here is the starting point rather than the last
word.

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_QUALITY_EVENT_ONLY` | `true` | count a probe only when its channel sat in a group set to `after_epg_start` or `assigned` |
| `PODIUM_QUALITY_INCLUDE_GROUPS` | *(empty)* | globs — `* SPORT*, *PPV*` — that admit a group whatever its policy says |
| `PODIUM_QUALITY_EXCLUDE_GROUPS` | *(empty)* | globs — `*VOD*, *MOVIE*, *24/7*` — that drop a sample however it was admitted |
| `PODIUM_QUALITY_MIN_SAMPLES` | `20` | fewest samples a stream name needs before it earns its own quality rule; the Quality tab still lists under-sampled names, dimmed |
| `PODIUM_QUALITY_POINTS_PER_MBPS` | `5` | what a measured Mbps above the median is worth in a pushed prior rule, and what a Mbps below costs; `0` drops the account, group and name priors, leaving the measured `quality_score` ladder on its own |

The last two were Quality-tab boxes once, which meant the rules previewed in
the browser were not the rules the scheduled push fitted — the push always ran
at the defaults. They are settings now, and both paths read the same value.

## Pushing rules to Teamarr

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_TEAMARR_URL` | *(empty)* | where Teamarr answers, e.g. `http://teamarr:9195`. Empty disables the push entirely — the export stays a file you download. A plain `http(s)` base only: a `#`, a `?` or a `user:pass@` in it is refused, because Podium appends its API path to this and a fragment would throw that path away |
| `PODIUM_TEAMARR_SYNC` | `false` | also push on the interval below. Off, the Quality page's button is the only thing that writes |
| `PODIUM_TEAMARR_SYNC_MS` | `86400000` | how often the scheduled push runs. A day |
| `PODIUM_TEAMARR_MIN_SAMPLES` | `200` | in-scope samples the profile must be fitted on before anything is pushed |
| `PODIUM_TEAMARR_MIN_CHANNELS` | `20` | channels the comparison below must cover before a *scheduled* push is trusted |
| `PODIUM_TEAMARR_PEAK_FRACTION` | `0` | Fraction (0–1) of the largest population measured over the last seven days. Raises the minimum population for scheduled pushes and previews. Zero keeps the absolute minimum. |

Every push — button or scheduled — scores the rules Teamarr is running against
the set about to replace them, over the same channels from the same verdicts,
and refuses if the ordering would get worse: fewer channels agreeing with the
measurements, or any rise in channels led by a dead or black stream. See
[usage](usage.md#pushing-straight-to-teamarr).

That comparison only covers channels Teamarr orders **that currently carry two
probed streams**, and an event channel's streams do not outlast the fixture — so
how much it can see depends on the hour the push happens to fire. One install
ranged between 0 and 236 channels over a week: a median of 96 in the evening
against 24 before breakfast. Two channels agreeing identically before and after
produce the same "no regression" as two hundred, so a push landing in a quiet
hour is effectively unchecked.

A scheduled push therefore **defers** rather than writing when it cannot see at
least `PODIUM_TEAMARR_MIN_CHANNELS`, and retries within the hour instead of
surrendering its turn until tomorrow — which walks the schedule towards a window
where the answer means something. The bar is the *lower* of that setting and the
busiest the install has been in the last week, so an install that never has that
many orderable channels is at its normal size rather than having a quiet hour,
and is never held back. Pressing the button on the Quality page is unaffected:
the floor stands in for an operator who is not there.

With `PODIUM_TEAMARR_PEAK_FRACTION` above zero, the required population also
includes that share of the recent peak. The larger minimum applies. If no push
succeeds for seven days, Podium uses the absolute minimum again. A manual push
on the Quality page bypasses this population guard.

The globs are comma- or newline-separated and are matched against **both** the
provider group and the channel group, using the same `*`/`?` syntax as the group
policy patterns.

None of this deletes anything. Every settled verdict is recorded whatever the
scope says; the gate is applied when the profile is *built*, so narrowing it
costs nothing permanent and widening it takes effect on the next read rather
than after another month of probing. `PODIUM_QUALITY_INCLUDE_GROUPS` is the only
one that reaches backwards — samples recorded before the policy was tracked
carry none, and naming their groups is what puts them back in scope.

Why the gate exists at all, and how to read what it dropped, is in
[Usage → What it learns from](usage.md#what-it-learns-from).

## Webhook notifications

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_WEBHOOK_URL` | *(empty)* | a JSON `POST` is sent here when Podium writes a channel, when a managed channel is left with nothing watchable, or when a pass fails. Empty turns notifications off. The URL is used verbatim — for an ntfy topic or a Home Assistant trigger the path *is* the destination — and a `user:pass@` in it is refused, because credentials in a URL sit in plaintext in both servers' logs |

Everything else is fixed. The events Podium sends, and when:

| Event | When | Once per |
| --- | --- | --- |
| `channel_updated` | the worker reordered a channel, assigned streams to it, or removed streams from it | write |
| `channel_down` | a managed channel ended a pass with no stream alive and in picture — a black slate counts as not watchable, an unmeasured channel does not count as down | transition into that state |
| `channel_recovered` | a channel that was down carries something watchable again, or has left the catalogue | transition |
| `run_failed` | a whole pass threw | the start of that failing streak |
| `test` | the settings page's **Send a test event** button | you pressing it |

Every event is one JSON object — `source: "podium"`, an ISO `sentAt`, and the
event's own fields. A channel id and name are always present; a
`channel_updated` carries the streams the write added or removed, with names
and providers; `channel_down` names the lead stream and why a viewer would
miss:

```json
{"source":"podium","sentAt":"2026-11-15T03:04:05.000Z","event":"channel_down",
 "channelId":743,"channelName":"HBO East","slots":3,
 "lead":{"streamId":75666,"provider":"Provider C","status":"dead"}}
```

Delivery is **at most once**: a failed send is logged and dropped, never
retried, because a retry turns "at most once" into "at least once" and a
consumer's automation does not want yesterday's news twice. A channel that
stays down is announced when it goes down, not once per pass — the tracking
survives a worker restart, so an ongoing outage is not re-announced every
time the pod cycles, and a recovery while the worker was down is announced at
the next pass instead of being lost. The URL is read per event, so editing it
in Settings takes effect on the next event rather than on the next restart.

A burst is capped at 20 events a minute; over that, events are dropped with
one log line rather than queued — a first pass with auto-assign on can
legitimately write hundreds of channels in minutes, and a consumer receiving
that burst is being attacked by a friend. The writes themselves are always in
the worker log, and [every verdict](usage.md#reading-every-verdict) is still
the complete API: the webhook is the tap on the shoulder, not the record.

Dry run writes nothing, so it also notifies nothing. Writes made from the UI
— a rules editor apply, the dead view's buttons — are not announced either;
the person who made them is looking at the result.

## Writing back

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_DRY_RUN` | `true` | never writes while set; set `false` to let it reorder |
| `PODIUM_REMOVE_UNMATCHED` | `false` | `true` unassigns unclaimed streams |
| `PODIUM_REMOVE_UNMATCHED_AFTER_MS` | `86400000` | how long a stream must stay unclaimed first; [see below](#removing-unmatched-streams) |
| `PODIUM_REMOVE_DEAD_AFTER_CHECKS` | `0` | unassign a stream after this many consecutive dead checks; `0` is off, [see below](#removing-dead-streams) |
| `PODIUM_AUTO_ASSIGN` | `true` | lets a pass put matched streams onto channels that do not carry them; `false` is reorder-only |
| `PODIUM_AUTO_ASSIGN_MAX` | `0` | ceiling on how many matched streams a channel may gain this way; `0` removes the cap |
| `PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER` | `0` | ceiling on how many of those each provider (M3U account) may contribute; `0` removes it |
| `PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER` | `false` | also unassign the worst-ranked streams a provider holds beyond that ceiling |

### Rules for deleted channels

A rule belongs to a Dispatcharr channel id, so deleting the channel in
Dispatcharr leaves its rule behind. It never runs, but it still counts: the
provider stream groups and the stream search show what it matches as claimed,
by a channel you can no longer find in the UI to fix.

Each pass removes those rules from the rules file on its own, with no setting.
Dry run does not stop it, because it writes Podium's file, not Dispatcharr. The
removed ids and names go to the log. Three things hold it back, because a rule
is aliases somebody wrote:

- **Only a 404 counts.** Missing from the channel list is a suspicion; each
  missing channel is then looked up on its own, and the rule goes only if
  Dispatcharr answers that the channel does not exist. A lookup that fails any
  other way keeps the rule until a later pass can ask again.
- **Most of the file at once is refused.** When more than half the ruled
  channels (and more than ten) are missing, nothing is removed and the log says
  why, once. That is what pointing Podium at a different or rebuilt Dispatcharr
  looks like, not a tidy-up.
- **The previous file is kept.** Before each removal the rules file is copied to
  `rules.json.pruned-<time>` beside it; the newest five copies are kept. Copy one
  back over `rules.json` to undo.

### Removing unmatched streams

`PODIUM_REMOVE_UNMATCHED` is the only setting that takes streams *off* a
channel, and it has no undo. Two things hold it back.

**Staleness is never grounds for removal.** Dispatcharr flags a stream
`is_stale` when its provider stopped listing it. During an outage that is the
provider's whole catalogue at once: the M3U comes back empty, every stream on it
goes stale, and podium cannot rank any of them because there is nothing to probe.
Removal used to read that as "no rule claims these" and unassign the lot — and
nothing put them back when the provider recovered, because an assignment is
something a channel remembers, not something a stream carries. A stale stream is
now kept wherever it sits, however long it stays stale. Cleaning up streams a
provider has genuinely dropped is Dispatcharr's job, not this setting's.

**Everything else waits.** A stream that really is unclaimed is removed only
once it has been unclaimed continuously for `PODIUM_REMOVE_UNMATCHED_AFTER_MS`
(a day by default). The clock starts the first pass that sees it unclaimed and
is thrown away the moment a rule claims it again, so a stream that looks
unclaimed for a single pass — a rule saved mid-edit, a provider group renamed
upstream, a catalogue fetch that came back short — never loses its assignment
over it. Set it to `0` for the old instant removal.

Checking one channel by hand and ticking the drop box ignores the waiting
period: that is an instruction about a channel somebody is looking at, not a
pass acting on its own. It still will not offer to drop a stale stream.

### Removing dead streams

The setting above is about a stream the rule stopped claiming. This is the other
case: the rule still wants it, the provider still lists it, and it simply does
not play any more. Ranking sinks a dead stream, which is enough while the
channel has something better — but a channel whose lineup died months ago is
carrying streams nobody can watch, and nothing else will ever clear them.

`PODIUM_REMOVE_DEAD_AFTER_CHECKS` is how many consecutive dead checks a stream
must fail before a pass unassigns it. Off by default.

**Checks, not hours**, because the checks are already spaced out for you: a dead
verdict is re-checked after 3 hours, then 6, 12 and 24, so waiting for the count
costs a provider nothing extra.

| checks | roughly how long it has been dead |
| --- | --- |
| 2 | 3 hours |
| 3 | 9 hours |
| 4 | 21 hours |
| 5 | 2 days |
| 6 | 3 days |

Whole numbers only, and any live verdict resets the count to zero. Queueing a
re-check by hand probes sooner than the schedule would, so it also reaches the
count sooner. The count is read at the moment a pass decides a write, not when
the pass began: a stream that answers mid-pass is safe that same pass, and one
that reaches the threshold mid-pass is acted on without waiting for the next.

**Only dead counts.** A black screen, and a stream under the bitrate floor, are
both *alive*: they sink in the ranking, they reset the streak like any other
live verdict, and this never removes them.

Three things it will not do:

- **Strip a provider that is having an outage.** When more than half of the
  streams Podium *manages* on a provider read dead, nothing of that provider's
  is removed on that pass. An outage looks exactly like every stream on the
  account dying at once, and it is the failure that made unmatched removal
  dangerous.

  The share is measured against the streams Podium manages on that provider --
  the ones it probes and holds verdicts for — not against the provider's full
  catalogue. A provider may list 20,000 streams while Podium manages 400 of
  them; judged against the catalogue, a total blackout would read as 2% dead
  and this guard would never once fire.

  Providers with fewer than four managed streams are not judged for an outage
  at all. One managed stream reads 1/1 dead the moment it dies, which would
  otherwise mean a permanent "outage" and a stream that could never be cleaned
  up — the opposite of what the setting is for.
- **Remove a stream it just saw working.** A stream the pass probed alive is
  exempt however long its streak was beforehand, and its count is already back
  to zero.
- **Touch a stale stream**, on the same rule as above: Dispatcharr marking a
  stream stale is the provider's business, not evidence about this channel.
- **Empty a channel.** The last stream is never removed, however dead it is. A
  channel carrying nothing serves nothing and says nothing about why.

Every removal is logged with the stream ids and their providers, counted in the
pass summary line, and recorded against the run in the database — `removed` on
the run row, and `podium_streams_removed_total` in the metrics, so the count
outlives the logs. Nothing happens under `PODIUM_DRY_RUN`, and a check-only
group is never written to at all.

Removal still has no undo: an assignment is something a channel remembers, not
something a stream carries. Nothing is recorded against the stream, so if the
feed recovers, auto-assign can put it back on a channel whose rule still matches
it — but a channel ranked off its own assignment has nothing left to match on,
and there it is gone for good.

### Auto-assign

An alias names the streams a channel should be ranked on. With
`PODIUM_AUTO_ASSIGN` on — the default — it also names the streams a channel
should *carry*: write a flat `ESPN` alias, add a provider, and on the next pass
its ESPN streams join the channel in rank order.

With it off, an alias only ever **reorders** what Dispatcharr already put on the
channel. A stream the alias matched but the channel does not carry stays a
ranking candidate that podium probes and then discards from the write, which
makes adding a provider a two-step job: wire its streams onto channels in
Dispatcharr, then let podium rank them.

> **Upgrading?** This defaults on, so the first pass after an upgrade may add
> streams to channels. Nothing is removed and no channel goes past the cap, but
> lineups do change. Set `PODIUM_AUTO_ASSIGN=false` to keep the old behaviour,
> or turn it off on the settings page.

What it will and will not do:

- **Only usable streams.** A candidate is assigned only if its verdict passes
  the same `isUsable` bar the ranker uses — alive, not a black screen, not
  under the bitrate floor. Dead candidates still get ranked (they have to, to
  sink) but are never added.
- **Only up to the cap.** `PODIUM_AUTO_ASSIGN_MAX` counts the matched streams a
  channel ends up carrying (`0` removes the cap). A channel already at or over it gains nothing.
- **Only up to the per-provider ceiling.** `PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER`
  subdivides the cap by provider — a Dispatcharr M3U account; the same upstream
  added twice as two accounts counts as two, because an account is all the cap
  can see. Each provider contributes at most that many usable streams, so a
  channel cap of 6 with 1 per provider fills from up to six providers, best
  first. A provider with nothing usable contributes nothing rather than filling
  its slots with junk: the ceiling spreads sources a viewer can actually be
  failed over to. Like the channel cap, it limits additions only.
- **Prunes same-provider excess only when asked.**
  `PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER` makes the ceiling also unassign: a
  provider over it loses its worst-ranked usable streams, down to the ceiling
  and never below it, and the room that releases is filled from other providers
  on the same pass. Removals it causes are named in the log and counted like
  dead ones. Two things to know first: the check panel carries the prune
  forward when it applies (the check sends the pruned ids along with the
  order), but an order applied by any other path — a curl, a script —
  re-appends what a prune removed, since such a caller restores everything its
  order leaves out and the next pass takes the excess off again. And a
  provider sitting at its ceiling can slowly trade members as verdicts flap
  between probes — read the log before pointing the prune at a busy channel.
- **Never removes anything else.** The channel cap limits additions only;
  lowering it will not unassign streams a channel already has. Dropping
  unmatched or dead streams remains `PODIUM_REMOVE_UNMATCHED`'s and
  `PODIUM_REMOVE_DEAD_AFTER_CHECKS`'s job; the per-provider prune above is the
  one deliberate exception.
- **Never resurrects a manual removal.** Taking a stream off a channel through
  the unassign endpoint records the decision, and no later pass assigns it back
  to that channel. Without that the button would be useless with this on.
- **Nothing under `PODIUM_DRY_RUN`.** Same as every other write.

The risk is a loose alias. `ESPN` also matches ESPN2 and ESPN Deportes, and with
auto-assign on that claim becomes a write rather than a discarded candidate. The
cap and the usable-only rule bound the damage, but they do not make a wrong
alias right — check a channel or two in the UI before turning this on across an
install. `podium_streams_assigned_total` counts what it has done, and every
assignment is logged with the stream ids and their providers.
| `PODIUM_WRITE_STATS` | `true` | publish results to Dispatcharr `stream_stats` |
| `PODIUM_PUBLISH_CONTENT_STATS` | `false` | publish advisory video-content evidence to Dispatcharr; requires stats publishing |
| `PODIUM_DEMOTE_CONTENT_FAULTS` | `false` | prefer a playable backup after independent video checks confirm a fault on a Podium-managed channel |

### Local content ordering

Use **Preview ranking impact** to compare the lineup with **Demote confirmed
video faults** on and off. A confirmed loop or freeze can change the first
choice only when the channel already has an eligible, playable alternative.
The worker keeps both streams assigned and uses the same technical scores.
Suspicions, reports and artwork matches alone do not change the order.

Podium checks the current programme and configured grace period before using
event evidence. It skips radio, excluded and measure-only channels, and
respects intentional-loop exemptions and active content holds. Check and
reorder history show the reason when content changes the first choice.
Verified recovery, expiry or disabling the setting returns the channel to
its normal ranking on the next eligible pass.

Keep this setting off while validating representative observations, especially
recovery and normal breaks in live coverage. The settings preview does not
change any orders. Worker dry run can log proposed orders using live identities.

### Advisory content stats

When enabled, Podium adds these fields to Dispatcharr's stream stats:

- `content_fault`: `1` for an independently confirmed loop or freeze, `0` for a
  sufficiently long clean check, or `null` for unknown. Treat a missing key as
  unknown too. Suspicions and faults with recovery pending are unknown.
- `content_observed_at_ms` and `content_expires_at_ms`: Unix milliseconds. Both
  are `null` for unknown. At or after expiry, treat the evidence as unknown
  even if a cached copy still says `1`.
- `content_evidence_version` and `content_stream_hash`: the proposed v1 format
  and the current Dispatcharr stream hash. Both are `null` for unknown.

Podium collects separate evidence for streams assigned to one eligible video
channel. It excludes shared streams, `after_epg_start` groups, intentional
loops, suppressed content findings, and recognized holding-screen samples.
It does not reuse observations from another stream identity or channel
context. An eligible always-on channel can publish evidence from a live
programme, scoped to that programme. Existing advisory evidence without a
recorded Dispatcharr source must be collected again after upgrading.
These fields do not change technical stats such as `alive`,
`blank_detected`, `stability_score`, or `quality_score`.

The worker reconciles evidence in bounded batches on its 30-second heartbeat,
even if no probe is due. It reuses assignments and guide data for up to one minute.
Turn off **Publish advisory content evidence** to withdraw the fields'
values on the next successful sync. Disabling **Write stats** or enabling dry
run pauses all stats writes, including withdrawals. Pending withdrawals resume
when stats writes are allowed again.
Dispatcharr receives a fresh stats update timestamp when the values change.
Teamarr may still have an older copy in its own cache.

Use this setting for advisory verification only. A plain
`content_fault|>=|1` rule cannot expire cached evidence if Podium is offline.
Leave the rule out of Teamarr automation until Teamarr checks the evidence
timestamp and stream identity when scoring and deciding whether to release a
pin. That contract is proposed in
[Teamarr #1374](https://github.com/Pharaoh-Labs/teamarr/issues/1374).

## Concurrency

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_MAX_CONCURRENT_PROBES` | `6` | ceiling across all lanes; `0` removes it |

## Metrics

`/api/metrics` serves Prometheus text format, derived from the database on each
scrape. The per-provider families are always present once a pass has written a
catalogue snapshot.

| Variable | Default | Notes |
| --- | --- | --- |
| `PODIUM_METRICS_CHANNELS` | `false` | also expose the per-channel source series — every managed channel's slots with provider and verdict; off by default because it scales with the catalogue (channels × slots × 4), opt in when debugging a specific channel |

A scrape job needs the path, and the token if you set one:

```yaml
scrape_configs:
  - job_name: podium
    metrics_path: /api/metrics
    scrape_interval: 60s
    authorization: # only with PODIUM_AUTH_TOKEN set
      credentials: <PODIUM_AUTH_TOKEN>
    static_configs:
      - targets: ["podium:3456"]
```

Verdicts change at pass cadence, and every scrape re-reads the whole probe
cache, so a minute is plenty.

### Stability series

Four gauges summarise the [stability ledger](usage.md#stability-the-failure-a-check-cannot-see):

| Series | Meaning |
| --- | --- |
| `podium_stability_streams` | streams seen playing inside the fortnight window |
| `podium_stability_watched_seconds` | observed serving time across them |
| `podium_stability_breaks` | failovers, dropped soaks and stalls recorded |
| `podium_stability_flapping_streams` | streams with at least two breaks *and* more than one an hour |
| `podium_stability_dead_channels` | channels where every stream has been measured and every one drops |
| `podium_soak_queue` | streams waiting to be soaked, labelled `source="manual"` / `"now"` / `"sweep"` |
| `podium_soak_follow_ups` | soak follow-up checks in the retained window, labelled `work="confirmation"` / `"recovery"` and `state="pending"` / `"started"` / `"superseded"` / `"expired"` |
| `podium_soak_follow_up_verdicts` | verdicts delivered in the retained window, labelled `work` and `verdict` — `confirmed_fault`, `ruled_out`, `reconfirmed_fault`, `verified_recovery`, `holding_screen` |

`podium_soak_queue` is split by source because the three mean different things:
`manual` drains whenever a pass has capacity, `now` is a baseline run going as
fast as the provider limits allow, and `sweep` waits for `PODIUM_SOAK_WINDOW`.
A single total would read as "nothing is happening" through a whole afternoon
when the queue is simply waiting for the right hours.

`podium_stability_dead_channels` is the one worth an alert above all: it counts
the state reordering cannot improve, so it is the one that needs a person.
`podium_stability_flapping_streams` It is counted per stream rather than derived
from the two above it, because a rate over a sum is not the same thing: one
dreadful stream and a hundred good ones average out to fine.

The two `podium_soak_follow_up_*` families answer what the soak follow-ups are
doing: whether second looks are being scheduled, picked up and answered, and
what they found. Rows live seven days past their due time and the table trims
at 50k, so these are window levels, not lifetime totals — a drop can be rows
aging out rather than checks stopping, and `rate()` on them reads retention as
readily as throughput. Every `work` × `state` and `work` × `verdict`
combination is zero-filled, so a series that vanishes is a scrape error, not a
zero.

Aggregates only, with no per-stream labels — a catalogue's worth of stream ids
is exactly the cardinality `PODIUM_METRICS_CHANNELS` exists to gate. The
per-stream view is on the check panel, where it has a name beside it.

### Example dashboard

[`docs/grafana/podium-provider-quality.json`](grafana/podium-provider-quality.json)
is a Grafana dashboard built on these families. Import it through
**Dashboards → New → Import** and pick your Prometheus data source from the
selector at the top. It has a provider scorecard, who holds each channel's
primary slot, verdict and resolution mix, why streams die, every managed
channel's sources in order (needs `PODIUM_METRICS_CHANNELS`), and the worker's
own health: freshness, deferral, lanes and lineup changes.

Every panel's description says how to read it, including the caveats below.
Time-series panels aggregate `by (provider)`. Without that, each restart of a
pod or container under a new `pod` or `instance` label draws a second line for
the same provider.

### Comparing providers

| Family | Labels | What it says |
| --- | --- | --- |
| `podium_provider_streams` | `provider`, `state` | distinct managed streams by verdict: `alive` (would rank as usable), `dead`, `black`, `low_bitrate`, `unmeasured` |
| `podium_provider_dead_streams` | `provider`, `reason` | why the dead ones died — `auth`, `not_found`, `client_error`, `server_error`, `timeout`, `unreachable`, `unsupported`, `rejected`, `probe_error`, `other` |
| `podium_provider_resolution_streams` | `provider`, `resolution` | distinct streams by measured height, whether or not usable |
| `podium_provider_bitrate_kbps` | `provider`, `resolution`, `stat` | median measured bitrate, overall (`resolution="all"`) and per bucket |
| `podium_provider_bitrate_measured` | `provider` | how many of those medians rest on a real measurement |
| `podium_provider_score` | `provider`, `stat` | median podium score over the provider's usable streams — the same 0..1 the ranker uses |
| `podium_provider_verdict_age_seconds` | `provider`, `stat` | how old the verdicts above are |
| `podium_provider_channels` | `provider` | distinct channels the provider appears on, at any slot |
| `podium_provider_rank1_channels` | `provider` | channels where it holds slot 0 |
| `podium_provider_rank1_healthy` | `provider` | of those, how many rank as usable |

The headline ratio is win rate, which needs the coverage denominator:

```promql
podium_provider_rank1_channels / podium_provider_channels
```

Against the total channel count instead, you would be measuring how big a
provider's catalogue is rather than how good its streams are.

Three things to hold in mind when reading these:

- **Check the ages first.** A lane pinned at its provider's `max_streams` gets
  round-tripped least often, so the providers you most want to judge carry the
  stalest verdicts. `podium_provider_verdict_age_seconds` is the only family
  that distinguishes "this provider looks excellent" from "this provider has
  not been checked since Tuesday".
- **Bitrate is only comparable within a resolution.** 4500 kbps is generous at
  720p and thin at 1080p, so `resolution="all"` scores a provider partly on its
  channel mix. Compare like buckets.
- **The population is survivors.** The catalogue holds only streams currently
  assigned to a channel, and podium removes streams itself — via
  `PODIUM_REMOVE_UNMATCHED` and the unassign endpoint. A provider's dead rate is
  therefore suppressed by however much cleanup it has already had. These
  families answer "best among the streams that are still in play", not "best
  supplier in the abstract".

`probe_error` on `podium_provider_dead_streams` is deliberately its own bucket:
a missing ffprobe or an unparseable payload is a local failure, and folding it
in with the rest would make whichever provider happened to be probed at the
time look broken.

Lane limits come from each provider's own `max_streams` in Dispatcharr. There
is no override: a second place to set the limit could only ever disagree with
the one the provider actually enforces.

`PODIUM_MAX_CONCURRENT_PROBES` is a different question and needs its own knob.
The lane limits protect the *providers*; peak concurrency is their sum, so
adding a provider raises how much of the *machine* a pass uses with nothing
bounding it. Every probe in flight is an ffprobe and an ffmpeg decoding video —
about 100MiB each at 1080p — which is how a 2GiB container gets OOM-killed at
nine concurrent.

## When there is nothing to do

A pass fetches every channel and stream from Dispatcharr, so once the cache is
warm, considering one every minute is load whose only possible answer is
"nothing is due". Three things keep a settled install quiet.

**A reorder that would not change anything is not written.** The computed order
is compared with the one Dispatcharr already holds, and an identical list is
skipped. Without this, a managed channel takes a PATCH every minute forever, and
every pass reports having reordered everything.

**The loop sleeps until the answer could actually differ.** When a pass probes
nothing, changes nothing, defers nothing and has nothing left it could probe,
the next one is scheduled for the earlier of two instants: when the earliest
verdict *it could act on* falls due, and when the earliest channel it held back
turns eligible. Both come from the pass itself, not from the cache: a verdict on
an excluded channel expires like any other and is never refreshed, so a
cache-wide answer would wake the loop every few minutes for work that does not
exist.

The second instant is what a gated group contributes, and the EPG window is
what makes it knowable. Podium reads `/api/epg/grid/`, which carries roughly a
day ahead, so the same rows answer both "what is airing" and "when does the next
event start". A channel waiting on kickoff opens at its programme's start plus
the grace period; one showing a countdown block opens when the next programme
marked *live* begins, plus that same grace. Both are exact times, so the loop
waits for them rather than polling towards them.

A group with `require_live` off is gated on start times alone, so it takes the
next start of anything rather than the next live one. A channel the window lists
no upcoming programme for cannot be dated at all, and falls back to when the
next grid arrives (`PODIUM_EPG_TTL_MS`) — nothing before that can change its
answer.

Every sleep is capped by `PODIUM_IDLE_MAX_MS`, half an hour by default. The cap
only ever *shortens* a sleep, so it cannot make a channel probe late — a kickoff
further out than the cap costs one extra pass, which finds the channel still
held back and goes straight back to sleep until the kickoff itself. What the cap
is really for is the one thing neither the EPG nor the cache can announce: a
stream the provider has just added, which it will then measure within the cap
rather than immediately.

Raise it if you would rather have fewer passes than prompt discovery of new
streams; an hour lines it up with `PODIUM_EPG_TTL_MS`, which is the longest
anything else here waits.

**A stream that stays dead is asked less often.** A dead verdict starts at
`PODIUM_DEAD_TTL_MS` and doubles per consecutive dead verdict, up to
`PODIUM_DEAD_TTL_MAX_MS` — 3h, 6h, 12h, 24h by default. A stream that has only
just dropped out is still rechecked as promptly as ever, because its streak is
1; one that has failed every check for a week is not. Any alive verdict resets
it.

That backoff is what makes the idle sleep above actually happen. Permanently
dead streams — HTTP 4XX and "Invalid data found", not flapping — are a
surprisingly large share of all probing, and without a backoff a handful of them
come due every minute or two. The backlog is then never empty, so the loop never
takes its idle sleep and runs at the minimum tick around the clock, crawling the
full catalogue to find a median of about two due streams.

Set `PODIUM_DEAD_TTL_MAX_MS` equal to `PODIUM_DEAD_TTL_MS` to turn the backoff
off.

## Streams whose bitrate never resolved

ffprobe declares no `bit_rate` on most live TS/HLS, so the number comes from the
short ffmpeg sample instead. When that sample does not land — disabled, timed
out, or empty — the verdict is "alive, 0kbps", which means *not measured* rather
than *delivers nothing*. The check panel shows these as **bitrate unknown**.

Two things follow from that:

**They are not treated as dead.** `PODIUM_MIN_BITRATE_KBPS` deliberately ignores
a zero, because a floor cannot judge a reading that was never taken.

**They rank behind every stream that does have a reading.** Scoring alone gets
this wrong: the bitrate term goes to zero, which costs the stream only its
weight, leaving an unmeasured 1080p50 feed above a 720p25 one measured at
2667kbps on resolution and fps alone. So ranking sinks an unmeasured stream
below anything measured, within whatever the ordering mode has already decided —
provider tiers and alias step order still come first, since those are explicit
curation and a missing measurement is no reason to overrule them.

The score shown next to such a stream is still its real score, which is why it
can read higher than the rows above it. That is the ranking saying "not proven",
not the score being wrong.

Because a demoted stream might genuinely be the best on its channel,
`PODIUM_UNKNOWN_BITRATE_TTL_MS` (30 minutes by default) expires its verdict
early so the next pass tries to measure it again, rather than leaving it parked
at the bottom for the full `PODIUM_LIVE_TTL_MS`. It can only ever shorten a live
verdict; set it to `0` to disable and let these expire with everything else.

If a stream is *persistently* unmeasurable, raising `PODIUM_ANALYZE_SECONDS` or
the probe timeout is the real fix — a short TTL alone will just re-probe it
every half hour to the same result.
