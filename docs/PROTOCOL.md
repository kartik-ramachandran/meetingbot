# The ingest protocol

Three endpoints. Implement these and the bot works against your system
unchanged. `server/server.js` is a working implementation of exactly this.

All requests carry `Authorization: Bearer <BOT_TOKEN>` and all paths are
`/api/meetings/bot/{meetingId}/…` where `{meetingId}` is whatever you passed as
`MEETING_ID`.

---

## `POST /api/meetings/bot/{id}/chunk`

An audio segment, sent every `SEGMENT_SECONDS` while the meeting runs.

**Content-Type:** `multipart/form-data`

| part | type | |
|---|---|---|
| `audio` | binary, `audio/webm` | The segment. Filename is the ffmpeg segment name, e.g. `seg-00007.webm`. |
| `participants` | text | Optional. A JSON array of display names visible at the time the segment was cut. |
| `speechContext` | text | Optional JSON containing recording-relative `startMs`, `endMs`, ISO `recordingStartedAt`, `participantNames`, and a `timeline` of `{atMs, speakers: string[], available: boolean}` observations. |

Participant entries from the browser may also be `{id, name, speaking}` objects;
the reference server normalizes these to display names. Speaker observations
are evidence for attribution, not verified identities. Missing or invalid
metadata must not prevent audio ingestion. The reference server accepts at most
512 KiB of speaker metadata and retains it in `speaker-timeline.jsonl`.

Segments arrive **in order** under normal operation, but do not rely on it — a
retry after a network failure can land out of order. The filename carries the
sequence number; use it rather than arrival time.

```jsonc
// 200 — body is ignored by the bot, anything JSON is fine
{ "ok": true, "segment": 7 }
```

> Return as soon as the bytes are durable. Do not transcribe inline: the bot
> waits for the response, and a slow model call here stalls the recording.
> Queue the segment and return.

---

## `POST /api/meetings/bot/{id}/stop`

The meeting ended normally, or `MAX_MINUTES` was reached. No body.

This is where a real implementation finalises the transcript, runs the
summary, and notifies whoever asked for the meeting to be recorded.

```jsonc
{ "ok": true, "segments": 142 }
```

---

## `POST /api/meetings/bot/{id}/fail`

The bot could not do its job. **Content-Type:** `application/json`

```jsonc
{ "reason": "admission timeout" }
```

An optional `"notLetIn": true` says the bot reached the lobby and was refused,
or nobody answered, so the page can say "Not let in" rather than that
something broke. `reason` is shown to people as it is.

Common reasons: never admitted from the lobby, the join flow did not match any
known selector, the meeting URL was invalid, Chromium crashed.

Mark the session failed and surface it. A notetaker that silently does not
record is worse than one that visibly fails.

---

## Optional: `GET` and `POST /api/meetings/bot/{id}/outbox`

Text for the bot to post in the meeting chat while it is there: work someone
asked it to do (`server/tasks.js`). The bot waits on the `GET`, which you hold
open for up to 20 s and answer `204` when there is nothing:

```jsonc
{ "id": "6f1c…", "text": "Buddy, as asked: draft the rollout plan\n\n…" }
```

Then it posts the text and says whether it got there, so you can post it
another way if not:

```jsonc
// POST, Content-Type: application/json
{ "id": "6f1c…", "ok": true }
```

Answer the `GET` with `404` and the bot stops asking for the rest of the
meeting.

---

## Retry semantics

The bot retries **three times** with increasing backoff (1.5s, 3s), and
distinguishes your errors from its own:

| response | bot behaviour |
|---|---|
| `2xx` | Success, continue |
| `429` | Retried — treated as transient |
| other `4xx` | **Gives up immediately.** A rejection it caused will not fix itself. |
| `5xx` | Retried |
| network error | Retried |

This matters when you implement auth: return `401` for a bad token and the bot
stops cleanly. Return `500` and it will retry three times first.

A dropped segment is a hole in the transcript, so the retries are deliberate —
but so is giving up on `4xx`, because a bot hammering an endpoint that will
never accept it is worse than a bot that stops.

---

## Implementing it

The reference server handles the multipart parsing by hand so it has no
dependencies. **Do not copy that part into production** — use `busboy`,
`multer`, or your framework's built-in parser, which handle the edge cases the
reference one does not.

Everything else in `server/server.js` is a reasonable shape to start from:
route match, auth check, persist, respond fast.
