# Architecture notes

Context for whoever picks this up — what the pieces do, and which decisions are
load-bearing rather than incidental.

## The audio path

This is the part that is genuinely fiddly, and the reason the container is
heavier than a Node image.

```
meeting audio → Chromium → PulseAudio null sink → sink monitor → ffmpeg → seg-NNNNN.webm
```

Nothing is played out loud. The null sink exists purely so the meeting's audio
lands somewhere recordable — `ffmpeg` records the sink's *monitor*, which is
the loopback of what was written to it.

`dbus-x11` is installed only to stop PulseAudio complaining about the absence
of a session bus. It does nothing else.

## Why Playwright's image, pinned

`bot/Dockerfile` uses `mcr.microsoft.com/playwright:v1.49.0-jammy` and
`package.json` pins `playwright-core` to exactly `1.49.0`.

**This pin is load-bearing.** The browsers ship inside the image. A caret range
(`^1.49.0`) floats to a release whose browser build is not present, and the bot
cannot launch at all. If you bump one, bump both together.

## One container per meeting

The original launched a Container Apps job per meeting, passing the image tag
in the start payload so it overrode the job template. That made the running
app's configured image — not the job definition — decide which bot version
joined, so rolling back was a config change rather than a redeploy.

Whatever you use, keep these properties:

- **Ephemeral.** The container is gone when the meeting ends. Nothing in it
  should outlive the call.
- **Tagged, never `:latest`.** A recorded meeting should be traceable to the
  build that recorded it.
- **Hard stop.** `MAX_MINUTES` exists because a container that fails to notice
  the meeting ended will otherwise record silence until someone finds it.

## Source layout

| file | |
|---|---|
| `src/index.js` | Orchestration: validate env, join, start recording, pump segments, stop. Owns the lifecycle and the failure reporting. |
| `src/join/index.js` | Per-platform join flows. **The unproven part.** Each selector is tried from a list because the web clients change theirs without notice. |
| `src/audio.js` | PulseAudio sink setup and the ffmpeg segmenting process. |
| `src/participants.js` | Scrapes the visible participant list, so segments can be attributed later. |
| `src/upload.js` | The HTTP contract and its retry policy. See `PROTOCOL.md`. |

## Decisions worth keeping

**Per-meeting tokens.** The bot authenticates with a token scoped to one
meeting, not a user session. It runs unattended, in a container, executing a
third party's JavaScript — if it is compromised, the blast radius should be one
meeting's audio, not an account.

**Upload during, not after.** Segments go up as they are cut. The alternative —
record the whole meeting, upload at the end — is simpler and worse: a crash at
minute 50 loses everything, and nothing can start transcribing until the call
is over.

**Give up on 4xx.** The retry policy deliberately does not retry a rejection
the bot caused. Retrying a `401` three times just delays the inevitable and
adds load to an endpoint that will never accept the request.

**Participants alongside audio, not once at the start.** People join and leave.
The list is sent with each segment so attribution reflects who was actually
there at that moment.

## What the original did after ingest

Steps 1 and 3 now have a simple equivalent in `server/` (see the README);
steps 2 and 4 are still yours to build. For context, the original server side:

1. Queued each segment for speech-to-text as it arrived.
2. Stitched the results by sequence number into a running transcript.
3. On `stop`, ran a summarisation pass for decisions, action items and owners.
4. Exposed the result in a meeting workspace UI.

None of that is bot concerns, which is why the split is where it is. The bot's
job ends at "valid audio, delivered in order, reliably".

## Known gaps

- **Join flows are unproven in the wild** on every platform. See the README.
- **No speaker diarisation.** The participant list tells you who was present,
  not who was talking. Pair it with a diarising transcription service.
- **No calendar integration.** Something has to decide a meeting is starting and
  launch a container; that was upstream of this code.
- **Audio only.** No video, no screen share, no chat capture.
