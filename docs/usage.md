# Usage

How to tell Podium which streams belong to which channel, and what to leave
alone. For environment variables and tuning, see
[configuration.md](configuration.md).

- [Matching](#matching)
  - [Sections](#sections)
- [Groups](#groups)
  - [Provider stream groups](#provider-stream-groups)
  - [Channel groups](#channel-groups)
- [Ranking](#ranking)
- [Importing existing rules](#importing-existing-rules)
- [Backup and restore](#backup-and-restore)

## Matching

Channels claim streams by **alias** — the plain channel name:

```
Movie Network East
```

Casing, accents, `USA:` prefixes, `FHD H265` suffixes and unicode decoration are
normalised away centrally, so an alias is just a name. Order is preference.

There are four layers, in descending order of how often you should reach for
them:

| layer | when to use it |
| --- | --- |
| **Alias** | The channel name. What you want almost always. |
| **Contains** | Whole-word substring, for a call sign buried in a longer name. Looser, and it will claim more than you expect — prefer an alias where one works. |
| **Exclude** | Reject a name — or one quality variant of it — even if an alias matches. |
| **Regex** | An escape hatch for what the first three cannot express. |

The UI shows what each rule matches alongside what Dispatcharr currently has
assigned, so you can see what a change would actually do. Contains and exclude
update as you type; alias rows commit when you leave the row. This is the
fastest way to find out that a `contains` you were about to save claims half
a category.

![The rules editor for one channel, with its aliases and every stream they match](images/rules-editor.png)

Each matched stream carries its last verdict — resolution, measured bitrate and
how long ago it was checked — so the cost of a rule change is visible in the
same place you make it. `new` is a stream your rules claim that Dispatcharr has
not been given yet; it stays unwritten until you save.

A stream that the channel carries but no rule claims is marked `NOT MATCHED`.
Use **+ alias** to claim it. To remove it from Dispatcharr, select **Remove**,
then select **Remove** again in the confirmation controls. Select **Cancel** to
keep the stream. Removal changes that channel immediately and keeps the order
of the other streams.

To remove several unclaimed streams, select the removal checkbox under
**Check now**, then apply the proposed order.

To stop the worker from changing a channel during cleanup, open the channel and
select **Pause channel**. The pause survives restarts and lasts until you select
**Resume now**. If you want the pause to end on its own, select **Resume automatically**
and enter a duration in minutes, hours, or days, up to 30 days.

Queued soak checks for the channel wait until the pause ends. You can still
remove streams manually or use **Check now** during the pause. If a stream still
matches the channel's rules, auto-assign can
add it again after the pause ends unless you excluded or blocked it.

### Badges and noise words

Providers stamp markers on a name to flag a feature — `◉` for catch-up, `▶` `⏺`
`●` for a 24/7 or recorded feed, `★` for a promoted one. Those are swept off
centrally, so an alias never has to carry one:

```
◉ USA: HBO East FHD      ->  HBO East
USA: HBO East 1080p ◉    ->  HBO East, 1080p
```

The sweep is the Unicode "Symbol, other" category rather than a list of the
glyphs seen so far, so a marker a provider invents next month is already
covered. `+` is not in it: `AMC` and `AMC+` stay two channels.

A trailing badge was the one that cost you more than typing. Quality tokens are
read right-to-left and the scan stops at the first thing it does not recognise,
so `HBO East 1080p ◉` kept the `1080p` welded to the name *and* went into
ranking with no resolution at all.

What no category can cover is the badges spelled as **words** — `CATCHUP`,
`24/7`, `NEW` — because each one is only noise on the catalogue it appears in.
Name them yourself:

```json
"defaults": { "strip": ["CATCHUP", "24/7"] }
```

Each entry is literal text, not a pattern, matched case-insensitively and
deleted from every stream name before anything else reads it — so the tokens
behind it are still parsed and the alias stays a plain name. A word-shaped entry
only matches a whole word: `"HD"` will not eat the end of `GOLD`.

**Optimization → Name cleanup** is the same list with the answer attached: type a word
and it says how many stream names it changes and what four of them become,
before you save it. Worth using, because a strip entry is the one rule that acts
on every channel at once.

Aliases go through exactly the same treatment, so a badge already written into
one keeps working.

## Sections

Normalising `AU:` and `US:` away is right until the prefix *is* the difference.
`AU: Sports Alpha` and `US: Sports Alpha` carry different events; a `FAST:` copy
of a network is usually a free ad-supported feed rather than the linear channel.
A bare alias claims all of them.

Qualify it with `@`:

```
@AU Sports Alpha           only streams whose prefix is AU
@!FAST News Central        any News Central except the FAST: ones
@US @USA Sports Alpha 1    either prefix
@^US @^USA Sports Alpha 1  either outermost prefix only
@"US East" News Central    quote a multi-word prefix
```

Order is still preference, so "prefer the AU feed but take any other if there
is none" is two lines:

```
@AU Sports Alpha
Sports Alpha
```

Qualifiers — `@` here, and the `~` in [Quality variants](#quality-variants) —
work on `contains` and `exclude` too. A prefix you name explicitly
beats the region denylist — `@AU Sports Alpha` matches on a channel whose
`exclude_regions` holds `AU`, since naming it is the more specific instruction.

A prefix written the old way (`Radio: Coast FM`) is still just a name: the
prefix is normalised off both sides, exactly as before. Only `@` constrains.

`@` matches the **leading words** of a prefix, or of the name when the provider
never punctuated one — which matters because the same section often appears both
ways, and only the punctuated one has a separator for `normalize` to lift. A
qualifier is a section marker, so it stops at four words: `@` is not a second
spelling of an alias.

Use `@^` when the prefix must be the first segment. This distinguishes
`US | NCAAF 02: ESPN` from `PL | US | ESPN`; `@^US ESPN` takes only the former.
`@^!PL ESPN` excludes a stream only when `PL` is its first segment. Ordinary
`@` continues to match nested sections, so `@MLB` still reaches
`US | MLB | ...`.

In the UI, **Find streams** lists the prefixes each name appears under with a
count — `AU ×3` `US ×5` — and clicking one adds the qualified alias. Searching a
word that sits *inside* a name offers the section chips rather than an alias,
because an alias there would be wrong.

## Quality variants

`@` answers the question at the front of a name. The tokens providers hang off
the **back** — `4K`, `H265`, `1080p`, `RAW`, `(Event Only)` — are the same
problem at the other end, and take a trailing `~`:

```
CNN ~4K            only the UHD copy
CNN ~!4K           any CNN except the UHD copy
CNN ~1080p         exactly that height
CNN ~hevc ~60fps   both, not either
```

Those tokens are the ones `normalize` lifts off the name, which is why they need
saying separately: "US: CNN 4K" and "US: CNN" both key as `CNN`, and that is the
whole reason one alias claims every variant.

Bracketed text is addressable the same way, and often it is the only thing there
is to name:

```
FS1 ~!"event only"    every FS1 except "FS1 4K (Event Only)"
ESPN ~!multi          not the "[HEVC Multi]" copy
~"event only"         the variant, whatever it is called
```

Brackets are stripped before a name is keyed — for decoration like `[Multi]`
that is right, and it is why an `exclude` of `FS1 (Event Only)` does **not** do
what it looks like: the bracket goes, the line means `FS1`, and the channel
matches nothing at all. Write the bracket as a `~` qualifier instead. A bracket
is matched whole *and* by word, because providers pack several tokens into one.

Unlike the quality words, bracket text is **not** in the bare vocabulary — an
`exclude` line of `Event Only` is a name and stays a name. A quality token can
never collide with a name (normalisation has already removed every one of them
from every name); bracket text has no such guarantee, so it takes an explicit
`~`. A qualifier may stand alone on the line, which is what makes the third
example above legal.

The marker is different from `@` on purpose, and sits where the thing it names
sits. `@` is the section in front, `~` is the token behind — so `@HD Sports`
still means the `HD:` section and nothing in an existing rules file changes
meaning.

Both ends combine, which is how one line says "that section's copy of that
variant, and nothing else":

```
@AU CNN ~4K        the AU section's 4K copy
```

Line order is still preference, so a qualified line above an unqualified one is
a fallback rather than a hard selection — `@AU CNN ~4K` above `CNN` takes the AU
4K copy where there is one and anything else where there is not. Reach for that
when a variant is *better*; most quality rules are the plain kind above, where a
variant should simply never be picked.

A resolution word means its **tier**, not the literal token: `4K` covers `UHD`
and `2160p`, because they are one feed described three ways. Write the height
(`~2160p`) when the exact number is the point.

Stacked `~` qualifiers are **all of**, where stacked `@` qualifiers are any of.
That follows from what each names: a stream sits in one section spelled several
ways, so `@US @USA` is one question with two acceptable answers; a stream carries
tier, codec and fps at once, so `~4K ~hevc` is two questions.

`exclude` reads the same tokens, and a bare one is the short way to say it for a
whole channel:

```
4K                 drop the UHD copy, whatever it is called
@US 4K             ...in the US section only
@US CNN ~4K        ...only that name, only that section
```

All of this is rejection and selection, not ranking. If you would take the 4K
feed but rank it below the others, that is [ordering](configuration.md), which
already sorts on measured resolution — reach for these when the variant should
never be selected at all, usually because it is bandwidth you are not going to
spend.

## Groups

Dispatcharr keeps one group list for two different things, and Podium treats
them separately: **channel groups** decide what gets probed, **provider stream
groups** decide what is a candidate at all.

### Provider stream groups

You turn groups on per provider in Dispatcharr, and a subscription enabled for
its sports channels also brings in what sits next to them: per-fixture event
feeds, auto-built groups, VOD dumps. Those streams are candidates for every rule
in the file, and a loose `contains` picks them up — a per-fixture feed named
after both teams is something a team channel will happily claim, and it is dead
by morning.

Switch the group off instead:

```json
"defaults": { "exclude_groups": ["PPV EVENTS", "Auto | *"] }
```

Its streams leave matching entirely — no alias, `contains` or leftover regex
reaches them. Names, with `*`/`?` globs, rather than ids: providers churn their
M3U and Dispatcharr rebuilds the groups, so an id list quietly lets them back
in. This is the same reason the channel-side policy grew `Auto | *`.

**Channels → Provider groups** lists the groups your providers actually
import, how many streams each holds and how many are currently claimed —
claimed first, since a group nothing matches is not worth reading — with a
toggle per group.

![Provider stream groups in Settings, with two groups switched off by glob](images/provider-stream-groups.png)

A group switched off by a glob is struck through and says which pattern caught
it, so an `exclude_groups` entry that is quietly claiming more than you meant is
visible rather than inferred.

For narrower choices, the **channel group** view can select provider stream
groups for all its channels. A **channel** can inherit that choice or override
it; the global Settings exclusion still wins. In the channel editor each alias
has its own row. Open **Sources** to see only the providers and provider groups
carrying that alias, then choose providers and exclude individual groups for
that provider. `ESPN NEWS` with a UK News group excluded still matches that name
from other groups; `ESPNEWS` is a different alias and can independently claim UK
streams. Exclude them from both rows (or at channel level) when the whole
channel must avoid that group. The live rows show each stream's provider group.
After saving a narrower rule, Podium offers a separate, explicit selection of
assigned streams to remove; saving the rule alone does not remove them.

In `rules.json`, the same choice can be written without changing the alias:

```json
{
  "aliases": ["ESPN NEWS", "ESPNEWS"],
  "alias_group_filters": {
    "ESPN NEWS": { "exclude_groups": ["UK News", "UK Sports"] }
  }
}
```

Channel entries and channel-group policies also accept `include_groups` and
`exclude_groups` arrays of provider-group names or `*`/`?` globs. A missing
`include_groups` means all groups; an empty array explicitly allows none.

### Channel groups

Policy is per Dispatcharr channel group:

| mode | behaviour |
| --- | --- |
| `always` | check the group's **ruled** channels on the normal freshness schedule (default) |
| `never` | never check; leave the ordering alone |
| `after_epg_start` | rule or not, but only once the channel's EPG programme has started |
| `assigned` | rule or not, on the normal freshness schedule |

Any of them can carry `measure_only`, which checks the group without ever writing to it — see
[Check only](#check-only-channels-another-app-owns).

The policy says *when* a channel is checked. What decides whether it is checked
at all is having a rule: under `always` — which is also what a group you have
never touched resolves to — a channel with no alias is not podium's to look at,
so a fresh install with an empty rules file checks nothing whatever its groups
say. The other two modes lift exactly that condition, which is the difference
worth reading the rest of this section for.

`after_epg_start` exists for event channels. A channel carrying a 2pm first
pitch is genuinely dead at 1pm — probing it then records a dead stream, sinks it
in the ranking, and the next person to tune in at 2:05 gets the worst stream on
the channel.

It waits for a programme the EPG marks **live**, not merely for one to be
airing. Event EPGs do not leave a channel blank until kickoff; they fill the gap
with a countdown block —

```
16:00Z–17:05Z  "Coming up: Minor League Baseball at 1:05 PM EDT"   is_live false
```

— whose start is the moment the countdown began, hours before first pitch. Gate
on that and the group is open all day, which is the opposite of what the mode is
for. Postgame blocks are the same problem afterwards.

If your EPG never marks anything live, every channel in the group is held back
with the reason `no live programme`, shown in the pass tally on the dashboard.
Set `require_live` to `false` on that group in `rules.json` to fall back to
gating on the programme's start alone:

```json
"groups": { "3618": { "mode": "after_epg_start", "require_live": false } }
```

It works the same way on a name pattern, alongside `grace_minutes` and
`window_minutes`.

Probing starts `grace_minutes` after that live programme begins — 5 by
default, because providers rarely have the feed up on the minute and a probe
that lands early records a stream about to come good as dead. Set it from the
**Check from** menu on an after-kickoff group, or on its row under name
patterns; 0 to 180 minutes. Probing stops `window_minutes` (180) after the
start, which has no control in the UI.

Name patterns like `Auto | *` apply a policy to groups that do not exist yet,
which matters because Dispatcharr creates groups on its own.

`after_epg_start` and `assigned` are the two policies that cover channels with
no rule at all, by taking the channel's own assignment as the rule. Channels
created by another app — a scheduler that spawns one per fixture — have streams
assigned but nothing in the rules file naming them, so under `always` podium
leaves them alone; in one of these groups it ranks what the channel already
carries instead. `assigned` is that bargain for a lineup you have already built
by hand: point it at a group and podium keeps the order of every channel in it
honest without your writing a single alias. It still only reorders, never
assigns, and streams in a provider group you excluded stay out. Such a channel
shows as `assigned only` in the channel list.

An alias is still worth adding on top, per channel, where the order is not
purely a question of measurement: alias order is preference, and `exclude`
keeps a variant out of the ranking altogether. Rank-by-assignment has neither —
every stream on the channel is a candidate, scored on what it measures.

![A channel group with its policy chips and the channels it holds](images/group-policy.png)

The policy is the row of chips at the top of a group. `assigned` is what
Dispatcharr has on the channel now; `matched` is what your rules claim — the two
differing is how you spot a stream the provider has just added.

#### Check only (channels another app owns)

A fixture channel created by Teamarr carries its own idea of stream order and
rewrites it on its own schedule. A reorder written from Podium is overwritten,
which makes the two applications take turns clobbering the field a viewer
actually reads — and Podium loses that race by design.

What is worth having from those channels is the *measurement*. Checked after
kickoff, while nobody is watching, they are the only source of what the right
order would have been, which is what the quality priors are fitted from and what
the exported rules hand back to the app that owns the channel.

Toggling **Check only** on a group — or `"measure_only": true` in
`rules.json`, on a group or a name pattern — keeps everything
except the writes:

| still happens | suppressed |
| --- | --- |
| the check, at the time the policy says | writing the stream order |
| the cached verdict and its TTL | assigning a matched stream to the channel |
| the quality sample the priors are fitted from | |
| `stream_stats` published to Dispatcharr | |

Auto-assignment is suppressed with the reorder, and deliberately so: adding a
stream to a channel another app curates is the more intrusive of the two writes,
not the lesser.

It is orthogonal to the mode, so the natural setting for a Teamarr install is
both at once — check once the fixture is under way, and never write:

```json
"group_patterns": [
  { "pattern": "Auto | *", "mode": "after_epg_start", "measure_only": true }
]
```

Channels handled this way are counted as `checked only` in the pass line on the
dashboard rather than folded into `already in order`, which means something
else — that the channel was checked and found correct. These were ranked and the
ranking was withheld.

#### Audio only (Radio & Music groups)

Channels carrying radio stations, Sirius XM, or music feeds have audio tracks but no video stream. By default, Podium expects video streams and treats video-less feeds as dead, black-screened, or sub-floor.

Podium can also detect these channels on its own. Dispatcharr v0.32 and later
mark radio streams (from the M3U's `radio` attribute, or an override set on the
channel in Dispatcharr) and expose the result per channel as `effective_is_radio`.
Podium reads that on every catalogue refresh and checks those channels as audio
only with no toggle and no rules entry — a provider that files its radio
stations under a group nobody named is still classified correctly. These
channels show as `· radio` in the group's channel list. The group toggle still
wins over Dispatcharr's classification, and nothing is auto-detected on older
Dispatcharr versions, which simply do not report the field.

Toggling **Audio only** on a group (or adding `"audio_only": true` in `rules.json` or group name patterns) tells Podium to:
- Accept streams with valid audio tracks as healthy (`alive: true`).
- Skip video black-screen detection during probing to prevent stream mapping errors.
- Bypass the video bitrate floor (e.g. 500kbps) while still validating audio channel counts and audio bitrates.
- Score and rank streams by audio quality (channel count, codec, sample rate, and audio bitrate).
- Auto-assign matched radio streams to radio channels normally.

Podium records every audio track from each new probe, including its language,
codec, channel count, layout, bitrate, sample rate, and stream index when available.
Ranking still uses the track with the highest channel count. Ties use the first track.

With stats publishing enabled (`PODIUM_WRITE_STATS=true`), Podium sends the full
track list to Dispatcharr. Dispatcharr v0.34 or later can display these tracks
and group them by language. Podium also exposes them as `audioTracks` in probe
history and `lastAudioTracks` in verdicts. Unknown languages remain unlabeled.

Older cached results have no track list. The next probe fills it in.
To collect it sooner, queue a re-check for the channel or group.

A cached verdict also remembers whether it was taken under the audio-only
assumption. When a channel flips — Dispatcharr reclassified it, or the toggle
changed — every verdict taken the other way is re-checked on the first pass,
rather than waiting out a TTL that can back off for days.

#### Minimum resolution

Ranking alone will put a provider's 720p copy of a channel first whenever it
scores best, and a generous bitrate at a lower resolution is enough to do it: a
720p50 feed at 12Mbps outscores a 1080p25 one at 3Mbps. A floor says what a
channel should lead with instead. Set it on a group or a name pattern:

```json
"groups": { "3618": { "mode": "always", "min_resolution": "1080p" } }
```

or on one channel, in its rule:

```json
{ "channel_id": 812, "aliases": ["BBC One"], "min_resolution": "none" }
```

The choices are `720p`, `1080p` and `2160p`; a floor names a line count, not a
scan type, so `1080i` is read as `1080p`. A setting that is none of these is
ignored and logged on load — Podium never silently applies a floor you did not
write, or drops one you did.

Each level overrides the one above it, and `none` is how anything opts out of a
wider floor: a channel opts out of its group's — the SD simulcast in an
otherwise HD group — and a group opts out of a name rule's. There is no global
floor, because what suits one group is wrong for the next.

A stream clears the floor on its height *or* its width, so a letterboxed film at
1920×800 counts as 1080p, and so does anamorphic 1440×1080. 1600×900 does not.
A stream with no picture at all — a radio feed matched onto a video channel, or
a probe that never resolved the dimensions — does not clear a picture floor.

Falling below the floor is not the same as being broken:

- the stream sinks below every stream that meets the floor, whatever the
  ordering mode;
- it still ranks ahead of dead, black-screened and sub-bitrate streams;
- streams below the floor keep their quality order among themselves, so a
  channel where nothing clears it ranks exactly as it would without one;
- it is never auto-assigned, and it does not count against
  `PODIUM_AUTO_ASSIGN_MAX` or `PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER`, so a
  capped channel carrying nothing but sub-floor streams still has room to be
  given one that clears it;
- it is never removed. The floor decides order and what gets added, not what a
  channel already carries.

In the UI a group's floor is the **Min resolution** menu beside its policy
chips, a name rule's is the menu on its row, and a channel's is **Minimum
resolution** in its editor, saved with the rule. **Check now** says when a
stream sank because of it.

#### Maximum resolution

The floor's mirror, for the provider that carries the same channel in 1080p
*and* 4K: everything in the ranking prefers the bigger picture, so the 4K feed
takes slot 0 on merit. A cap says where a channel should stop — an operator
whose client, bandwidth or panel tops out at 1080p would otherwise be
maintaining an alias purely to keep the bigger feed out. Set it the same three
ways:

```json
"groups": { "3618": { "mode": "always", "max_resolution": "1080p" } }
```

```json
{ "channel_id": 812, "aliases": ["Sky Sports Main Event"], "max_resolution": "1080p" }
```

The choices, readings and override chain are the floor's exactly: `720p`,
`1080p` and `2160p`; `1080i` reads as `1080p`; an unreadable value is ignored
and logged; a channel overrides its group, a group a name rule, and `none` opts
out. A cap at or above a floor is fine; a cap *below* one — at the same level,
where both are set — is refused on save, because it leaves a channel where
nothing can be usable and is always a mistype. Set across levels (a channel
floor against a group cap) it is not checked, and simply leaves nothing
usable, which the check panel shows plainly.

A stream breaches the cap only when its height *and* width are both over it, so
the same letterbox and anamorphic tolerances apply: 1920×800 and 1440×1080 sit
under a 1080p cap, 2560×1440 and 3840×1608 do not. A stream with no picture at
all sits under every cap — "at most" cannot be breached by nothing.

Being over the cap is treated exactly like being under the floor: the stream
sinks below every stream inside the bounds, keeps its score and its order among
the other over-cap streams, ranks ahead of anything actually broken, is never
auto-assigned, never counts against the assign caps, and is never removed.

In the UI the controls sit beside the floor's at all three levels — **Max
resolution** on a group, the second menu on a name rule's row, **Maximum
resolution** in the channel editor — and **Check now** says `(over the 1080p
cap)` when a stream sank because of it.

#### Preferred audio language

Open a channel group and enter a code such as `es`, `spa`, or `en-GB` in
**Preferred audio language**. Select **Save language**. To use the usual order
again, clear the field and save. In `rules.json`, set `preferred_audio_language`
in the group's entry.

Podium uses the base language, so `en-GB` and `eng` both match English.
A match on any measured audio track can make up less than 0.05 on the 0–1
quality scale. Health checks and explicit provider or alias priorities still
take precedence. The preference does not remove any existing feed.

**Check now** shows the matching track, if any. It also distinguishes an
untagged or unmeasured track from a feed with tags in other languages.
Your playback client still chooses which track to play.

## Re-checking on demand

The freshness target is a floor, not a schedule. "Nothing older than 24 hours"
is satisfied by a library measured at four this morning, which is not the same
as being ready for something that is on tonight — and the streams a provider
swaps out during the day are exactly the ones you find out about at kickoff.

Three buttons say "look again anyway":

| where | scope |
| --- | --- |
| **Re-check this channel**, in a channel's **Check now** panel | every stream on that channel |
| a group's page | every stream on every channel in that group |
| **Progress** | the whole catalogue |

All three **queue** work rather than doing it. They write a single timestamp, and the
planner then treats every verdict older than it as expired, so the next pass
picks the streams up through the ordinary machinery: provider lanes at their own
limits, the pass yielding the moment somebody starts watching, and event
channels still held until their programme has actually started. Nothing about a
re-check bypasses any of that — it only stops the cache answering for those
streams.

The worker notices within 30 seconds, even from the middle of an idle sleep.

Cancelling is free. Nothing was deleted from the cache to queue the work, so
dropping the request puts the existing verdicts straight back into service, and
whatever was already re-probed stays re-probed.

The scopes overlap harmlessly: a channel is held to the latest request that
covers it, and each request finishes on its own once its streams have been
re-probed. Queueing the whole catalogue drops the group and channel requests
underneath it, so cancelling it leaves nothing small still running.

Two things to know before queueing the whole catalogue:

- On a large install this is hours of probing, and the day you most want it —
  a house full of people with the TV on — is the day it spends most of its time
  paused for viewers. Queue it in the morning, not at half past five. If one
  long session keeps stopping everything, **Keep probing providers nobody is
  watching** in Settings narrows the pause to the account being streamed from;
  see [configuration](configuration.md#when-one-viewer-stops-everything).
- Event channels are the ones a morning re-check helps least. A channel in an
  `after_epg_start` group is held back until its programme is live whether or
  not you asked, which is the whole point of the mode: probing a feed that is
  not up yet records a dead stream and sinks it. For those, queueing the group
  an hour or two before kickoff is worth more than queueing everything at nine.

For a single channel, **Check this channel** in the same **Check now** panel is
faster still — it probes on the spot and shows the ordering the results imply
without writing anything. **Re-check this channel** is the patient version: it
waits for the worker, and the new verdicts rank the channel in the ordinary
pass. To probe all channels in a group immediately on demand, use
the **Check all** button on the group view.

## Restoring a previous stream order

Open **Reorder history** in the channel’s **Actions** panel. Select an entry,
then choose **Preview restore**. Compare the live order with the order to
restore. To put that order back, choose **Restore previous order**.

Podium keeps up to 20 successful reorders per channel for 30 days. It records
worker reorders and orders applied from the UI. If the live stream IDs or their
order differ from the saved result, Podium refuses the restore.
The worker can rank the channel again on a later pass.

## Ranking

Step order first (an alias you put first wins), then a weighted score:
resolution, bitrate, fps, codec, audio. Dead streams sink to the bottom, and so
do streams below `PODIUM_MIN_BITRATE_KBPS` or showing a black screen — a slate
is not a fallback. A group or channel can also set a
[minimum resolution](#minimum-resolution): streams below it sink too, but ahead
of the broken ones. The weights are normalised by their total, so only their
size relative to each other matters.

Audio earns its weight where a provider carries the same channel twice, once
with 5.1 and once without. Podium reads the richest audio track a stream has —
channel count first, the track's own bitrate to separate ties — and a new
install starts that weight at 0.1: enough to decide between feeds whose video
already ties, never enough to promote a 720p stream over a 1080p one on the
strength of its soundtrack. An install that predates the setting keeps it at 0,
so upgrading never reshuffles a lineup nobody asked to change; raise it in
**Optimization → Ranking** to opt in.

A channel whose 5.1 only appears during live coverage will change position
between passes. That is the measurement being honest about a stream that
genuinely changed.

**50i is not 50p.** An interlaced 1080i25 feed carries 25 frames a second as 50
half-pictures, and an encoder that codes those halves separately makes ffprobe
report it as 50fps. That let a 25fps stream win the fps term outright and — with
the better bitrate interlacing is cheap enough to afford — outrank genuine 50p
feeds. Podium now reads ffprobe's `field_order` and scores an interlaced stream
on the frames it actually carries, so 50i is ranked exactly as the 25p feed it
is. Nothing else changes: the penalty is the fps term alone, so a 50i stream
with a real bitrate advantage can still win on it.

This is the number Podium publishes as `source_fps`, so Dispatcharr's channel
table and Teamarr's `stats_metric` rules both read the honest rate. Note the
consequence for an existing rule: `source_fps >= 50` stops matching interlaced
streams, which is the point — they never carried 50 frames a second. What
ffprobe actually said is still published beside it as `reported_fps`, with
`scan_type` and `field_order` to explain the difference.

There is no interlaced format with 50 whole frames a second, which is what makes
the halving safe — an interlaced stream reporting 50 or 60 is quoting its field
rate. A stream whose field order ffprobe could not determine is left alone
rather than guessed at, as is one already reporting coded frames (1080i25 read
as 25 stays 25). Verdicts cached before this existed carry no field order and
rank exactly as they did until they are next probed.

**HLG is not HDR10.** A provider carrying both HDR flavours of the same channel
presents them identically in every stat Podium used to publish — both are
`hevc`, `yuv420p10le`, 3840x2160 — so nothing reading them could tell the two
apart. Podium now publishes ffprobe's `color_transfer` (`arib-std-b67` for
HLG, `smpte2084` for HDR10/PQ, `bt709` for SDR) and `color_primaries` (`bt2020`
or `bt709`) beside `pixel_format`. In practice, UK UHD sport reaches a
Dispatcharr install as PQ: every HDR stream observed so far reads `smpte2084` +
`bt2020`. HLG is handled the same way but has not yet been seen on a real
stream, so that half of the mapping rests on ffmpeg's documented name rather
than a sample. Live TS streams often omit both fields -- about a third of one
night's probes, all of them otherwise clean -- and then the keys are `null`
rather than an empty string, so "unknown" stays distinguishable from a value
and from a failed probe. **A Teamarr rule cannot use them directly**: Stream Stats rules
compare numbers only, so `smpte2084` never matches a threshold, and `is_unknown`
fires for a string as readily as for `null`. For that, Podium also publishes
`hdr_format`: the same reading as a small number a `stats_metric` rule can
threshold — `0` for a declared SDR transfer, `1` for HLG, `2` for HDR10/PQ, and
`null` when ffprobe did not say, so `is_unknown` still means unknown rather than
SDR. `hdr_format >= 1` is any HDR stream; `== 1` or `== 2` picks a flavour.
Two things share a value on purpose. `0` covers every declared transfer that is
not one of the two -- `bt709`, but also `smpte428` or a `bt2020-10` -- since for
ordering the question is only whether the stream is HDR. And `null` covers a
Dolby Vision profile 5 stream as well as an undescribed one: DV carries its
colour in its own metadata rather than the fields ffprobe reads, so `is_unknown`
catches both, and a DV feed ranks like an unprobed one until someone teaches
the probe to read it.

Podium can rank on it too, if asked. **Optimization → Ranking → Advanced**
has a *Preferred HDR format* of no preference, HLG or HDR10 (PQ), and an *HDR*
weight beside the others. With a flavour chosen, a stream carrying it scores
full marks on that term, the other flavour scores nothing, and SDR or unknown
sits halfway. That is a tilt, not a tiebreak. At the 0.05 a new install starts
with, the preferred flavour still leads the other while carrying about 1.9 Mbps
less HEVC — around an eighth of a 15 Mbps UHD feed — and an SDR or untagged
stream overtakes the flavour you did not pick with about half that deficit. It
cannot lift a 1080p stream over a 2160p one, or a thin stream over a healthy
one. With no preference the term is the same for every stream and drops
out of the ranking, so an install that predates it, or never picks a flavour,
ranks exactly as before. Streams probed before Podium read these fields sit at
the halfway mark until their next probe.

Bitrate is *measured*, not read from the container: live TS/HLS almost never
declares one. Podium reads a few seconds of the stream, which also gives it the
black-screen check from the same read, so it costs one provider connection
rather than two.

### Provider-diverse backups

In **Optimization → Ranking**, set **Provider-diverse backups** to **First backup**
or **First two backups**. The feature is off by default.

The first stream stays in place. Podium can move a backup forward if its
provider is independent of the providers above it. At the default 5% tolerance,
its quality score must be at least 95% of the score of the stream it displaces.
If a promotion shifts a stream to slot three, Podium uses that stream's score
when it considers a promotion into slot three. Podium respects provider order,
alias steps, and audio language preference. It does not add or remove streams
to diversify the lineup.

If providers share an upstream, give them the same name under **Shared
upstreams**. An upstream is a source that supplies streams to the providers.
Podium ignores case when it compares names. These names do not change connection limits.

Select **Preview ranking impact** to see which channel orders change.

### Retaining a healthy primary

In **Optimization → Ranking**, turn on **Retain a healthy primary** to reduce
switches between streams with similar scores. It is off by default.

With the default settings, a challenger needs a score at least 4% higher in two
consecutive fresh comparisons. Each comparison uses new measurements of both
streams since the last counted comparison. Reusing cached measurements does
not add a confirmation. If the first stream becomes ineligible or an explicit
ranking rule changes, Podium can switch without waiting.

Use **Preview ranking impact** to see whether the saved evidence supports a
switch. The metrics `podium_channel_primary_changes_total` and
`podium_channel_backup_reshuffles_total` count worker writes separately.

### Soak diagnostics

Soaks are long checks that hold a stream open. They report gaps in media progress
of four seconds or more, separately from disconnects. If media progress is
unavailable, Podium cannot tell whether the stream stalled.

When a cached check shows a video track, a soak can sample about one frame per second
from the same connection. One soak at a time can sample video. The sampler
looks for a freeze of at least twelve seconds or two matching cycles of about
four to sixty seconds. By default, Podium stores findings without saving images.

These results do not change ranking. A static shot or an intentional replay
can look like a freeze or loop. Small changes and longer loops can escape
detection. Repeated audio alone cannot tell whether video is frozen, and a
frozen picture can have live audio. This sampler uses video for both findings.

The same soak can sample one audio track. The result shows which track Podium sampled
and for how long. Podium reports sustained silence after at least 15 consecutive seconds
below the sound threshold. Short quiet passages, missing tracks, and failed analysis
have separate results. Podium stores no audio samples, and these findings do not change ranking.

To skip audio analysis where silence is expected, use **Skip soak audio analysis for groups**
in the soak settings. Enter comma-separated Dispatcharr group IDs.
Podium still checks a stream if it is also assigned to a channel in a group without an exemption.

### Needs attention

Open **Overview → Needs attention** to see playback problems, missing evidence,
and backup recommendations. Select **All playback issues** under **Finding type**
to see stalls, freezes, loops, and holding screens. One channel can have several
findings. Use the actions on a finding to open the channel, queue a soak, or review ranking.

If the programme guide has a next event, you can snooze a finding until that
event starts. Suppression hides only that type of finding on that channel.
Select **Show hidden findings** to restore it. Neither action changes probe
verdicts or channel order. The dead stream list remains below the inbox.

### Reviewing captured screens

To review regional blackout messages or other holding screens after a
broadcast, turn on **Capture still screens for review** under **Settings →
App settings → Checking streams → Stability and long checks**.

When an existing long video check sees a detailed, still picture for at least
12 seconds, Podium can save one grayscale thumbnail. You can queue a soak on
a channel or group, or let scheduled soaks capture candidates. A screen can only
be captured while a check is sampling it. Moving or animated screens may not
appear in the review queue.

Open **Reliability → Screen review** to see the thumbnail, feed, provider,
capture time, and programme when available. Podium groups similar captures.
Enter a label such as “Regional blackout” and select **Remember holding
screen**, or select **Dismiss** if the picture is ordinary programming. Podium
keeps at most 128 recent capture records, and thumbnails expire after seven
days or are removed when you review them. A remembered screen keeps only its
fingerprint, which future video checks can match across channels. A review
does not change stream order.

### Stability: the failure a check cannot see

Every measurement above is a snapshot. ffprobe resolves codec, resolution and
bitrate in a few seconds, and a stream that answers well in those seconds is
ranked as a good stream. Some are not: a feed can play perfectly for forty
seconds and then go silent, over and over. It probes clean every pass, takes
slot 0 on merit, and is unwatchable.

Podium learns about that by watching Dispatcharr watch it. The `/proxy/ts/status`
endpoint reports, per live channel, which stream is feeding it, when the session
started and how many bytes it has pulled. Sampling that every ten seconds while
somebody is watching reconstructs what no probe can reach: how long each stream
actually held.

Two things count against a stream, and both are unambiguous:

- a **failover**, where the stream serving a session changes while the session
  carries on. Dispatcharr only does that because the feed failed.
- a **stall**, where the byte counter stops advancing while somebody is still
  watching. This is the same-URL reconnect, which moves neither the stream id
  nor the session and would otherwise leave no trace at all.

A session that simply *ends* is charged to nobody. From outside, a channel
stopping because the feed died looks exactly like a channel stopping because
somebody switched over to the news, and there is no field that separates them.
So it counts as clean watched time and no failure — which under-counts real
failures and never invents one.

Dispatcharr builds whose Connect events carry a stream id can say which it was,
and [Podium will listen](configuration.md#dispatcharrs-live-stream-events):
the switch that failed over closes its leg at the instant it happened, an
operator's manual switch stops being billed as a failure, and — the reason to
turn it on — a stream Dispatcharr gave up on is charged to the stream that died
instead of escaping as clean watched time.

**It only ever subtracts within the measured.** A stream with a clean record
scores full marks on this term; a stream nobody has ever watched gets no term
at all — `null` where the score is published, and excluded from
`quality_score` rather than counted as full marks. Turning the weight up cannot
make a stream outrank an identical one by having been watched more, and an
unwatched stream cannot out-score its way past a measured one either: once the
weight is on, the ordering sinks never-observed streams below every measured
one, the same "unmeasured is not better" rule it already applied to unmeasured
bitrates. Viewer playback and full-length soaks can add stability evidence for
an unmeasured stream. A clean backup screening does not count.

The weight is seeded at 0.15 on new installs and 0 on existing ones, like every
other term added since the first release. On the H.264 1080p feed it was
measured against:

| | score |
|---|---|
| clean | 0.5449 |
| two drops in six hours | 0.5123 |
| two drops in 110 seconds | 0.4165 |
| never observed | 0.4767 — no term, and sunk below all three by the ordering |

and the streams it then has to place against: a clean 1080p at 2 Mbps scores
0.4493 and a clean 720p at 3 Mbps scores 0.4275, so both beat the flapping
5.3 Mbps feed — while a clean 480p at 1.2 Mbps scores 0.3415 and does not. A
demonstrably flapping stream loses slot 0 to any comparable stream that holds,
without falling below a genuinely poor feed it would still be better than
between drops. The occasional dropper gives up 0.033 and moves nowhere.

Two drops are needed before the term bites at all. One is an incident — an
encoder restarting, a moment of weather — and demoting on it would make the
ranking jumpy in a way nobody could explain.

**Max drops per hour**, under Advanced on the same page, is the harder version:
a stream over the line is ranked after every stream that is not, whatever its
picture looks like, and is never served first. It stays ahead of streams that do
not play at all — it is sunk, not condemned. Off by default.

### Compare audio across feeds

Audio comparison looks for feeds that carry the same broadcast. An audio
fingerprint is a compact description of a short sound sample. Podium compares
these fingerprints to find matching feeds, feeds with different audio, and how
far ahead one matching feed is of another.

1. Open a channel in the channel editor.
2. Under **Check now**, select **Compare feeds**.
3. Select **Check channel** and wait for the results.
4. Read the playlist or audio result and the labels beside each stream.

Podium first looks for HLS playlist timestamps. If every feed has a usable
timestamp, the check shows how far the latest complete segment is behind the
clock. This depends on the provider's timestamps and does not say whether the
feeds carry the same programme. Otherwise, Podium compares one complete
MPEG-TS segment from each eligible playlist. Identical bytes show that a pair
served the same segment. Different bytes do not rule out the same broadcast:
even repackaging a feed can change its bytes.

If some feeds can be read but still need to be compared, Podium records about a
minute of audio per feed. Both the short playlist and segment reads and the
audio captures use the existing provider connection limits.

Podium records every feed at the same time and searches for lags of up to 40
seconds. Two feeds of one channel are rarely in step. A player, and Podium,
start a stream three segments from the end of its playlist, so a feed cut
into 10-second segments is read 20 to 30 seconds behind its live edge, and
one cut into 4-second segments 8 to 12 seconds behind, before any
transcoding. A feed that carries the same broadcast 20 seconds behind the
others is a delayed copy, not a different channel.

The result can confirm agreement, identify audio outliers, show partial
agreement, or report an inconclusive comparison. Each pair of feeds then reads
one of these ways:

- **`Feed A 12.0 s ahead`**: the same audio, with a lag. Feed A reaches each
  moment of the broadcast 12 seconds before feed B does.
- **`in step`**: the same audio, within half a second of each other.
- **`lag uncertain: it repeats`**: the same audio, but what is on air repeats,
  so several lags fit. Podium withholds the number rather than guess. Run the
  check again when the programme resumes.
- **`different audio`**: the feeds do not carry the same broadcast at any lag
  that was searched. It can indicate the wrong broadcast, but a different
  commentary track over the same picture can also differ. Review the feed
  before acting.
- **`too little audio in common to compare`**, shown with a dash in the
  similarity column: the captures cannot test every lag while keeping ten
  seconds in common. That happens when the two feeds could not be recorded at
  the same time, usually because their provider allows one connection, or when
  a capture was cut short. Podium does not score the pair and does not count
  either feed as an outlier for it.

An audio outlier carries audio that differs from the matching feeds. It can
indicate the wrong broadcast. Review the feed before acting.

When one matching feed is ahead of every other matching feed by more than half
a second, the panel names it **most live** and marks its row. The lag is
relative to the other feeds on the channel, not to the broadcast, so it cannot
say how far behind the true broadcast a feed is. A feed that is less live is
not a worse feed: a shorter buffer can mean less stable playback. The lag does
not affect ranking. Feeds within half a second of each other are in step, and
no feed is named.

An inconclusive result does not prove that a feed carries the wrong content.
Podium needs enough readable audio, recorded at the same time, to compare
feeds. The check shows the proposed order without writing it. Apply the order
separately.

### Soaking a stream

The ledger can only learn about streams somebody has watched, which on a
six-stream channel is usually the one already in slot 0 — exactly the stream
whose replacement you want to know about. **Soak**, on each row of the check
panel, is the way out: it holds that stream open for three minutes and records
how long it lasts.

It works by making one connection at a time and letting it end. A connection
that comes back before its deadline dropped, and the time it lasted is the
measurement — the same thing the passive ledger records from the other side, so
the two produce the same rows and feed the same score. A soak that holds for the
full three minutes is written too: clean time is half of what a rate is made of,
and it is how a stream with an old bad record is shown to have recovered.

Four places ask for one:

- **Soak** on a stream's row in the check panel — that stream alone.
- **Soak every stream** — in the channel check panel.
- **Soak every stream here** — on a group, which is every stream on every
  channel in it.
- **Soak everything** — on the Progress tab, which is every stream on the
  channels Podium manages.

The channel, group and whole-catalogue buttons leave out streams that were dead
at their last check; soaking one would only re-learn what the check already
said. A single stream asked for by name is soaked regardless.

The first three run whenever a pass has spare capacity and nobody is watching,
whatever the hour: somebody is waiting for the answer, and it is a handful of
streams. **Soak everything** offers two:

- **Queue for the soak window** — the safe default. It waits for the hours you
  set below, because a whole catalogue is many hours of provider connection
  time and draining that through a weekday afternoon is the one way this could
  run away with an account.
- **Start now** — a baseline run, for a night you know the house is empty. It
  ignores the window and begins on the next pass. It ignores nothing else: it
  still runs at the provider limits, still yields whichever providers your
  probe-while-watching settings say to, and still stops the moment anyone starts
  watching.

**How long it takes is set by your narrowest provider, not by the total.**
Providers soak in parallel, so the wall clock is the slowest one on its own.
Measured on a 3,192-stream catalogue with 13 connections across five accounts,
the binding constraint was an account with a single connection and 283 soakable
streams:

| Seconds each | Wall clock |
|---|---|
| 60 | ~5 hours |
| 90 | ~7 hours |
| 180 | ~14 hours |

which is why the baseline run lets you choose. Sixty seconds still catches a
feed that dies at forty, which is the failure the whole thing was built for;
three minutes is the thorough answer and is more than one night. Re-soak
whatever it finds wanting at the longer length afterwards.

### Checking live events

Automatic video checks normally wait for the soak window. To allow them at
other times, enable **Check live events outside soak hours** in Settings.
Podium can spend one four-minute check per pass on a live primary or first
backup in the first 30 minutes after the event grace period.

Podium gives a reported or suspected loop priority for the video sampler.
It still respects connection limits and viewer activity. The Progress view
shows when a check has to wait. A short sample covers fewer possible loop
lengths than a long one. These video checks do not change stream order.

### Watching one happen

While a pass is soaking, the Progress tab says **Soaking** and shows its own bar
— `12 / 47 soaked · 26% · 3 drops found` — with the lane bars underneath naming
the stream each provider is holding open right now. Those bars are the useful
part: a soak's wall clock is set by your narrowest provider rather than by the
total, because accounts soak in parallel, and the bars are where that shows.

It gets its own bar rather than sharing the check one because the two measure
different work at different scales: a pass checks hundreds of streams at seconds
each and soaks tens of them at minutes each, so a single bar would sit still for
half an hour and then jump.

The block above it shows what is still waiting, split by which drain will take
it, with a **Clear the queue** button. Nothing queued has been checked yet, so
clearing it loses nothing.

On a channel, each stream's row in the check panel says where it is: **queued**
while it waits, then **soaked — re-check the channel to see what it found**. The
row reads the real queue rather than only remembering your own clicks, so it
survives a refresh and picks up streams queued by the channel or group buttons
too.

None of them checks anything on the spot. They queue, exactly as
[re-checking a group](#re-checking-on-demand) does, and for the same reason: a
soak holds a provider connection for minutes, so doing it inside the request
would be a second scheduler that knows nothing about provider limits or who is
watching — and a multi-minute HTTP request that most ingresses cut off anyway.
The worker drains the queue at the end of a pass, oldest request first, at the
provider limits, and stops the moment somebody starts watching. Asking twice is
harmless: the queue is keyed on the stream, so a group and one of its channels
leave one request each.

### The nightly sweep

**Settings → App settings → Checking streams → Stability and long checks → Soak during these hours** turns on the automatic version.
Give it a range like `03:00-06:00` (ranges that cross midnight are fine) and
Podium uses spare capacity for recently promoted primaries, primaries with
reliability problems or no backup, upcoming live events, and first backups.
It reserves every fourth place for routine coverage when both groups have work.

Primaries use the configured soak length. The sweep checks backups for up to
45 seconds and records any drops in the stability ledger. A clean screening
still appears in the soak results. It does not earn stability credit for ranking.

It cannot cover everything, and the arithmetic is worth seeing before you widen
it. On a 449-channel install with 3,318 matched streams and 13 provider
connections across five accounts, every stream at three minutes is about 166
hours of connection time — roughly 21 hours of wall clock once the lanes are
full, or a week of three-hour windows for one sweep. So **Soak the top N
streams per channel** bounds it to the only part that matters: a stream ranked
fifth of six will never be served to anybody, so whether it holds changes
nothing. At the default of three that is ~1,350 streams, about three nights.

The window governs the sweep only. A soak you asked for with a button runs
whenever there is spare capacity, whatever the hour — it already waits for
nobody to be watching, which is the protection the window exists to give.

A pass spends at most half an hour soaking, or whatever is left of the window if
that is less, so the sweep walks across as many passes as the window holds
rather than starving the ordinary probing for a whole night.

### Drops and refused reconnects

When a connection ends early the soak waits before dialling again — 2
seconds, then 5, then 15 — so a provider that refuses a reconnect that comes
too soon is not charged a failure per attempt. A reconnect that comes straight
back without playing anything (under two seconds) is counted as a **refused
reconnect**, not a drop: it says the provider would not let the stream back for
a while, which is worth knowing, but it is not the stream failing to hold.
Three refusals in a row and the soak gives up on that stream for this run.

Only drops go into the stability record. The progress line names both:

> HBO Comedy: 1 drop in 101s, 3 reconnects refused, gave up

The first real run showed why this matters: that stream played for 100
seconds, was closed, and had three immediate reconnects refused. Counted the
old way it read as four drops — a rate four times the truth.

### Being gentle with an account

A soak holds an account's connections for minutes, which is exactly where a
provider's own bookkeeping gets in the way. Many providers keep a closed
connection counted for a few seconds, so opening the next one straight away
looks like one connection too many — and the provider closes another soak to
make room. That soak reconnects, the next one is closed, and the account
churns. On the install this was found on, a five-connection account soaked five
at a time recorded 1,106 drops at a median of 6.5 seconds, none of them the
streams' fault.

Three things prevent that now:

- **A spare connection.** Soaks leave one connection free per account (**Settings
  → App settings → Checking streams → Stability and long checks → Connections a soak leaves free**), so a five-connection account
  soaks four at a time. A single-connection account still soaks one.
- **A rest between connections.** Every soak slot waits after a connection
  closes before opening another — a reconnect or the next stream alike — and
  that includes the first soak of a pass, whose slot a check was using a moment
  earlier. Ten seconds by default (**Rest between soak connections**).
- **A safety stop.** A drop that lands within three seconds of another soak on
  the same account connecting is treated as the account making room, not the
  stream failing. That soak's results are not recorded and it stays queued. If
  an account does it three times in a pass, soaking on it stops for the rest of
  the pass, and the log says so — its connection limit may be lower than
  Dispatcharr has it, or it holds closed connections longer than the rest.

### How a soak run is spread

Each pass gives every account its own share of the work — free connections
times the soak rounds that fit — and walks the queue in order within that
share. Without this, the queue's own order decided where the work went: it is
in stream-id order, one account's streams often come first, and every batch
landed on that account's few connections while the rest sat idle. Providers
now soak in parallel, which is what the timing table above assumes.

Each soak is saved the moment it finishes, so restarting Podium in the middle
of a run loses only the soaks that were in flight. A queued stream that can
never run — gone from Dispatcharr, or on an account that has been deactivated —
is dropped from the queue rather than holding it open forever.

### Audio channels

Soaking a radio or music channel is as valid as soaking video: a feed that
dies every forty seconds is unlistenable too, and the soak only cares whether
the connection stays open. The stability weight applies to audio-only channels
the same way it applies to video. The one thing to weigh is cost — music
channels tend to sit on a single account, so a few hundred of them is many
hours on that account's connections.

### When every stream on a channel is bad

Everything else here assumes a channel has a better stream in it somewhere and
the job is to find it. Sometimes it does not. When every stream on a channel has
been measured and every one of them drops, the check panel says so outright:

> Every stream on this channel has been measured and every one of them drops
> (6 of 6). Reordering cannot fix this — the channel needs another source.

That is a different instruction from anything else Podium reports, which is why
it gets its own line rather than showing up as yet another reshuffle. It
requires **full** coverage deliberately: three of six measured and all three bad
is a strong hint, but the three nobody has watched might be fine, and telling
somebody their channel is unfixable on half the evidence is how they go and
cancel a provider they did not need to. The partial case is reported as what it
is — "2 of the 3 streams measured here drop often (6 on the channel)" — with a
nudge to soak the rest.

`podium_stability_dead_channels` counts them for alerting.

### Bitrate is not comparable across codecs

HEVC delivers the same picture at a fraction of the bitrate, so comparing the
two numbers directly under-ranks it. The **Prefer H.265** checkbox cannot fix
that on its own: it adds a flat bonus, while the advantage it is paying for
scales with the bitrate itself. At the default weights the bonus is worth 0.05,
where being encoded at half the rate costs 0.15 — so the better-encoded stream
loses by 0.10 and stays there.

Two fields under **Optimization → Ranking → Advanced** handle this.

| Field | New installs | Upgrades | What it does |
| --- | --- | --- | --- |
| **HEVC bitrate factor** | `1.6` | `1` | what one kbps of HEVC is worth in H.264 kbps when the bitrate is scored |
| **UHD full-marks bitrate** | `24000` | `12000` | the bitrate that scores full marks above 1080p |

At `1.6` a 5600kbps HEVC feed is scored as the equal of a 9000kbps H.264 one,
which is the comparison the bitrate term was always meant to be making. The
figure is deliberately below the 2× the codec's headline efficiency claim would
suggest: what providers ship is a transcode rather than a tuned encode, and
overstating it promotes thin HEVC feeds over healthy H.264 ones. Across the 85
channels on one install that carry both codecs, HEVC takes the top slot on 24 of
them at `1`, 32 at `1.6`, and 47 at `2` — and by `2` feeds are winning at half
the effective bitrate of what they displace.

Setting the factor above 1 also stops **Prefer H.265** adding a bonus of its
own, because the efficiency is then already priced into the bitrate and paying
for it twice overturns real bitrate deficits. The codec weight still does its
other job: sinking mpeg2video and anything else that is neither codec.

The second field exists because the ceiling that suits 1080p starves four times
the pixels. On one live install 18 of 25 4K streams sat at or above 12000kbps,
so every one scored a flat 1.0 and the bitrate term could no longer tell a
13Mbps UHD feed from a 20Mbps one — six channels had two or more streams tied
that way. Raising it only above 1080p leaves the 1080p population, which is most
of every catalogue, exactly where it was.

Both default to inert values on an existing install, for the same reason the
audio weight does: upgrading must not reshuffle a lineup nobody asked to change.
Turning them on will move channels — on the install they were measured against,
the top slot changed on 10 of 413 channels, every one of them a channel carrying
both codecs.

**Extra logins on one provider add capacity.** A Dispatcharr M3U account can
carry several profiles — separate logins to the same upstream, each with its own
connection cap. Podium treats them as a pool. Each login gets its own lane at
its own cap, and every stream is drawn by *one* of them (rewriting the URL with
that profile's pattern, exactly as Dispatcharr does at playback), so a login
capped at 3 beside one capped at 2 gets through the catalogue five streams at a
time without either exceeding its limit. The split follows the free slots each
login has left, so a login busy with people watching TV draws proportionally
fewer. Nothing to configure; it turns itself on when a second profile appears
on the account.

The verdict is cached against the stream, not against the login that fetched
it, because the logins reach the same upstream and a probe through any of them
measures the same stream. Probing every stream through every login instead —
which is what Podium did when profile support first landed — was measured on a
live install at 2134 probes for 1067 streams, with 98 streams checked on both
logins returning 98 identical verdicts: it made the provider's sweep *slower*
than it had been on one login, because capacity rose 1.67× while the work
doubled.

A few details are worth knowing. The default profile's own search and replace
are applied as well, not assumed to be the identity pair Dispatcharr creates it
with — so a default profile edited to swap a LAN address for a WAN one is
probed at the address it actually plays. Patterns may be written in either the
JavaScript style (`$1`, `$<name>`) or the Python one (`\1`, `\g<name>`,
`(?P<name>...)`), since Dispatcharr accepts both.

Xtream Codes accounts work differently under the hood, and Podium follows them
there. Dispatcharr never rewrites the stored URL on an XC account: it applies
the profile's pattern to a canonical `server/live/user/pass/…` address, reads
the username and password back out *by position*, and rebuilds the URL around
them. Two consequences follow. A pattern that renames the `live` segment is
undone, because the rebuild writes that segment back. And a pattern that leaves
the address no longer parsable as `…/user/pass/file` — or that fills in only
one half of the search/replace pair — is abandoned altogether, with the
account's own credentials played instead. Podium reproduces both, so it never
spends a connection probing an address Dispatcharr would not play. The one gap
left is credential rotation: Podium transforms the stored URL, so if an
account's credentials change without an M3U refresh it probes the old ones
until the next sync.

A login whose pattern does not compile, or that rewrites onto a URL another
login already covers, contributes no lane and is skipped with a line in the
worker log naming it — check there first if a second login does not seem to be
adding any capacity. Skipping it is the safe reading: a login that reaches the
same URL as another is the same credentials twice, not a second line, and
drawing on it would put more connections against that line than it allows.

During a soak, Podium can sample a known video track for suspected loops and
freezes. These findings do not affect ranking. The soak details show the number
of usable frames, the time covered in the video itself, and the longest
continuous sample. This time can differ from the time the connection was open.
Gaps and reconnects break the sample. Loop checks compare two cycles, so a
45-second sample of video cannot test a 60-second loop.

“No repeat observed” applies only to the periods tested. An incomplete check
shows why it could not finish. Older results without coverage show “Video
coverage unknown.” If a new soak skips video, the details can still show the
earlier sample with its own timestamp.

![Stream ordering settings: mode, preferred providers, and quality weights](images/stream-ordering.png)

Mode and weights live in **Optimization → Ranking**. Preferred providers
only apply in `provider` mode; in `quality` mode the best measured source wins
outright, whoever carries it.

## Reading every verdict

    GET /api/verdicts

Returns what Podium knows about every stream on every channel it manages, in
one call: each channel's streams in slot order, and each stream's cached
verdict and latest soak. It is what the channel editor shows for one channel at
a time, for the whole catalogue, and it describes a stream with the same fields,
read by the same code. The one that can differ is `lastLowBitrate` for a stream
on several channels, below.

It reads only what is already held: the catalogue the worker records each
pass, the probe cache and the soak results. It probes nothing, and it asks
Dispatcharr nothing beyond the snapshot every other page already reads.

```jsonc
{
  "fetchedAt": 1793900000000,          // when the snapshot was taken
  "catalogueWrittenAt": 1793899000000, // when the worker last recorded the catalogue, or null
  "cacheUnavailable": false,           // true when the cache could not be read
  "groups": [{ "id": 643, "name": "Sports" }],
  "channels": [
    { "id": 462, "name": "Sports One", "groupId": 643, "streams": [7653, 8135] } // slot order
  ],
  "streams": [
    {
      "id": 7653,
      "name": "UK: Sports One FHD",
      "provider": "Provider A",
      "providerGroup": "UK | Sport",
      "lastProbedAt": 1793890000000,
      "lastAlive": true,
      "lastBlack": false,
      "lastLowBitrate": false,
      "lastHeight": 1080,
      "lastWidth": 1920,
      "lastFps": 50,
      "lastVideoCodec": "h264",
      "lastHdrFormat": null,
      "lastBitrateKbps": 6400,
      "lastAudioCodec": "aac",
      "lastAudioChannels": 2,
      "lastChannelLayout": "stereo",
      "lastAudioBitrateKbps": 128,
      "lastAudioSampleRate": 48000,
      "deadStreak": 0,
      "lastSoak": {
        "streamId": 7653,
        "completedAt": 1793860000000,
        "heldMs": 180000,
        "drops": 0,
        "failedDials": 0,
        "unreachable": false
      }
    }
  ]
}
```

A few things worth knowing when reading it:

- **Each stream appears once** in `streams`, however many channels carry it;
  `channels[].streams` refer to it by id. Only streams on managed channels are
  listed, not the provider's whole catalogue.
- **`null` means unknown.** A stream nothing has probed has every `last*` field
  and `deadStreak` `null`; `lastSoak` is `null` until a soak has finished. A
  stream that has left the provider since the catalogue was recorded keeps its
  verdict, but its `name` and `providerGroup` are `null`.
- **`lastLowBitrate` is judged per channel.** A video floor does not apply on an
  audio-only channel, so a stream carried by several channels reads as low when
  any channel carrying it would call it low.
- **`deadStreak`** is the number of consecutive dead verdicts, the count
  [`PODIUM_REMOVE_DEAD_AFTER_CHECKS`](configuration.md#removing-dead-streams)
  is measured against; it is `0` for anything currently alive.
- **When the database cannot be opened**, the answer is still a `200`, with
  `cacheUnavailable: true` and empty `channels` and `streams` — the catalogue
  lives in the same database, so without it there is no managed set to list.
  If the catalogue was read but the verdicts could not be, the channels come
  back with every verdict unknown and the same flag set. An empty list with the
  flag clear really does mean nothing is managed yet.

### Fetching only what changed

    GET /api/verdicts?since=1793890000000

Keeps only the streams whose verdict or soak landed after that moment (epoch
milliseconds): `lastProbedAt` or `lastSoak.completedAt` later than `since`.
Channels always come back whole, so a poller can pass the previous response's
`fetchedAt` and merge the few streams that moved into what it already holds.
Anything other than a whole, non-negative number is refused with a `400`.

A failure to read the snapshot from Dispatcharr is a `500` with `error` and
`detail`, as on the other read endpoints.

## Reading probe history

    GET /api/probe-history?stream=7653&stream=8135

Returns each stream's recent verdicts, newest first. The probe cache keeps only
the latest, so `/api/verdicts` can say what a stream is now but not when it went
dead or how long its bitrate has been sagging; Podium also keeps every verdict it
records for a while, and this reads them back. Each entry describes its probe
with the same fields `/api/verdicts` gives the latest one, read by the same code
and without the `last` prefix, plus the probe's `error`.

It reads only what is already held. It probes nothing, and it asks Dispatcharr
nothing beyond the snapshot every other page already reads.

```jsonc
{
  "fetchedAt": 1793900000000,         // when the history was read
  "cacheUnavailable": false,          // true when the database could not be read
  "retention": { "maxAgeMs": 2592000000, "perStream": 100 },
  "streams": [                        // by id
    {
      "id": 7653,
      "probes": [                     // newest first
        {
          "probedAt": 1793890000000,
          "alive": true,
          "black": false,
          "lowBitrate": false,
          "width": 1920,
          "height": 1080,
          "fps": 50,
          "videoCodec": "h264",
          "hdrFormat": null,
          "bitrateKbps": 6400,
          "audioCodec": "aac",
          "audioChannels": 2,
          "channelLayout": "stereo",
          "audioBitrateKbps": 128,
          "audioSampleRate": 48000,
          "error": null              // why a dead probe failed, e.g. "timeout"; null when alive.
                                     // Stream URLs and credentials are stripped, as in quality_reason.
        }
      ]
    }
  ]
}
```

A few things worth knowing when reading it:

- **`stream` picks the streams**, repeated for several, up to 500. Without it,
  every stream with history in range comes back. A stream with none in range is
  left out rather than listed with an empty `probes`, whether you asked for it
  by id or not.
- **`limit` is probes per stream**, newest first: `20` unless you say, from `1`
  up to `100`.
- **How much is kept.** Every verdict, dead ones included, whether a pass or an
  on-demand check recorded it: up to 100 per stream, for up to 30 days, whichever
  runs out first. `retention` gives the numbers in force. History starts with
  the upgrade that added it; earlier verdicts are not backfilled. It goes with
  the stream, too: when a stream stops being managed its history is dropped
  along with its cached verdict, and **Reset data** clears it.
- **The newest entry is the latest probe, which is usually the latest verdict.**
  Both are written in one transaction with the same `probedAt`. The exception is
  a stream whose hash has changed: `/api/verdicts` folds every row the cache
  holds for it, and an older hash's alive verdict can win there while the
  newest probe here is dead.
- **`lowBitrate` reflects the floor in force now**, not the one when the probe
  ran, judged per channel the way [`lastLowBitrate`](#reading-every-verdict) is.
  Change the floor and the whole history is re-read against it, so the same
  probe reads the same here and on `/api/verdicts`. A probed stream on no managed
  channel is judged against the floor as it stands.
- **When the database cannot be opened**, the answer is still a `200`, with
  `cacheUnavailable: true` and empty `streams`. An empty list with the flag
  clear really does mean nothing in range has been recorded.

### Fetching only new probes

    GET /api/probe-history?since=1793890000000&limit=100

Keeps only the probes recorded strictly after that moment (epoch milliseconds),
so a poller can leave out `stream` and fetch roughly what is new since its last
call. Two things keep it from being exact:

- A verdict is stamped just before it is committed, so one stamped in the same
  millisecond as a read, or committed a moment late, can land after that read
  with a `probedAt` no later than its `fetchedAt`. Pass back a `since` a few
  seconds before the previous `fetchedAt` and drop entries you already hold by
  stream `id` and `probedAt`.
- `limit` still applies: a stream probed more often than that since `since`
  comes back with only its newest. Ask for `limit=100` and poll often enough
  that no stream is probed more than that in between.

Anything other than a whole number in `stream`, `since` or `limit`, or a `limit`
outside 1 to 100, or more than 500 streams, is refused with a `400`.

A failure to read the snapshot from Dispatcharr, which supplies the channel
groups behind `lowBitrate`, is a `500` with `error` and `detail`, as on the
other read endpoints.

## Exporting what Podium learned

Podium ranks a stream by measuring it. Some streams cannot be measured in time
to be useful: an event channel's streams are created for one fixture and gone
by morning, so by the time a probe would tell you anything the game has
started, and the verdict is swept with the stream the next time the catalogue
is fetched. Probing harder does not help. There is no *before* to probe in.

What outlives the fixture is where the stream came from. Podium keeps a running
record of every verdict against the provider account the stream arrived on and
the quality token in its name — `FHD`, `1080p`, `HD`, `4K` — and after a few
weeks of ordinary passes that record says something useful about a stream
nobody has ever probed: *streams like this one, from this account, measure
about 6800kbps and are dead one time in twenty.*

Nothing about this changes how Podium probes. The record is a byproduct of
verdicts already being produced, so it costs no extra provider connections, and
it accumulates in dry-run exactly as it does live.

### What it learns from

A rule exported from this is evaluated behind a fixture channel, at kickoff. A
catalogue is mostly not that — VOD dumps, 24/7 filler, entertainment packages —
so learning from all of it measures the wrong population twice over: the
baseline every exported number is quoted against becomes a film library's
bitrate, and an account's effect becomes a claim about its movie encoder.

**Settings → App settings → Learn & export → Which results to learn from** decides which probes count. Two signals, and an
`exclude` that vetoes both:

| Setting | What it does |
| --- | --- |
| **Learn only from event channels** | Counts a probe only when the channel it was run for sits in a group set to `after_epg_start` or `assigned` — the groups you already declared are events under [Channel groups](#channel-groups). On by default. |
| **Always learn from groups matching** | Globs — `* SPORT*, *PPV*` — matched against the provider group *and* the channel group. Admits a group whatever its policy says. |
| **Never learn from groups matching** | Globs — `*VOD*, *MOVIE*, *24/7*` — that drop a sample however it was admitted. |

Every sample is still recorded, whatever the scope says. The gate applies when
the profile is *built*, so narrowing it costs nothing permanent and widening it
takes effect immediately rather than after another month of probing. The
Quality tab reports what the scope dropped and why, and **Ignore the scope**
shows the ungated profile for comparison without saving anything.

One transitional case worth knowing about: samples recorded before this
existed carry no channel and no policy, so under **Learn only from event
channels** they cannot be judged and are reported as *probed before the scope
was recorded* rather than silently dropped. Naming their groups under **Always
learn from groups matching** puts them back in scope today; otherwise new
passes replace them over the following weeks.

### The profile

    GET /api/quality-profile

Returns every bucket Podium has samples for — how many, how often they were
alive, how often black, the median and p90 of the bitrates it actually
measured — along with the per-account and per-tier effects derived from them.
`?minSamples=` sets how many samples a bucket needs before it is allowed to
contribute an effect; the default is 20, because a reading off four streams is
noise with a number attached.

The response describes the scoped population: `totalSamples` is what the fit
read, `recordedSamples` is everything held, `namedSamples` is how many carry the
stream's name — kept for mining name patterns later, so it reads as zero on
history recorded before names were — and `scope` carries the rules in
force and a count per reason a sample was left out. `?eventOnly=0`,
`?include=` and `?exclude=` override the configured scope for one request —
`?eventOnly=0&include=&exclude=` is the ungated profile — which is how to ask
what a change would do before making it.

Bitrate percentiles use only bitrates that were *read*, on streams that were
alive and not black. A container's declared bitrate, a dead stream's zero and a
slate's 300kbps all describe something other than what a viewer receives; how
often those happen is carried separately, as the alive and black rates.

### As Teamarr rules

    GET /api/quality-profile?format=teamarr

Returns a `stream-ordering-rules.json` that [Teamarr](https://github.com/pharaoh-labs/teamarr)'s
**Channels → Stream Priority → Import** accepts as-is: one scoring rule per
provider account, one per provider group and one per quality tier, each
carrying that dimension's measured distance from your install's baseline.
Teamarr sums the rules a stream matches, so a good account, a good group and an
`FHD` token add up — no probe on Teamarr's side, and the ordering applies to a
stream the moment it appears.

Those three are **priors**: statements about where a stream came from, which is
all that can be said about one nobody has probed. They split the way Teamarr's
matcher does — `m3u` and `group` are wholesale, a stream either came from that
account or that group, while `regex` is the only one that reads the stream's
own name.

The export also writes `stats_metric` rules, and those are not priors at all.
They read the `stream_stats` Podium publishes to Dispatcharr, so they score a
measurement of *the stream in front of you*:

```
alive|=|0                                      -100
blank_detected|=|1                             -100
unstable|=|1                                   -100
ffmpeg_output_bitrate|<|<PODIUM_MIN_BITRATE_KBPS>  -100
quality_score|<|0.35                            -15
quality_score|<|0.5                             -15
quality_score|>=|0.55                           +10
quality_score|>=|0.65                           +10
quality_score|>=|0.75                           +10
quality_score|>=|0.85                           +10
quality_score|>=|0.92                           +10
```

The health rules (`alive`, `blank_detected`, `unstable`, and the sub-floor
bitrate penalty) are the ones that matter most, because no prior can express
them. Provenance does not predict whether a stream is up right now, so without
them a rule set ranks a dead stream from a good account above a working one from
a mediocre account — measured on a live install, that was 27 of 61 disagreements,
and 20 channels leading with a dead or black stream while a working one sat below
it.

They demote only. Nothing rewards a stream for being alive: a stream Podium has
never probed carries no `alive` key at all, so neither rule fires and it scores
its priors and nothing else — the right answer when nobody has looked at it. A
positive rule would instead push every unprobed stream below every probed one,
and at kickoff the unprobed streams are most of them.

The stability ledger is published as numbers a rule can read the same way:
`stability_score` (0 to 1 — the value the ordering's own stability weight
multiplies; `null` on a stream nobody has watched, unmeasured rather than
perfect), `drops_per_hour` (`null` likewise, so a rule can tell unmeasured from
measured-zero) and `unstable` (the `max_drops_per_hour` health check's verdict).
A demotion like `drops_per_hour|>=|5  -20` is therefore expressible, and a
`null` key never fires a numeric rule at all — a measured absence is no match,
the same as an absent stat, never a zero. `quality_score` includes the
stability term when there is one; on a never-observed stream the term is
excluded rather than counted as full marks, and at a non-zero stability weight
the ordering also sinks such a stream below every measured one, the same
"unmeasured is not better" rule it already applied to unmeasured bitrates. At
the default weight of 0 none of this moves anything.

The **`quality_score` ladder** replaces fixed bitrate rungs with Podium's
composite 0–1 score across resolution, bitrate, HEVC efficiency, fps, codec,
audio, HDR, and stability. Its rungs span `-30` (below `0.35`) to `+50` (from
`0.92` up), leaving **`0.50`–`0.55` as the zero band**:

- a stream measured below `0.50` is demoted (`-15` below `0.5`, `-30` below
  `0.35`);
- a stream measured from `0.55` up is promoted (`+10` per rung up to `+50`);
- a stream with no `stream_stats` scores `0` and sits **level with a median
  one** — absent stats are not a low reading, because Teamarr's `stats_metric`
  matcher skips absent keys rather than treating them as zero.

On event inventory, streams Podium has measured skew hard toward long-lived
linear feeds that sit still long enough to probe, away from per-event streams
that appear an hour before kickoff. Keeping unprobed streams in the zero band
rather than below the field stops `stats_metric` from turning into an
`epg_match` bonus.

**Points per Mbps** in Settings slopes the account, group and name priors only;
set it to `0` to drop the priors and leave the measured `quality_score` ladder on
its own. Liveness and `quality_score` rules remain constant.

### Pushing straight to Teamarr

Set **Teamarr URL** in Settings — `http://teamarr:9195` on the same cluster —
and the four-step file shuffle collapses into one button on the Quality page.
Podium reads the rules Teamarr is running, merges its own in exactly as the file
route does, and writes the result back.

The reason that is safe to do unattended is not the HTTP call. It is that Podium
can already answer the question an automatic write has to answer first: *would
this make the ordering worse?* Every push scores both rule sets — the one
Teamarr is running and the one about to replace it — against the measurements,
over the same channels in the same pass, and **refuses on a regression**:

- any rise in channels led by a dead or black stream, or
- fewer channels agreeing with the measurements **and** more measured bitrate
  given up.

The first can veto on its own, even where agreement improves. A channel led by
a dead stream is not a rounding error in a percentage.

The second is a conjunction on purpose. Agreement counts channels, and channels
are not equally wrong: a disagreement is recorded whenever the rules' first pick
is not the measurements' first pick, *including* where the two streams are
indistinguishable — which on a real catalogue is the common case, because the
near-duplicates a channel carries are usually the same broadcast from two
providers. On a live install, six channels flipped to disagreeing and three of
them had the rules picking a stream of equal or **higher** bitrate, with two
more differing by about 10 kbps out of seven megabits. Counting those as a
regression refuses a push that is, by the only measure a viewer notices,
slightly better. The bitrate given up supplies the magnitude the count throws
away, so both have to move the wrong way.

Bitrate alone still gates nothing. A set that gives up more while agreeing at
least as often has moved streams the measurements do not rank — the operator's
call, not a refusal.

Ties pass, because a set that changes nothing measurable still carries fresher
numbers and an install with a stable catalogue would otherwise never update.

**Preview a push** runs every one of those checks and reports what would happen
without writing — the only honest way to ask what tonight's scheduled push would
do. The panel also carries a **Last sync … · next …** line, so a schedule that
has quietly stopped running is visible without reading a log.

**Test connection**, in Settings beside the Teamarr URL, answers the question a
push can only answer by attempting one. It reports the rule count and the type
breakdown rather than a bare "connected", because anything can answer 200 and
what matters is whether *Teamarr's* rules API did — and where Podium has pushed
before, it compares what is live against what it last sent:

- *Exactly what Podium pushed on …* — the write landed and is still there.
- *Podium has not pushed here yet* — the normal state before the first push.
- *2 rule(s) Podium did not push, 1 rule(s) Podium pushed are gone* — somebody
  has edited the rules in Teamarr since. Not an error, but worth knowing before
  pushing again, since the merge will fold those edits in.

A rule's points are part of its identity for that comparison, so a rule retuned
by hand reads as one rule gone and one added rather than as no change. A set
containing the same rules in a different order is reported as exactly that: for
scoring rules order is cosmetic, but the first *priority* rule a stream matches
sets its band, so a reordered set is not provably the same ordering.

Two more guards sit in front of the comparison. Nothing is pushed until the
profile is fitted on at least **Fewest samples to push from** in-scope samples
(200 by default): a few hours of samples still fit confident-looking rules, and
this is what stops a database cleared overnight becoming a whole catalogue's
ordering by morning. And the merged set is validated against the shape Teamarr's
own importer enforces before it is sent, because a `PUT` Teamarr rejects halfway
is not a no-op.

**Push on a schedule** runs the same thing on an interval, daily by default. It
is off until you turn it on, and the button is unaffected either way. Due-ness is
measured from the last *attempt*, not the last successful push — a refusal is a
completed decision, and retrying it every 30 seconds would fetch a catalogue each
time to reach the same conclusion.

What the last push did, refusals included, is on the Quality page. That matters
more than it sounds: a declined push leaves Teamarr byte-identical, so without
the record there is no way to tell a scheduled sync that ran and chose not to act
from one that never ran at all.

### Temporary Teamarr penalties

The content preview does not install penalties. Automatic penalties are off by
default. Keep them off until production validation is approved. To configure
them, use Apply temporary content penalties under Settings → Teamarr. The
defaults are −9999 points for a loop or freeze and a 30-minute lifetime.
Podium queues a new check after five minutes. Two adequate clean observations
remove the penalty. Only fresh confirmation extends the lifetime.

Podium requires one confirmed stream identity in one verified Teamarr channel.
The stream must be first, with no viewers reported. The proposed scores must
favor one recently measured, playable replacement. Podium skips event-scoped faults, shared streams,
ambiguous names, and lineups it cannot verify. A live pin, a stream cap, scoped
rules, or priority bands can also block automatic penalties. Podium does not
change those settings or force Teamarr to reorder.

Open Temporary Teamarr penalties in Quality to see the rule, evidence, expiry,
and affected channel. Podium reports rule installation, Teamarr rescoring, and
the observed first stream in Dispatcharr separately. Recheck queues a paced
sample. Remove and Clear all Podium penalties prevent the same observation from
recreating a rule. Exempt keeps that stream identity out of automation until you
remove the exemption.

Podium records a unique marker for each rule it owns. The worker retries cleanup
after restarts and outages, even when the quality sync schedule is off. Teamarr
does not expire these rules on its own. An outage can leave a rule in place past
its expiry.

If Quality shows an overdue removal or an ownership conflict, find the marker
under Temporary Teamarr penalties. On the original Teamarr instance, open the
global stream-ordering rules. If exactly one rule matches the marker, regex,
and score shown in Quality, remove that rule and save. Leave user rules
and the live pin and stream limit as they are. If the marker is missing,
duplicated, or the rule was edited, review the rules before removing anything.

Podium reads the current rules again before it writes. Teamarr does not support
conditional writes, so an edit made during the write can still race with it.
Avoid editing Teamarr rules while a Podium sync is in progress.

### Which dimension gets the credit

The three factors are estimated broadest first — account, then group, then
tier — and that order is a decision, not an accident of declaration.

Backfitting cannot split factors that move together, and on a real install they
move together almost completely: of 121 provider groups measured on one,
**exactly 2 appeared under more than one account**. A group is a provider's own
way of organising what it sells, so it is nested inside the account by
construction, and a tier token turns out to be nested too when only one account
writes them. With collinear factors every split that sums to the same total
predicts identically, so the fit cannot choose between them — whichever is
estimated first absorbs the shared signal and the rest re-centre to zero.

That made the order decisive, and the original order put the tier first. An
account whose streams answered 54% of the time against 85% had its −2937kbps
land on `fhd`; its four accounts all read exactly `0`; and the export withheld
the tier rule as confounded. The signal was real and in the wrong column — and
`m3u` rules, which Teamarr supports and most hand-written rule sets use, could
never be generated at all.

Broad to narrow fixes it for two reasons. It **generalises**: a group that has
not been measured yet still inherits its account's average, where the reverse
order gives it nothing. And it **exports correctly** — a `regex` on `1080p` is
run against every provider's streams, so charging one account's deficit to a
token other accounts also use is wrong in a way charging it to the account
never is. Teamarr sums the three either way, so no arrangement double-counts;
only one of them attributes.

On the install above the same data went from four accounts at `0` and a
withheld tier rule to:

```
Provider A  +1163   Provider D  +1039   Provider C  +321   Provider B  -2937
fhd  0      unknown  0
```

Both tiers now read zero, which is the honest answer there: once you know the
account, the resolution token adds nothing. A tier effect only survives where
the token varies *within* an account and *within* a group — which is exactly
when it is telling you something the wholesale rules cannot.

The effects are fitted against each other rather than averaged separately, so
an account is credited for the streams it runs *better than other accounts in
the same group at the same tier* — not for happening to sell more 1080p, which
the tier rule already pays for, or for carrying a better class of package.
Averaging the dimensions independently looks equivalent and is not. On the
install this was developed against it collapsed four provider accounts into a
366kbps spread while their 1080p streams alone spanned 3193kbps, and it flipped
the sign of one account's effect — from promote to demote — purely because that
account also carried a radio package.

The **provider group** is the strongest single predictor here — a group's
effect routinely spans thousands of kbps where an account's spans tens, which
stands to reason: a group is how a provider organises what it sells, and a
sports package and a VOD dump are not the same product. It is also the effect
that most needs fitting jointly rather than alone, because an account's number
otherwise absorbs the quality of whichever groups it happens to carry.

Audio-only streams — radio, SiriusXM, anything on a group marked **Audio only**
— are recorded but held out of the video model entirely. Their bitrate is an
audio bitrate, so a few hundred kbps means a healthy stream rather than a
throttled one, and pooling them in reads as a catastrophic provider. On the
install above they were 18% of all probes and 30% of the untagged tier.

`?pointsPerMbps=` scales the result; the default of 5 puts a provider running
3Mbps above average at +8 (capped), which reads alongside a hand-written "+20
for the home feed" as an opinion of comparable strength rather than one that
drowns it. Raise it if your own rules use larger numbers — only the ratio
matters.

No generated **prior** exceeds **±8** whatever it fitted — an `m3u`, `group`
or `regex` rule is an inference about streams of the same provenance, and the
cap keeps stacked priors (`m3u` + `group` + `regex`, max ±24) inside the
measured `quality_score` ladder's 80-point span, so priors rank unprobed streams
and break ties without overriding a measured `quality_score`.

The `stats_metric` rules sit outside that cap, and have to. The cap exists so a
prior never outranks a measurement; these *are* the measurement. Capping the
liveness rules at 8 would leave a dead stream one account rule away from
winning its channel, which is the failure they exist to stop — so they are
worth −100 by default, comfortably beneath any plausible stack of priors.

### The unlabelled reference level

The fit re-centres each dimension so its sample-weighted mean is zero, which is
the right centre for the model and the wrong one for the export. Teamarr writes
no rule for a stream naming no tier, so an unlabelled stream scores **0** from
the tier dimension whatever the fit says — which makes the number an exported
tier rule has to carry its distance from *unlabelled*, not from the baseline.

Those are not the same, and the gap was quietly costing points. On the install
this was found on, `unknown` sat at **+988** and `fhd` at **−2937** against the
baseline, so the exported rule understated the difference between a labelled and
an unlabelled stream by very nearly a megabit.

Tiers are therefore quoted against `unknown`, on the screen and in the file.
`unknown` reads `reference` rather than a number, and every other tier reads its
distance from it. Accounts and groups keep their baseline deltas: every stream
belongs to exactly one of each and they all get rules, so there is no designated
level for them to be a distance from.

### When a tier is really an account

A tier rule is the only one of the three that has to travel. `m3u` and `group`
fire on a set Teamarr can see a stream belongs to; a `regex` is run against
every stream from every provider, so it asserts something about accounts the
number was never measured on.

That matters because resolution labels are a naming convention, not a fact
about the catalogue, and providers differ wildly in whether they use one. On
the install this was developed against, of four accounts **one labelled 100% of
its streams and the other three labelled 10–15%**. So the `fhd` effect was
fitted almost entirely from that single account — and what it measured was not
resolution at all. Its median bitrate was within 700kbps of the reference
level; what actually differed was that its streams answered **54% of the time
against 85%**. The tier axis had become a liveness measurement of one provider,
wearing a resolution's name.

The fit cannot rescue this on its own, and it fails in a way worth recognising.
Backfitting cannot split factors that move together, and fitting the tier first
each round lets it absorb the whole residual — after which the group and account
find nothing left and re-centring pins them at exactly `0`. A perfectly
confounded install therefore does not show three modest effects that might
prompt a second look. It shows **one large tier effect and two dimensions
reading zero**, which looks like "provider identity does not matter here" and is
really "provider identity is in the next column, mislabelled".

So a tier whose samples are more than **80%** from one account is withheld from
the export. The screen still shows the number, marked `one account`, because
the number is real — what it is a number *about* is not what the row says. The
file records what was withheld and why, under `podium.confoundedTiers`, rather
than quietly omitting a rule:

```json
"confoundedTiers": [
  { "tier": "fhd", "samples": 157, "accounts": 1,
    "topAccountShare": 1, "wouldHaveScored": -11 }
]
```

Accounts and groups are deliberately not guarded this way. Both are wholesale
set membership, so a group carried by a single account produces a rule that
fires only on that group's streams — redundant with the account rule rather
than wrong about anybody else.

### Do the labels mean anything?

Podium measures the picture it receives, so it can hold each account's own
resolution claim up against it. This turned out to be worth more than the tier
effect it began as a by-product of.

The quality screen reports, per account, how often it labels a stream at all
and how often that label survived being measured. On the install above:

- streams named `1080p` measured **720 in 60% of cases**
- streams naming **no** tier measured 1080 more often than the labelled ones did

A tier token there is not a weak signal, it is noise — and a Teamarr regex
written against it scores streams on a claim nobody was checking. Read this
panel before writing any rule of your own that keys on a resolution token: it
tells you which accounts you can trust to describe their own product.

Only alive samples with a readable height can testify, since a dead stream has
no picture to disagree with, and audio-only feeds are excluded outright — a
radio stream naming no resolution is not a provider being coy. An account that
never labels gets no row: no claim, no lie.

### The regex form

Tier rules are emitted as

```
(?i).*(?<![A-Za-z0-9])(?:FHD|1080P|1080I)\d*(?![A-Za-z]).*
```

which is more armour than it looks. The inline `(?i)` because the exported
pattern carries no flags of its own and every token is written uppercase —
without it a rule for `1080P` scores nothing on the `1080p` providers actually
write. The `.*` on each end because a rules file cannot say whether Teamarr
calls `search`, `match` or `fullmatch`, and under `match` an unanchored pattern
is pinned to offset 0 and fires only on names that *begin* with the token. The
left boundary stops `HD` matching inside `FHD` and `UHD`. The right boundary is
deliberately weaker — `\d*` then "no letter" — because providers number their
feeds: `EPL01`, `EPL05`, `1080p60`. A symmetric boundary rejects all three
while looking correct.

Verified against Python `re` under all three call styles.

The exported file carries the scope it was fitted under, in its `podium` block.
The points are otherwise unfalsifiable once they leave: a +40 fitted on event
channels and a +40 fitted on a film library are the same two characters.

Streams whose names advertise no quality at all are the reference level and get
no rule — they score their account's effect alone, which is the right answer
when the name was the only thing to go on.

The vocabulary these rules are drawn from is hand-picked, and on a catalogue
where nobody labels honestly it fits to nothing. [The name miner](miner.md)
replaces it with whatever the names actually say. Tokens carried by whole groups
become one regex that **replaces** those groups' rules — the groups are
re-emitted at their residual, so nothing is scored twice. Tokens that vary
*within* a group can add or subtract points without replacing group rules. They
need at least seven days of evidence and must pass the miner's checks. The
Quality screen shows which tokens passed and how many points the export assigns.

> [!IMPORTANT]
> Teamarr's import **replaces** its entire rule set rather than merging, so
> importing a bare export would delete every rule you wrote by hand. Export
> your rules from Teamarr first and POST them to the same endpoint to get a
> file carrying both:
>
> ```sh
> curl -X POST --data-binary @stream-ordering-rules.json \
>   -H 'Content-Type: application/json' \
>   http://podium:3456/api/quality-profile > merged.json
> ```
>
> Your rules come back untouched and in their original order. A rule Podium
> also generated is updated in place rather than added a second time, so
> re-importing next month refreshes the numbers instead of stacking a second
> set of points on top of the first.

### Checking the rules you are running

    POST /api/rule-check

A scoring rule cannot be checked from inside Teamarr. A `+20` that matches
nothing, a regex pinned to the wrong end of a name, and a rule that works are
the same few characters in a JSON file, and the only visible consequence of the
wrong one is which stream somebody gets three weeks later.

POST the file Teamarr exported — same shape the merge takes — and Podium scores
it against every channel **Teamarr orders** that it has measured, reporting per
channel the stream those rules put first beside the stream the measurements say
should be first. The Quality tab has it behind **Check my Teamarr rules…**.

Open **Catalogue order and content penalty preview** to compare the first stream
in the timestamped Dispatcharr snapshot with the winner among measured streams.
The section appears for differences or eligible faults on managed video channels.
An unmeasured first stream, a later reorder or a live-event pin can all explain
a difference. The snapshot does not tell you what an existing viewer is playing.

The trial subtracts 150 points once per stream with a current confirmed loop or
freeze. It shows the resulting winner and lead over second place, including ties.
It skips shared streams, intentional loops, held findings and event-gated groups.
An artwork match alone has no penalty. If the file already references `content_fault`
in a Stream Stats rule, the trial is omitted. The check does not publish a fault,
change the saved rule scores or release a live pin.

Channels Teamarr does not order are left out entirely. Its stream-priority rules
are only ever evaluated on the channels it manages, so a disagreement anywhere
else is a verdict on a population the rules will never see. It is not a small
contamination: on a live install 522 channels carried enough verdicts to check,
**110 were managed**, and two thirds of the reported disagreements were channels
Teamarr never touches. A headline computed over the other 412 is not a cautious
headline, it is a wrong one.

Nothing is written and nothing is probed: it reads cached verdicts only, so it
costs one Dispatcharr snapshot and can be re-run after every edit. That is how
it is meant to be used — change a rule, run it again, watch the disagreements
go down.

What it reports:

| number | meaning |
| --- | --- |
| **agreed** | the rules and the measurements put the same stream first |
| **disagreed** | they do not, with the measured bitrate given up |
| **dead over live** | the rules put a stream first that does not play while a working one was available |
| **decided by a tie** | two streams tie at the top, so the rules do not decide the channel at all — whatever Teamarr does next does, and a tie falling the right way is not a working rule set |

The headline counts only the channels **Teamarr orders** — the groups marked
check-only, or ranked off their own assignment. Its stream-priority rules are
evaluated on those and nowhere else, so a disagreement on an ordinary channel is
a comparison against a population the rules never meet. Measured on a live
install, 540 channels carried enough verdicts to check and only 224 sat in a
managed group; without the split, two thirds of the report was noise. The rest
are still listed, marked *not Teamarr-ordered*.

"dead over live" carries its qualifier for the same reason. A channel where
every stream is dead also leads with a dead stream, and counting it says "your
rules are broken" about a provider outage no rule could have avoided.

Each disagreement names the rules that scored the losing stream, which is
usually the whole explanation: an `m3u` rule worth +20 on a provider that is
running 2Mbps tonight, against a provider with no rule at all running 12.

`priority`-mode rules are skipped: they sort into bands rather than adding, so
summing them would produce a number Teamarr never computes. A `stream_type` rule
carrying a team filter — `team|nyy,bos` — is skipped too, because Teamarr
resolves those keys through its own team cache of aliases and per-league
spellings, and approximating that would move a channel's verdict on a guess
about somebody else's data.

Anything skipped makes the report **approximate**: not wrong, but not provably
right either. Both columns of the push's before/after comparison are scored the
same way, so the comparison still holds.

#### What Teamarr knows and Dispatcharr does not

`epg_match` and `stream_type` used to be on that skipped list, and between them
they made most real rule sets approximate. Neither is derivable from anything
Podium can see: `epg_match` is true for a stream Teamarr attached from EPG
programme data rather than from its name, and `stream_type` says whether it
matched as an event or a team feed. Both live in Teamarr's own tables.

With a **Teamarr URL** configured, Podium now reads them — one call per channel
it is about to score — and evaluates both rule types instead of declaring them.
It mirrors Teamarr's own gate while doing it: an EPG-matched stream never
matches a `stream_type` rule, because those streams also carry a match type, and
without the gate an `event` rule listed above the EPG rule would capture them
first. Teamarr fixed that as its own bug; a simulation missing it would report
the bug back at you.

That read is not free, which is why it is scoped and capped. There is no bulk
endpoint, and each call makes Teamarr refresh its stats cache from Dispatcharr
for any stream whose reading is absent or over an hour old — so only the
channels the check will actually score are asked about, at most 250 of them,
lowest channel id first so a capped read is the same read twice running. If
Teamarr cannot be reached the check runs exactly as it did before, marked
approximate; it is a reporting feature, not a dependency.

#### Stats coverage, and who actually has it

The same read answers a question the export could not previously ask. A
`stats_metric` rule does not fire on a stream with no `stream_stats`, so it only
ever sorts the probed part of the catalogue — and the push now reports how large
that part is, split by how each stream was attached:

> 94% of the streams carrying stats are EPG-matched (81% of EPG-matched streams
> have a reading, against 4% of the rest)

That split is the thing to watch. EPG-matched streams are long-lived linear
feeds that sit still long enough to probe; per-event streams appear an hour
before kickoff and are gone by morning. The wider the gap, the more a stats
rule is scoring *how a stream was attached* rather than how good it is. Centring
the `quality_score` ladder on `0.50` removes the worst of it — see above — but the
number is worth knowing before deciding what points per Mbps should be.

#### It runs itself after the first upload

There is a catch that decides how this is usable at all. A fixture channel's
streams exist for one afternoon, and `pruneOutside` sweeps their verdicts when
they leave the catalogue — so a check run on Monday cannot see Saturday's EPL
channels. There is nothing left to compare.

So the rule set you upload is **kept**, and every later pass re-runs the check
against what it has just measured, while the verdicts are still there. Each
pass records its counts, and the disagreements themselves, which is how
Saturday's misses are still readable on Monday. The Quality tab shows the last
ten passes and the most recent pass's misses under **Re-scored each
pass**.

The stored miss names the streams as they stood at the time and carries the
rules that scored the losing one. Both are kept rather than re-derived: the
streams are gone, and the rule set is editable, so re-deriving would explain a
past miss with a rule that was not in force when it happened.

    GET /api/rule-check

returns the history and the latest misses. Checks are trimmed at 90 days, like
the quality samples.

Upload a new file whenever the rules change — the last one uploaded is the one
being checked, and its date is shown beside the findings.

Regexes are evaluated as Python writes them — inline `(?i)` flags and the
`(?P<name>)` spelling are both translated — with `search` semantics, which is
what a hand-written `^NFL Game Pass.*` already assumes.

## Importing existing rules

If you are arriving with a set of generated regexes, Podium can convert them
rather than making you retype every channel:

```sh
npm run import -- --json export.json --out data/rules.json
```

It decomposes the patterns into aliases plus global guards where it can, and
leaves the rest as regex rather than guessing. Channels still carrying one are
flagged in the UI so they can be retired deliberately, once the aliases cover
the same streams.

`--raw` keeps the regexes verbatim instead of converting them.

> [!WARNING]
> An exported config may embed a live Dispatcharr API key. Keep it out of
> version control.

## Backup and restore

**Settings → Backup & restore** downloads everything you configured — your rules,
settings, Teamarr rules and assignment blocks — as one JSON file. Import the
same kind of file there to put it back.

Restore replaces: what the backup carries overwrites what is there now, for
all four of those things at once. Measured data — probe verdicts, quality
history, run history — is neither backed up nor touched; it re-accumulates on
its own.

> [!WARNING]
> A backup file contains your Dispatcharr API key or password in the clear.
> Treat it like one.
