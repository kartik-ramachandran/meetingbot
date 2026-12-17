# Meeting Notetaker

A bot that joins a Microsoft Teams, Google Meet or Zoom call as a guest, with
an animated avatar on camera. It records and transcribes the meeting, answers
out loud when someone speaks to it by name, notes action items it is asked to
note, and writes up the notes when the meeting ends. Anyone can drive it from a
web page: paste a meeting link, press **Send notetaker**, read the notes after.

**[See Buddy on its website →](https://kartik-ramachandran.github.io/meetingbot/)**

![Buddy's Meetings page: “Be present. We’ll take notes.”, with a box for a meeting link and Buddy, a 3D robot in headphones](docs/images/buddy.jpg)

| The notes | The transcript |
|---|---|
| ![A meeting's notes: summary, decisions and action items](docs/images/notes.jpg) | ![The transcript, with who said what](docs/images/transcript.jpg) |
| **My day** | **Heartbeat** |
| ![The calendar, with the meeting on now](docs/images/day.jpg) | ![Heartbeat: what needs you today](docs/images/heartbeat.jpg) |
| **Where meetings are kept** | **All your meetings** |
| ![Settings: this computer, OneDrive, Dropbox or Google Drive](docs/images/storage.jpg) | ![The list of meetings](docs/images/meetings.jpg) |

The pictures use made-up meetings and people.

## Architecture

How Buddy works on a Windows PC:

```mermaid
flowchart TB
    meeting["<b>The meeting</b><br/>Teams · Meet · Zoom"]

    subgraph pc["Your Windows PC"]
        you["<b>The Buddy app</b><br/>robot, tray icon, web page"]
        bot["<b>Meeting bot</b><br/>one per meeting, in Edge"]
        server["<b>Buddy's server</b><br/>transcript · who said what<br/>notes · tasks · live replies"]
        speech["<b>Built-in speech</b><br/>Whisper, Kokoro"]
        claude["<b>Claude CLI</b><br/>notes, answers, tasks<br/><i>when it is installed</i>"]
        files[("<b>Recordings</b><br/>audio, transcript,<br/>notes")]
    end

    online["<b>Online services</b><br/>Claude, on your account<br/>Azure OpenAI or OpenAI<br/>Azure live voice <i>(optional)</i><br/>Microsoft 365 <i>(optional)</i>"]

    meeting <-->|"joins as a guest"| bot
    bot -->|"sound, names,<br/>chat, screens"| server
    server -->|"replies,<br/>notes"| bot
    you <-->|"send a bot,<br/>ask, read notes"| server
    server <--> speech
    server <--> files
    server <-->|"AI: tried first"| claude
    claude <--> online
    server <-->|"backup AI, live voice,<br/>Microsoft 365"| online

    classDef core fill:#294c3a,stroke:#7fa893,color:#ffffff
    classDef plain fill:#e6efe9,stroke:#4b6b5a,color:#14241b
    classDef ext fill:#eceaf6,stroke:#5b5796,color:#1d1b3a
    class bot,server,claude core
    class you,speech,files plain
    class meeting,online ext
    style pc fill:none,stroke:#7fa893
```

1. **Join.** You send Buddy to a meeting from the app. The server starts a bot
   for that meeting, which opens the link in Microsoft Edge and joins as a guest.
2. **Listen.** Every 25 seconds the bot sends the server a piece of audio, with
   the names of the people the meeting showed talking at the time. Whisper turns
   the audio into text, and the server puts a name to each line.
3. **Answer.** When someone speaks to Buddy, the server gets a reply from the
   live voice (or the AI) and the bot says it in the meeting.
4. **Write up.** When the meeting ends, the AI writes the notes. The bot posts
   them in the meeting chat, and they are kept with the recording.

**Which AI.** With the Claude CLI (Claude Code) on the PC, signed in and chosen
in **Settings**, Buddy asks it first, for notes, answers, tasks and Heartbeat,
on your own Claude account. If it fails, the others that are set up are tried
in turn: Azure OpenAI or OpenAI, then Ollama. The setup file can choose it too
(`SUMMARY_PROVIDER=claude-cli`). With nothing chosen, a service with an API key
comes before the Claude CLI. It cannot read images or speak, so shared screens
and the live voice always use other services.

The bot, the server and the recordings stay on your PC. What leaves it depends
on **Settings**:

- **A meeting's text** goes to the AI model that writes the notes. With Ollama
  it stays on the PC, unless Ollama fails and another service takes over.
- **Shared screens** go to a model that can read images, if one is set up.
- **The sound** goes out only with the live voice on, or if you choose an
  online service to write the transcript.

Two other ways to run it: each bot in a Docker container (see
[How it works](#how-it-works)), or as a service for a whole company (see
[Hosting on Azure](#hosting-on-azure)). [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
has the design decisions, and [docs/PROTOCOL.md](docs/PROTOCOL.md) what the bot
and server say to each other.

## Desktop robot companion

The Windows app includes a cream-and-green robot with a full animated body.
It walks in above other apps five minutes before a meeting scheduled in
Notetaker, and brings back notes after a meeting finishes successfully.
It stays silent and does not bring the Notetaker window into focus until
you choose an action. Empty parts of the overlay pass mouse clicks through.

- Open the desktop app, then right-click its tray icon → **Robot companion** →
  **Meet your robot** to preview it. The first run also introduces the robot.
- Use the tray's **Choose character** menu for Robot, EVE, WALL-E, SpongeBob,
  or Alexa-inspired. The companions use the original 2D artwork, with refined
  hands, connected limbs and animated poses. The desktop Robot uses its SVG artwork.
- Choose **Alexa-inspired** for a dark speaker avatar with a blue light ring.
  The ring brightens when listening, turns purple while thinking, and pulses
  cyan while speaking. This is a visual style for Buddy; its voice settings
  and “Hey Buddy” wake phrase still apply.
- Choose **Join meeting**, click the robot to open the meeting, snooze for five
  minutes, or dismiss the reminder. Passcode-masked links open the meeting
  page instead of sending an invalid link to your browser.
- In a meeting’s **Notes** tab, use **A little nudge for later** to choose a
  date, time, and optional reminder message. Times use your computer’s timezone.
- The tray menu lets you disable reminders, pause for an hour, choose a screen,
  and place the robot in either bottom corner. Quiet mode is manual; it does
  not detect whether you personally are in a call.
- Reminder times, snoozes and dismissals survive app restarts. The desktop app
  must be running and your computer awake for alerts. Recent notes and due
  explicit reminders are picked up when the app runs again; stale meeting
  alerts are skipped. Calendar events outside Notetaker are not synced.

The overlay requests Windows screen-capture exclusion, but this needs checking
with your sharing software. Pause or disable it from the tray when needed.
Reduced-motion preferences are respected. No character-generation service or
extra animation dependency is required.

Development: run `npm start` from `desktop`. Tests: `npm test` from `desktop`.
For an isolated Electron integration check with fake meetings, run
`npx electron scripts/companion-smoke.mjs` there. Unset `ELECTRON_RUN_AS_NODE`
if your terminal sets it. This captures `desktop/artifacts/companion-preview.png`
and exercises the window, renderer, snooze and note-reminder bridge without
starting meeting bots or calling AI providers.

### Talking to Buddy

The robot is also an assistant. It answers out loud, with the AI services in
the setup file (see "What Buddy needs"), and acts on the computer.

- **Ctrl+Alt+B** from anywhere, or a **click on the robot**: it walks on and
  listens until you stop talking.
- **Type** in the chat box at the bottom of its speech bubble.
- **"Hey Buddy"**, hands-free: tray → **Robot companion → Listen for "Hey
  Buddy"**. It is off by default: while on, the microphone stays open and each
  sentence goes to the transcription service to check for its name. It pauses
  while Buddy records one of your meetings.

| Say or type | It does |
|---|---|
| "Take a screenshot" | Saves the screen you are working on to Pictures\Buddy and copies it. The robot is never in it. |
| "Record my screen" … "Stop recording" | A video (no sound) in Videos\Buddy; stops by itself after an hour. |
| "What's this error on my screen?" | Looks at the screen and explains (needs a model that reads images). |
| "What did we decide this morning?" | Answers from your meetings' notes. |
| "Join the meeting I copied at 3pm, notes only" | Sends Buddy with the Teams, Meet or Zoom link on the clipboard. |
| "Stop the meeting" | Buddy leaves and writes the notes. |
| "Remind me in 20 minutes to call Alex" / "Pause water reminders for an hour" | A spoken reminder; pausing wellbeing reminders. |
| "Check Google News" / "What's the weather in Auckland tomorrow?" | Headlines from Google News, or a web search with the top pages read, answered from what was found. "Open the first one" opens it in the browser. |
| "Find the budget spreadsheet I worked on last month" / "Which documents mention Harbour Street?" / "PDFs I downloaded this week" | Searches your files by name and by what is inside them, and lists the best ten, numbered. |
| "Summarise the second one" / "When does the lease in number 3 end?" / "Compare 1 and 2" | Reads up to three of the files found and answers from them. |
| "Open the first one" / "Show me where it is" | Opens the file in its own app, or shows it in its folder. |

Web look-ups need no keys. Only public websites are fetched, never the
computer or the local network. After reading web pages the only thing Buddy may
do is open a link, so a page cannot make it act. Only a meeting link is ever
read from the clipboard.

**Your files.** Buddy searches with the Windows Search index (the one the Start
menu uses), so it finds words inside documents in about a second. If indexing
is off it matches file names in Desktop, Documents, Downloads and OneDrive.
- **What it can read:** Word, Excel and PowerPoint (.docx, .xlsx, .pptx),
  OpenDocument, PDF, and text files (notes, CSV, code, web pages); pictures go
  to a model that can read images. Old .doc/.xls/.ppt files and scanned PDFs
  have no text to read.
- **Where it looks:** only your own user folder, OneDrive included. It never
  lists, reads or opens anything in AppData, in hidden (dot) folders, or files
  that may hold keys or passwords (`.env`, `env.*`, `.pem`, `.key`, `.pfx`,
  `.kdbx`, names containing credential, password or secret).
- **The AI only picks by number:** the model chooses a file from the numbered
  list Buddy found, never a path, and reading a file can't make Buddy do
  anything else. Programs and scripts are shown in their folder, not run.
- **Where the text goes:** a file Buddy reads is sent to the AI in the setup
  file, the same one that writes the notes, with up to about 24,000 characters
  in all (a long file is answered from its first part). With **Ollama**, it
  never leaves the computer; with Claude Code, it goes to that person's own
  Claude account.

### My day: an assistant for your calendar

The **My day** page shows your week as a calendar and says what it would change:
meetings that clash, days with no break or no lunch, invitations waiting for an
answer, and time worth keeping for focused work. Where something could move, it
finds a time you are free and writes the message to send. Meetings with a
Teams, Meet or Zoom link get a **Send Buddy** button.

- **Connecting a calendar:** in the Windows app, sign in with **Buddy's
  browser**: your Windows default browser (Edge, Chrome…), opened as a separate
  one of its own, which cannot see your everyday tabs. You sign in once, in an ordinary window; after that Buddy opens
  the calendar in the background every half hour and reads the words on the
  page. Outlook's are read on the computer; for Google, the AI in the setup file
  picks out the events. It never types, and the only thing it presses is Outlook's
  "next month" arrow, to see further ahead. Removing the calendar signs it out. Or paste a private link (Google's "Secret address
  in iCal format", or the published ICS link from Outlook or iCloud). Or, with
  Google Calendar connected to your Claude account (claude.ai → Settings →
  Connectors), choose **Use my Claude account**: the Claude CLI reads it, with
  only the tools that list events allowed.
- **Going to a meeting in it:** press **Send Buddy**, or say "join my 2 o'clock"
  or "take notes in the design review". It goes only when asked. The link is
  found then if it was not already known (a few seconds, for Outlook). Links
  stay on the computer: the page and the AI are told only that a meeting can be
  joined. One Buddy is sent to is kept with that meeting's record, like any other.
- **It only reads.** Nothing in it can move, accept, decline or send anything.
- **Asking:** "what's my day like?", "do I have any clashes?", "when am I free
  tomorrow?", "what should I move?"
- **Where it goes:** a Google Calendar read in the browser goes to your AI
  service, as the words on its page, when it has changed; Outlook's page does
  not. Clashes and free times are worked out on the computer, by
  `server/planner.js`, not by the AI. When you ask out loud, the next three
  working days go to the AI that answers. Events are kept in memory only; a private
  link is kept in `pa.json`, encrypted when `DATA_KEY` is set.

### Email, and the morning brief

Like Claude Duet, inside Buddy. On **My day**, press **Read my Gmail**. Every
three hours from 7am to 8pm, Buddy looks at the last week of the inbox and
lists what needs you: people waiting for a reply, things you asked that have
gone quiet, and things to do. It writes each reply, in your style, for you to
look over and change.

- **It never sends.** **Save to Gmail drafts** saves the reply, word for word as
  shown, to the people shown. You send it from Gmail. Reading is limited to
  searching and opening threads, and saving to making a draft: the Claude CLI
  is run with every other tool refused (`server/claude.js`).
- **Needs:** the Claude CLI signed in, with Gmail connected at claude.ai →
  Settings → Connectors. It is off until switched on, and Windows app only.
- **Asking:** "what's in my inbox?", "who's waiting on me?", "check my email".
- **The morning brief:** on weekdays from 8am, once, a notification says how many
  meetings you have, when the first is, whether any clash, and how many emails
  need you. Numbers and times only. It is also at the top of My day.
- **It tells you:** a Windows notification when an email needs an answer, when
  two meetings clash in the next three days, and five minutes before a meeting
  in your calendar. Click it to open My day. Once each, 8am to 8pm on weekdays
  (weekends: only what is urgent); while you are in a meeting, only the next
  meeting, silently. It says who an email is from, not what it says. Tray icon →
  Robot companion → **Email and calendar alerts** to change or stop it; it is
  separate from **Enable reminders**.
- **Where it goes:** the emails it opens go to your own Claude account. Buddy
  keeps them in memory only; `inbox.json` holds only whether it is on and which
  threads are dealt with.

### Heartbeat: what needs you

Like ChatGPT's "dots": Buddy checks your work in the background and keeps a
list of what needs you on the **Heartbeat** page. It checks every hour from
7am to 6pm on weekdays (`HEARTBEAT_TIMES`), and reflects at 2:45am each night
(`HEARTBEAT_REFLECTION`). An hour with nothing new skips the AI, which only
looks again when something arrived, or every three hours for what's coming up. It is off until someone switches it on, or presses
**Check now**, on that page.

- **What it reads:** what changed since its last check. That's your meetings'
  notes in Buddy and, once you press **Connect Outlook and Teams**, new mail,
  the mail you sent (so a thread you already answered isn't reported as
  waiting), the next two days of your calendar, and recent Teams chats.
- **Talking to it:** ask the robot "what needs me today?", "check my stuff"
  (it comes back with what it found), or "I've done the lease one".
- **What you get:** items ranked P0 (today), P1 (this week) and P2 (good to
  know), each with its source, how sure it is, and one next step. For a P0 the
  robot walks over. **Done** or **Not needed** clears an item. Each night it
  looks back at what you finished and turned down, re-ranks what's left, and
  notes lasting preferences.
- **Read-only by construction:** `server/heartbeat.js` only makes GET
  requests to Microsoft Graph, and the AI's answer is only stored as text, so
  nothing it reads can make Buddy send, reply, accept or delete anything.
- **Needs:** an AI service for the notes (Claude Code works). Mail, calendar
  and chats need Microsoft sign-in (`MS_CLIENT_ID`, `MS_TENANT_ID`), with the
  delegated permissions `Mail.Read`, `Calendars.Read` and `Chat.Read` on the
  app registration. What it reads goes to that AI, like meeting notes do.

### Connections: looking things up

Settings → Connections gives Buddy somewhere to look: an AI gateway, Zapier or any
MCP server (Streamable HTTP), by its address and key. Ask the desktop robot
"what's our refund policy?", and it searches there and answers. To try it without
one: `cd server && node scripts/pretend-handbook.mjs`.

- **It only looks.** A tool that could change or send something is never used, and
  one that changes its description is switched off until you look at it again.
- **Yours alone, until you say.** "Use it in meetings" lets anyone in a meeting ask
  Buddy, who answers out loud to everyone, so it starts off.
- **Where it goes.** What it finds goes to your AI service to work out the answer.
  Keys stay in `connections.json`, encrypted where `DATA_KEY` is set.
- **Not yet:** servers that insist on a sign-in page (OAuth).

## Buddy as a Teams app

`teams-app/` turns Buddy into a Teams app you upload to a chat or meeting.
When a meeting ends, it reads the meeting's own Teams transcript (real
speaker names, no guest in the lobby) and posts the notes in the meeting
chat; @mention it to ask about the meeting, or to draft something from it
("@Buddy draft the rollout plan we agreed"). The bot runs inside Buddy
(`server/teams-bot.js`), and Teams reaches it through a dev tunnel to your PC.
For an always-on setup, the server runs in Azure. Setup, about 15 minutes, is
in [teams-app/README.md](teams-app/README.md).

## What Buddy needs

Buddy runs on each person's Windows PC. Beyond its built-in defaults, it
needs one **setup file** (`buddy-setup.env`) with the keys for the AI
services it uses. Each person loads it once from the tray icon (**Load setup
file…**); Buddy keeps a copy in `%APPDATA%\Buddy\notetaker.env`. The file
contains keys, so send it to people directly, not to a group or channel.
Make a new one with `npm run setup-file` in `desktop/`. It copies the keys
from `server/.env` and leaves out anything that only works on your own
machine.

### Built in, free

The desktop app ships with two speech engines that run on the PC, need no
keys, and send nothing anywhere:

- **Whisper** (whisper.cpp, the "small" English model) writes the transcripts
  and hears you when you talk to the robot. It starts the first time it is
  needed and stops after ten quiet minutes. On a typical laptop, half a minute
  of meeting turns into text in a few seconds.
- **Kokoro** is the speaking voice, for the robot and for Buddy in meetings:
  natural, 28 American and British voices (choose in **Settings**). A short
  reply takes a second or two to make.

They make the installer about 600 MB bigger. They are used before any paid
service unless Settings, or `TRANSCRIBE_PROVIDER` / `VOICE_PROVIDER` in the
setup file, chooses another. Azure AI Speech still separates speakers by voice
better than Whisper; Buddy also tells speakers apart from the meeting itself.

### Required

| What for | Settings | Without it |
|---|---|---|
| **Notes, and Buddy's answers when you talk or type to it** | Free: Claude Code installed and signed in on the PC (no settings), or Ollama (`OLLAMA_MODEL`). With keys: `SUMMARY_PROVIDER=azure-openai`, `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_CHAT_DEPLOYMENT`, or `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` | Transcripts, but no notes, and the robot cannot answer. |

That is the only one: the transcript and the voice are built in. To use a
paid service for them instead, add its keys (Azure AI Speech, OpenAI, Azure
OpenAI) and choose it in Settings.

### Optional

| Feature | Settings | Without it |
|---|---|---|
| Talking back in meetings in about a second | `AZURE_REALTIME_ENDPOINT`, `AZURE_REALTIME_API_KEY`, `AZURE_REALTIME_DEPLOYMENT` (and `AZURE_REALTIME_VOICE`) | It still talks back, but takes 3 seconds or more. |
| A cloud voice instead of Kokoro | `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION`, or `OPENAI_API_KEY`, then choose it in Settings | Kokoro, built in. |
| Reading shared screens; "what's on my screen?" | A model that can read images: Azure OpenAI (most current deployments), OpenAI or Claude (`ANTHROPIC_API_KEY`) | Screens are not read. Ollama and Claude Code cannot read images. |
| Microsoft sign-in, importing Teams chats, posting notes after a meeting is ended for everyone | `MS_CLIENT_ID`, `MS_TENANT_ID` (from the app registration: see "Signing in with Microsoft") | No sign-in. Notes are posted in the meeting chat only if the bot is still there. |
| Who can sign in, and who can change Settings | `ALLOWED_USERS`, `ADMIN_EMAILS` (emails, comma-separated) | With sign-in, anyone in your organisation. |
| Encrypting the stored Microsoft token | `DATA_KEY` (32 random bytes, base64: `openssl rand -base64 32`; never change it once set) | Protected only by Windows file permissions. |
| News region, time zone for notes | `NEWS_REGION` (e.g. `NZ`, `AU`), `NOTES_TIMEZONE` | Worked out from the PC's time zone. |
| Limits | `BOT_MAX_CONCURRENT`, `BOT_MAX_MINUTES`, `BOT_ADMIT_TIMEOUT_S` | No limit on meetings at once; 4 hours per meeting; 5 minutes in the lobby. |

Web look-ups (news, search) need no keys. They use Google News's public feed
and DuckDuckGo.

### What Buddy finds by itself

Every time it starts, Buddy checks which services are available and uses the
best of them. **Settings** shows each one as **Ready** or **Not set up**.

| Service | How Buddy finds it |
|---|---|
| **Claude Code** | Automatically. If the `claude` command is installed and signed in on the PC, Buddy can use it, with that person's own Claude login and no key. The Claude desktop chat app on its own does not count. |
| **Azure Speech, Azure OpenAI, OpenAI, Anthropic API, Azure Realtime** | From their keys in the setup file: add the key and it is used. |
| **Windows' built-in voice** | Always there on Windows, as the fallback voice. |
| **Ollama** | Partly. When Ollama is running, Settings lists its installed models; Buddy uses it once a model is chosen there, or `OLLAMA_MODEL` is set. |
| **Whisper and Kokoro on the PC** | Built into the desktop app, always there. (Running the server without the app, set `WHISPER_URL` to a Whisper server such as `npm run whisper`.) |

When several are available, Buddy picks in this order unless Settings, or
`SUMMARY_PROVIDER` / `TRANSCRIBE_PROVIDER` in the setup file, chooses one:

- **Notes and answers:** Anthropic API, then OpenAI, then Azure OpenAI, then
  Claude Code, then Ollama.
- **Transcripts:** Whisper on the PC, then OpenAI, then Azure OpenAI, then
  Azure Speech.

If the chosen service fails (an expired login, Ollama not running, a wrong
key), Buddy tries the next one that is available, so a meeting is not left
without notes. Settings can turn this off. Keys are only checked when first
used: a wrong key shows up as an error at that point, not when Buddy starts.

### Using Claude Code instead of keys

With Claude Code installed and signed in, and no other AI key, Buddy writes
notes and answers questions with it automatically. With the built-in Whisper
and Kokoro, that is the whole of Buddy at no cost beyond the Claude
subscription. What it cannot do:

- **It cannot read images,** so shared screens and "what's on my screen?" need
  Azure OpenAI, OpenAI or an Anthropic API key.
- **It is slower** (about 15 seconds an answer, against about 5 for Azure
  OpenAI) and uses that person's own Claude subscription.

The smallest working setup is Claude Code plus a transcription service (Whisper
on the PC is free). For a team, an Anthropic API key (`ANTHROPIC_API_KEY`) is
faster, reads images, and is billed to the company.

### On each computer, and in Microsoft 365

- **Windows with Microsoft Edge**: Buddy joins meetings through Edge.
- **The microphone allowed for desktop apps** (Windows Settings → Privacy &
  security → Microphone), for talking to the robot.
- **The PC on and awake** while Buddy is in a meeting. Buddy keeps it from
  sleeping, and starts with Windows so scheduled meetings are joined.
- **Teams allows anonymous users to join meetings**, because Buddy joins as a
  guest and waits in the lobby. Meetings run by other organisations follow
  their own policy.

Hosting Buddy centrally on Azure, instead of on each PC, needs more settings:
see "Hosting on Azure".

## Speaker attribution

New recordings retain timestamped transcript passages and speaker evidence.
The bot samples visible participant names and speaking indicators in the meeting
browser about every 400 ms, then matches these observations against transcription
timestamps. The transcript shows names, recording-relative times, and how each
name was inferred. You can download the text or structured speaker data.

- Azure Speech requests diarization (separating voices) for recorded segments.
  Set `SPEAKER_DIARIZATION=false` to disable it. `AZURE_SPEECH_MAX_SPEAKERS`
  defaults to 10 and is clamped to 2–35. Unsupported diarization falls back to
  phrase timing and meeting observations.
- Whisper requests timestamped output where supported. A configured diarization
  model requests speaker output; the app does not switch your selected provider
  or model. Providers without timestamps retain text with unknown speakers.
- Voice IDs belong to one audio segment. A name can carry to another passage in
  that segment only with a substantial, unambiguous name match. IDs are never
  assumed to identify the same person across segments.
- Missing or stale indicators, speaker changes within a passage, overlap, and
  conflicting evidence leave the passage unnamed. Names are inferred display
  names, not authenticated identities. Shared microphones, hidden tiles,
  duplicate names, localized labels, browser UI changes, and capture latency
  can reduce accuracy. Highlights come on late and fade slowly, so matching
  looks at a passage and the half second after it, and the last speaker's
  fading highlight does not count against the next.

Each meeting stores `speaker-timeline.jsonl` and `transcript-turns.jsonl` alongside
the existing transcript. Old recordings remain readable, but cannot recover
speaker observations that were never captured. Summaries are instructed not to
invent owners for unnamed speech.

The extraction tests use representative Teams, Zoom, and Meet browser layouts;
live meetings still need verification against the web clients in use. When
people are heard but nobody is shown talking, the bot's log gets a `[speakers]
page clues` line saying what the page offered. This
integration reads browser indicators rather than platform identity APIs.

Tests: `node --test server/speakers.test.js server/transcription-pipeline.test.js
bot/src/audio.test.js`. Run `node --test bot/src/participants.test.js` with
`CHROMIUM_EXECUTABLE_PATH` set to an installed Chromium/Chrome executable.
Provider tests use mocked responses and make no paid transcription requests.

Provider references: [Azure fast transcription](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/fast-transcription-create)
and [OpenAI speech to text](https://developers.openai.com/api/docs/guides/speech-to-text).

## What it does

- **Joins as a guest** through the meeting's own web client, waits in the lobby
  until someone admits it, and leaves by itself when the meeting ends.
- **Shows an animated avatar on camera**, labelled as an AI notetaker, and keeps
  its camera on for the whole call.
- **Transcribes the whole meeting** in the background, levelled so quiet
  speakers come through, and writes notes at the end: summary, decisions,
  action items with owners, open questions.
- **Talks back.** Say its name and ask something ("Notetaker, what did we decide
  about the launch?") or have it note something ("Notetaker, action item for
  Priya: send the recap by Friday"). With Azure OpenAI Realtime set up it starts
  answering about a second after you stop talking. It stays quiet when people
  are talking to each other.
- **Does work when asked.** "Notetaker, draft a rollout plan for what we just
  agreed", said or written in the meeting chat, runs in the background on the
  notes model (Claude first), made from the meeting so far, and is posted in
  the meeting chat when it is ready. If the bot has left by then, it is posted
  through Microsoft Graph like the notes; failing that, it is kept with the
  meeting (`task-001.md`, logged in `tasks.jsonl`). `TASKS=off` turns it off;
  `TASK_MAX_CONCURRENT` (2), `TASK_MAX_PER_MEETING` (10) and `TASK_TIMEOUT_MS`
  (10 minutes) are the limits. Hosted, the meeting runner waits up to
  `TASK_DRAIN_MS` (10 minutes) for work still running before it exits.
- **Leaves when told.** Say "Buddy, you can leave" (with the live voice on), or
  write it in the meeting chat. It also leaves by itself when the meeting ends
  or everyone else has gone. It never sends the notes to anyone by itself: you
  look them over, change them and share them (Check and share).
- **Says hello** when it arrives, so everyone knows it is there and how to use it.
- **Goes to several meetings, now or later.** Paste several links at once, each
  joining now or at a time you pick, and each either talking back or taking
  notes only, for meetings you won't be in. Read the notes on the web page
  afterwards.

## Quick start

On the machine that will run it, with Docker Desktop running and Node 20.12+:

```bash
cd server
npm run setup          # installs, and builds the bot image (a few minutes)
cp .env.example .env   # then fill in keys: see "Setting up Azure" below
npm start
```

Open `http://localhost:8080`, paste a meeting link, and admit the bot from the
meeting's lobby when it asks to join. The page tells you when something is not
ready (Docker not running, the bot not built, no transcription service set up).

**There is no sign-in.** Anyone who can reach the server can send bots and read
every transcript. Keep it on a machine and network you trust.

**Name the bot something ordinary.** Teams clips the start of each sentence,
which is exactly where people say the bot's name. Made-up words like "TestBot"
arrive as "Spot" and are never recognised. "Notetaker", or a common first name,
works. The bot always answers to "Notetaker" as well as its own name.

## Setting up Azure

The best-tested setup uses three Azure services. None of the keys live in this
repository: every key line in `server/.env.example` is empty, and `server/.env`
is ignored by git.

| Service | What it is for | `server/.env` settings |
|---|---|---|
| Azure AI Speech | Transcribing the meeting, and the voice for replies when Realtime is not set up | `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION` |
| Azure OpenAI, chat deployment | Writing the notes | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_CHAT_DEPLOYMENT` |
| Azure OpenAI, realtime deployment | Talking back in about a second | `AZURE_REALTIME_ENDPOINT`, `AZURE_REALTIME_API_KEY`, `AZURE_REALTIME_DEPLOYMENT` |

The realtime models are only offered in some regions (East US 2 and Sweden
Central, for example), so the realtime deployment often lives on a different
resource from the chat model.

After filling in `server/.env`, restart the server and open **Settings** to
choose Azure AI Speech for transcripts and Azure OpenAI for notes.

### Let an agent create it for you

Paste the prompt below into Claude Code (or another coding agent with a
terminal) from the root of this repository. It uses the Azure CLI you are
signed into, asks before creating anything that costs money, and writes the
keys straight into `server/.env` without ever showing them.

```text
Set up the Azure services for this meeting notetaker and fill in server/.env.

Read README.md ("Setting up Azure") and server/.env.example first.

Rules:
- Use the Azure CLI (`az`). If I am not signed in, stop and tell me to run
  `az login`.
- Never print, echo or log a key or secret. Read keys with
  `az cognitiveservices account keys list ... --query key1 -o tsv` straight
  into a shell variable and write them into server/.env from there. When you
  report back, show key lines as "(set)".
- Never commit server/.env or any key. Check that git ignores server/.env
  before writing to it.
- Before creating any resource or deployment, tell me what it is, where it
  will go, and that it is billed, and wait for my yes.
- If I already have a suitable resource, reuse it rather than creating a new
  one: list what exists in the subscription first.

Steps:
1. Ask me which subscription, resource group and region to use. Suggest a
   region that offers gpt-realtime models (check with
   `az cognitiveservices account list-models`), such as eastus2 or
   swedencentral.
2. Azure AI Speech: create a SpeechServices resource (S0) if I have none.
   Write AZURE_SPEECH_KEY and AZURE_SPEECH_REGION.
3. Azure OpenAI chat model for the notes: create or reuse an Azure OpenAI /
   AI Services resource, deploy the newest general chat model it offers
   (GlobalStandard), and write AZURE_OPENAI_ENDPOINT (https://<name>.openai.azure.com/),
   AZURE_OPENAI_API_KEY and AZURE_OPENAI_CHAT_DEPLOYMENT.
4. Azure OpenAI Realtime for live conversation: on a resource in a region
   that offers it, deploy the newest full gpt-realtime model (GlobalStandard,
   capacity 10), and write AZURE_REALTIME_ENDPOINT
   (https://<name>.openai.azure.com), AZURE_REALTIME_API_KEY and
   AZURE_REALTIME_DEPLOYMENT.
5. Check each one works without printing keys: synthesise a short sentence
   with Azure Speech, send one chat message to the chat deployment, and open
   a realtime WebSocket session (see server/realtime.js for the URL shape).
6. Tell me what you created, in which region, and what it will cost to leave
   running, and remind me to restart the server and choose Azure in Settings.
```

## Sending it to meetings

The home page takes one or more meeting links. For each one:

- **Join now, or later.** "Join later" takes a date and time, up to 60 days
  ahead. Scheduled meetings show as *Scheduled* in the list, can be cancelled
  from their page, and survive a server restart. Docker has to be running when
  the time comes.
- **Talk back, or notes only.** Notes only is for meetings you won't be in: the
  bot listens, transcribes and writes the notes without speaking, at about a
  sixth of the cost.

Someone in the meeting still has to admit the bot from the lobby: that is a
Teams rule for guests, not something the bot can skip. Everything it produces
is on the meeting's page afterwards: notes, transcript, attendees, and anything
it was asked to note.

## Teams, Google Meet and Zoom

Buddy joins as a guest, the way someone clicking the invite link would, and
waits in the lobby until someone lets it in.

**Microsoft Teams** (tested in real meetings)

1. **Get the link.** Open the meeting in Teams' **Calendar** and copy its join
   link. Or, in the meeting, open **People → Share invite → Copy meeting
   link**. For an instant meeting: **Calendar → Meet now → Get a link to
   share**.
2. **Or the meeting ID.** Paste the **Meeting ID** from the invite (12–15
   digits) and its **Passcode**. A link ending in `?p=…` already carries the
   passcode.
3. **Let it in.** In the meeting, open **People**: Buddy is under **Waiting in
   lobby**; press **Admit**. To skip the lobby, set **Meeting options → Who can
   bypass the lobby** to Everyone.

The Teams admin setting **Anonymous users can join a meeting** (Teams admin
centre → Meetings → Meeting policies) must be on. For another organisation's
meetings, their setting applies. A chat link (`/l/chat/…`) is a conversation,
not a meeting, and does not work.

**Google Meet** (written, not yet tested in a real meeting)

1. **Get the link.** Copy the `meet.google.com/abc-defg-hij` link from the
   invite, or in the meeting from **Meeting details → Copy joining info**.
2. **Let it in.** Buddy asks to join; the host presses **Admit** in the pop-up
   (or **View all → Admit**).

The meeting's access (**Host controls → Meeting access**) must be Open or
Trusted: a Restricted meeting turns guests away.

**Zoom** (written, not yet tested in a real meeting)

1. **Get the link.** Copy the `zoom.us/j/…` link from the invite, or in the
   meeting from **Participants → Invite → Copy invite link**.
2. **Or the meeting ID.** Paste the **Meeting ID** (9–11 digits) and its
   **Passcode**. A link with `?pwd=…` already carries the passcode.
3. **Let it in.** If there is a waiting room, open **Participants** and press
   **Admit** next to Buddy.

Buddy joins through Zoom's web client, so the host's Zoom account must allow
joining from a browser and guests who are not signed in to Zoom. In Zoom's web
settings, turn **Only authenticated users can join meetings** off and keep the
browser join link on.

For Meet and Zoom, expect the first real meeting to need adjustments. If Buddy
doesn't appear, the meeting's page → **Technical details** shows its log.

## Choosing what it does, and what it costs

The **Settings** page decides which services do the work, and shows what each
choice costs. Every switch has an ⓘ: hover over it, or tap it on a phone, for
what it does and what it costs. A **What it costs** card at the top adds up the
current choices per meeting-hour and per user per month, from the hours of
calls per day and people per meeting you enter.

| Switch | Choices | About, per meeting-hour |
|---|---|---|
| Who writes the transcript | Azure AI Speech, OpenAI or Azure OpenAI Whisper, or Whisper on this computer | $0.36, or free locally |
| Who writes the notes | Azure OpenAI, OpenAI, Claude (Opus 5.5, Sonnet 5 or Haiku 4.5), Ollama, or the Claude Code login on this machine | $0.02–0.11 |
| Talking back | Off, Realtime (answers in about a second) or Standard (3–8 seconds) | $0, $1.65–3.25, or $2.40 |
| Realtime memory | Whole meeting, or the last 5 minutes | $3.25 or $1.65 |
| One notetaker per meeting | A second request for the same meeting gets the first bot | divides the cost by the people sharing |
| Bot in the call | (always) Chrome running in a container | $0.20 |

These are list prices (USD, Azure and Anthropic retail, 29 September 2026).
They live in `server/costs.js`, which is the one place to update when prices
change. Measured on this bot, an hour of meeting is about 12,500 transcript
tokens, and the realtime model re-reads the conversation at every pause
(300–400 times an hour), mostly at the cheaper cached rate.

**Rough monthly cost per user at 3–5 hours of calls a day** (66–110 hours a
month), plus a flat $15–70 a month to host the web app:

| Setup | Per meeting-hour | Per user per month, own bot | Three people sharing a bot |
|---|---|---|---|
| Notes only, live transcript | ~$0.67 | $45–75 | $15–25 |
| Talking back, realtime, short memory | ~$2.30 | $150–250 | $50–85 |
| Talking back, realtime, whole meeting | ~$3.90 | $260–430 | $85–145 |

Talking back is by far the most expensive part, because the voice model has
to listen live. The biggest savings, in order: one notetaker per meeting,
talking back off (or limited to the last 5 minutes), then transcribing after
the meeting with Azure batch transcription ($0.18 an hour; not built yet: it
needs the audio uploaded to Blob Storage first).

## Signing in with Microsoft

With sign-in set up, everyone signs in with their **work account**, the one they
use for Outlook and Teams, before they see anything. Each person sees only the
meetings they sent a notetaker to. Settings apply to everyone, so only admins
can change them (anyone else sees them read-only).

Without it (`MS_CLIENT_ID` empty), there is no sign-in: anyone who can reach the
server can use it. That is fine on your own computer. The hosted service
refuses to start that way.

**Who can sign in.** `MS_TENANT_ID` set to your directory's ID lets in only
your organisation. Set it to `organizations` to let in any work account, and
list the organisations you sell to in `ALLOWED_TENANTS`. Personal Microsoft
accounts can never sign in.

**Who is an admin.** Anyone with the app role `Notetaker.Admin` (assigned in
Entra under Enterprise applications → the app → Users and groups), or listed in
`ADMIN_EMAILS`.

**Sessions.** Signing in starts a 12-hour session (`SESSION_HOURS`). The
session cookie is random and stored only as a hash. The Microsoft refresh
token is encrypted with `DATA_KEY` before it is stored. Signing out deletes
both.

### Importing a meeting's Teams chat

A meeting's notes can include its Teams chat. On the meeting's page, open the
**Chat** tab, paste the chat's link (Teams: the chat's **Copy link** option),
and choose messages from around the meeting or the whole chat. **Rewrite notes
with the chat** then writes the notes again with the chat alongside the
transcript.

Signing in asks only for the person's profile. The first time someone imports
a chat, Microsoft asks them to allow **Chat.Read** and **ChatMessage.Send**. So
a company that has not approved chat access can still use everything else.

ChatMessage.Send is for posting the notes in the meeting chat after the
meeting. The bot posts them itself as it leaves, but when the organiser ends
the meeting for everyone, Teams removes the bot at once. Notetaker then posts
the notes as the person who sent it, through Microsoft Graph, the way Copilot's
recap arrives. The bot reads the meeting chat's id from the Teams page while it
is in the call. The notetaker reads **as
that person**: only chats they are a member of, with the visibility they have in
Teams. The other people in a chat did not sign up to have it read by a tool, so
check your organisation is comfortable with it.

### One-time setup: the app registration (an Entra admin)

Registering apps is usually restricted to admins. Ask one to create this in
your Entra tenant (Entra admin centre → App registrations → New
registration).

| Setting | On your own computer | Hosted |
|---|---|---|
| Name | `Meeting Notetaker (local)` | `Meeting Notetaker` |
| Supported account types | This organisational directory only | This directory only, or **any organisational directory** to sell it to other companies |
| Platform | **Mobile and desktop applications** | **Web** |
| Redirect URI | `http://localhost:8090/api/auth/callback` (and any other port you use) | `https://<your address>/api/auth/callback`, which deploy.sh prints |
| Client secret | None (PKCE, the standard for apps on your own machine) | One, under Certificates & secrets → `MS_CLIENT_SECRET` |
| Allow public client flows | Yes | No |
| API permissions (Microsoft Graph, **delegated**) | `openid`, `profile`, `email`, `offline_access`, `User.Read`, `Chat.Read`, `ChatMessage.Send` | the same |
| App roles | — | `Notetaker.Admin` (allowed member types: users), for who can change Settings |

`Chat.Read` and `ChatMessage.Send` do not need admin consent by default, though a tenant can
require it. If yours does, the admin can grant consent once for everyone on the
API permissions page. Everything else here is a basic sign-in permission.

Then, on your own computer, put the IDs into `server/.env` and restart:

```bash
MS_CLIENT_ID=<Application (client) ID>
MS_TENANT_ID=<Directory (tenant) ID>
```

Hosted, they go in `deploy/azure/notetaker.env` (see below).

## Hosting on Azure

The same code runs as a service for everyone in the company, or for many
companies.

```
                  ┌──────────── Container Apps environment ───────────────┐
 people ──HTTPS──▶│ web (2–20 copies)                                     │
 (work accounts)  │   sign-in · send bots · read notes · reschedule       │
                  │        │ meeting id                                   │
                  │        ▼                                              │
                  │   Storage queue ──KEDA──▶ meeting job (1 per meeting) │
                  │                             bot (Chrome, as pwuser)   │
                  │                             + transcripts, live       │
                  │                               replies, notes          │
                  └───────┬──────────────────────────────┬────────────────┘
                          ▼                              ▼
             PostgreSQL (meetings, people,     Blob Storage: recordings/
             sessions, encrypted tokens,       <organisation>/<person>/<meeting>/
             settings)                         audio, transcript, notes, chat, log
                          Key Vault holds every secret; both apps read it
                          with one managed identity
```

- **The web app is stateless.** Any copy can answer any request: sign-in
  state rides in a cookie, and everything else is in Postgres and Blob
  Storage. It scales on concurrent requests, from 2 copies to 20.
- **Each meeting gets its own container.** Sending a bot puts the meeting's ID
  on a queue. Container Apps (KEDA) starts one execution of the meeting job
  per message, up to `MAX_CONCURRENT_MEETINGS`. That container runs:
  - the bot, as an unprivileged user that cannot read the container's keys
  - the bot's endpoints, on 127.0.0.1 only
  - the whole pipeline for that meeting

  A meeting's live state never has to be shared between machines, which is
  what lets everything else scale out. Only the meeting's ID goes on the
  queue; the link and passcode are read from the database, so they never
  appear in a queue or in the job's settings.
- **Nothing is lost to a crash.** The runner copies new files to Blob Storage
  every 10 seconds and checks in with the database. If it stops checking in
  (the container died, or hit its time limit), a web copy picks the meeting up
  within about two minutes. It writes the notes from what reached Blob
  Storage, or marks the meeting failed if nothing was recorded. Pressing
  **Stop** sets a flag the runner sees within 10 seconds; the bot leaves
  cleanly and the notes are written.
- **Scheduling works across copies.** Every web copy checks for due meetings
  every 15 seconds. The database hands each one to exactly one copy.
- **Recordings are kept for `RETENTION_DAYS`** (365 by default). They move to
  cool storage after 30 days, and deleted blobs can be recovered for 14 days.
  Deleting a meeting in the app deletes its files.
- **Secrets:** everything sensitive is in Key Vault:
  - `DATA_KEY`, the database password and the client secret
  - the Speech and OpenAI keys
  - the queue's connection string, which only the queue trigger uses

  Passcodes, meeting links and Microsoft refresh tokens are also encrypted in
  the database with `DATA_KEY`.

### Deploying

You need the Azure CLI (logged in, on the right subscription), the app
registration above, and the Speech and OpenAI resources you already use.

```bash
cp deploy/azure/notetaker.env.example deploy/azure/notetaker.env
# fill it in: the app registration, the AI keys, and two new secrets:
#   DATA_KEY=$(openssl rand -base64 32)       once, and never change it
#   POSTGRES_PASSWORD=$(openssl rand -base64 24)
bash deploy/azure/deploy.sh notetaker-prod eastus2
```

The script creates the registry, Postgres, Storage and Key Vault. It builds the
bot, meeting and web images in Azure (no Docker needed on your machine), tagged
with the time. Then it starts the web app and the meeting job. It prints the
address and the redirect URI to add to the app registration.

- **Release:** run the same command again.
- **Roll back:** `TAG=<an earlier tag> bash deploy/azure/deploy.sh …`, which
  reuses that tag's images.
- **Template:** `deploy/azure/main.bicep`. Sizes are parameters:
  - Postgres SKU
  - most meetings at once
  - longest meeting
  - retention
  - web copies

**Each meeting container asks for 2 vCPU and 4 GB.** That is Chrome with
video, ffmpeg, and the pipeline. So 100 meetings at once needs about 200 vCPU
of Container Apps quota in the region; ask Azure for the increase before
launch. Consumption billing is per second, so idle costs nothing. A meeting
container pulls a large image (Chrome), so the first bot after a quiet spell
can take a minute or two longer to join. A dedicated workload profile keeps
the image warm, if that matters more than cost.

**Before selling it to other companies:**

- Make the app registration multi-tenant.
- Set `MS_TENANT_ID=organizations` and list customers in `ALLOWED_TENANTS`.
- Put the web app behind Front Door with a web application firewall and a
  custom domain (`PUBLIC_URL`).
- Move Postgres and Storage onto a private network. The template uses their
  public endpoints, limited to Azure services, with TLS required.
- Consider Postgres high availability.
- Settle the recording-consent and data-processing terms with each customer.

### Running the hosted mode on your own computer

The hosted mode only needs its settings, not Azure:
- `DATABASE_URL`
- `AZURE_STORAGE_CONNECTION_STRING`, which works with the Azurite emulator
- `MEETING_QUEUE`
- `MS_CLIENT_ID`
- `DATA_KEY`
- `PUBLIC_URL`

Start `node server.js` for the web app. Run the meeting runner for a queued
meeting with `docker run --env-file … notetaker-meeting` (built from
`deploy/meeting.Dockerfile`), or with `ROLE=meeting node meeting-runner.js`
on Linux.

## Other services

Azure is not required. The server works with whatever is set up in
`server/.env`, and the **Settings** page chooses among them. Services that are
not set up show what they need; keys never go through the page.

| Job | Options |
|---|---|
| Transcript | Azure AI Speech · Whisper on Azure OpenAI · OpenAI Whisper · local Whisper (`npm run whisper` starts one in Docker; free, nothing leaves the machine) |
| Notes | Azure OpenAI · OpenAI · Claude (`ANTHROPIC_API_KEY`, or the Claude Code CLI already signed in on this machine) · Ollama on this machine |
| Voice for replies | Azure OpenAI Realtime (hears and speaks directly, about 1 s) · otherwise Azure AI Speech, OpenAI voices, Kokoro (local) or Windows voices, with the others as backups |

Claude and Ollama cannot hear audio: something else has to produce the
transcript. If the service writing the notes fails, the others that are set up
are tried in turn (`SUMMARY_FALLBACK=none` turns that off).

## How it works

There is no supported API on these platforms for "send a bot into this call".
So the bot is a real browser, joining the way a person does:

- **Google Chrome** (driven by Playwright) opens the meeting link and goes
  through the guest join flow. Chrome, not the bundled Chromium: Chromium has
  no H.264, and Teams video needs it.
- **PulseAudio** gives Chrome a speaker to play the meeting into. Nothing is
  played out loud; it exists so there is something to record.
- **ffmpeg** records that speaker in 25-second segments, levelled for quiet
  voices, and posts each one to the server as it finishes, so the transcript
  keeps pace with the meeting.
- **The avatar** is drawn live inside the meeting page and handed to every
  camera request, at whatever size the client asks for. A fake webcam file,
  the first approach, died when Teams reopened the camera on admission.
- **Talking back** streams the meeting audio to the server, which relays it
  to the realtime voice model and streams the voice back. The relay lives in
  the server so the Azure key never enters the bot's container. Without a
  realtime deployment, the bot instead sends each sentence to be transcribed,
  answered by the notes model and spoken, which takes three seconds or more.

**One container per meeting.** It starts when the meeting starts and is gone
when it ends. Nothing in it outlives the call it was sent to.

## Repository layout

| | |
|---|---|
| `server/` | The web app, sign-in, the ingest API the bots post to, transcription and notes, the realtime relay, and the launcher that starts a bot per meeting (Docker here, a queue when hosted). |
| `server/meeting-runner.js` | Hosted: one meeting's bot and pipeline, in one container. |
| `server/public/` | The web page: send a bot, follow a meeting, read notes, Settings. |
| `bot/` | The bot: Node + Playwright on the Playwright image, with Chrome, ffmpeg and PulseAudio. |
| `bot/src/join/` | How to get into each platform's meeting, and keep camera and microphone in the right state. |
| `bot/src/avatar/` | The avatar renderer and the in-page camera and microphone. |
| `docs/PROTOCOL.md` | The HTTP contract between bot and server. |
| `docs/ARCHITECTURE.md` | How the pieces fit, and the decisions worth keeping. |
| `deploy/` | The web and meeting images, and `deploy/azure/`: the Bicep template and deploy script for hosting on Azure. (`deploy-meetingbot.sh` is the original project's script, kept as an example.) |

## Running a bot by hand

The web app starts bots for you. To run one directly, against the server:

```bash
cd bot
docker build -t notetaker:dev .

docker run --rm \
  -e MEETING_URL="https://teams.microsoft.com/meet/…" \
  -e MEETING_ID="demo-1" \
  -e API_BASE="http://host.docker.internal:8080" \
  -e BOT_TOKEN="dev-token" \
  -e BOT_NAME="Notetaker" \
  notetaker:dev
```

`API_BASE` must be reachable from inside the container: `host.docker.internal`
on Docker Desktop, not `localhost`.

| Bot variable | Default | |
|---|---|---|
| `MEETING_URL` | *required* | The link to join |
| `MEETING_ID` | *required* | Your identifier for this meeting; echoed in every request |
| `API_BASE` | *required* | Where to send audio |
| `BOT_TOKEN` | *required* | Scoped to one meeting |
| `BOT_NAME` | `Notetaker` | The name attendees see |
| `BOT_AVATAR` | `true` | Avatar on camera; `false` joins camera-off |
| `BOT_TALK` | `false` | Answer out loud when spoken to |
| `MAX_MINUTES` | `240` | Hard stop |
| `ADMIT_TIMEOUT_S` | `300` | How long to wait in the lobby |
| `SEGMENT_SECONDS` | `25` | Transcript segment length |

Preview the avatar without a meeting: `cd bot && npm run avatar:preview`, then
open `http://127.0.0.1:4173`.

The meeting form offers **Robot**, **EVE**, **WALL-E**, **SpongeBob** and **Thomas** companions, with a
camera preview, **Preview entrance**, and **Preview nod** buttons. The selected appearance applies to
all meetings sent from that form, is saved as `avatarStyle`, and is preserved
when retrying a meeting. Existing records and API requests without a selection
default to the robot. A shared bot already in a meeting keeps its original look.
Appearance does not change the voice selected in Settings. For hand-run bots,
set `BOT_AVATAR_STYLE=robot`, `eve`, `walle`, `spongebob` or `alexa`.

All five characters are drawn locally by the shared canvas renderer, with
subtle motion and audio-triggered nods. EVE and WALL-E are drawn recreations,
not original film assets. Human presenter choices have been removed; older
saved human selections fall back to Robot when launched.
WALL-E rolls in on animated tank treads; EVE flies in with blue thruster exhaust.
Both blink, wave, glance around, and tilt their heads. After 23 seconds of quiet,
they perform a four-second turn, repeating at most once every 40 idle seconds.
Listening, speaking, thinking, and travel reset the idle timer. Reduced motion
disables these animations. **Preview personality** plays the full idle sequence.
On desktop, choose **Choose character → Robot / EVE / WALL-E / SpongeBob / Thomas** in the tray menu.

The meeting avatar looks attentive during detected speech and gives a subtle
nod after a 700 ms pause. Short sounds are ignored, nods are spaced at least
four seconds apart, and the bot suppresses nodding while playing its own reply.
This acknowledges audio activity; it does not confirm understanding or saved
notes. It works in notes-only, classic voice and realtime voice modes, using
the local audio listener without additional model calls. Notes-only and realtime
modes run an additional ffmpeg listener while the avatar is enabled.

In the preview, use **Simulate listening**, then **Finish speaking · Nod**.
Run `npm run avatar:test` in `bot/` for activity, expression and WebRTC checks.
Rebuild the bot image with `npm run build-bot` in `server/` to use changes in
new meetings; existing meeting containers keep their current avatar.

## Troubleshooting

- **Screenshots of what the bot sees**: set `BOT_SCREENSHOTS=true` in
  `server/.env`. Each meeting's folder gets a `screenshots/` folder with the
  join screen, the moment it was admitted, and one every 30 seconds. They show
  everyone's video, so turn it off again afterwards.
- **The bot's own log**: on the meeting page under *Technical details*, and in
  `server/recordings/<meeting>/bot.log`. Every 30 seconds it logs whether the
  call connection is up and whether meeting audio is arriving.
- **Everything about one meeting** is in `server/recordings/<meeting>/`: audio,
  transcript, notes, conversation, and what it was asked to note. Deleting the
  meeting on the page deletes the folder.

## Security and privacy

**The bot's token is scoped to one meeting.** A compromised bot can only add to
the meeting it was sent to. It never holds a user session or a model key.
Hosted, the bot runs as its own unprivileged user beside the process that
holds the keys, so a meeting page that broke out of the browser still could
not read them.

**Each person sees only their own meetings**, once Microsoft sign-in is set
up. Someone else's meeting answers exactly as one that does not exist.
Changes are refused from any page but the notetaker's own.

**Recording consent is yours to handle.** In New Zealand and most other
jurisdictions, recording a conversation has legal requirements around
notification and consent. The bot appears under its name, identifies itself as
an AI notetaker on camera, and says hello when it joins. That is necessary but
not sufficient. Decide your policy before you deploy this.

**Audio is personal data.** Segments contain everything said in the meeting.
Have a retention policy written down before the first recording.

**Transcription and notes send data to a service.** Audio goes to whichever
service transcribes; the transcript goes to whichever writes the notes; with
Realtime, the live audio goes to Azure OpenAI. The Azure options keep it in
your own tenancy; local Whisper and Ollama keep it on the machine.

## What is proven, and what is not

**Tested in real Teams calls:** joining as a guest, waiting in and being
admitted from the lobby, the avatar on camera, recording and transcribing,
the hello, answering out loud through Azure OpenAI Realtime (about 1.5 s after
the speaker stops), and leaving when the meeting ends.

**Written but not yet tested in a real call:** the Google Meet and Zoom join
flows, noting action items through the realtime model, and doing work asked
for in the meeting (`server/tasks.js`). Expect the first
real meeting on a new platform to need work on `bot/src/join/`: the clients
change their pages without notice.

## Where to take it

1. **Diarisation.** The bot records who was in the meeting, not who said what.
   Speaker separation would most improve the notes.
2. **Scheduling.** Watch calendars and send the bot to meetings automatically.
3. **Calendar auto-join.** With sign-in in place, read each person's calendar
   (Calendars.Read) and send the notetaker to their meetings without anyone
   pasting a link.
4. **An organisation admin page.** Usage and cost per organisation, retention
   per organisation, and admins who can see their organisation's meetings.

SpongeBob has a bouncing entrance, waving arms and blinking eyes. Thomas rolls
in with animated wheels, connecting rods, steam and blinking eyes. Both share
the quiet-time idle turns and reduced-motion support.

## Licence

Copyright © 2026 Kartik Ramachandran.

Buddy is free software under the [GNU Affero General Public License](LICENSE),
version 3 or later. You may use, change and share it. If you share a changed
version, or run one for other people over a network, you must give them its source
code under the same licence. It comes with no warranty.

Parts made by others keep their own licences: Phosphor Icons (MIT), Whisper and
whisper.cpp (MIT), Kokoro and sherpa-onnx (Apache 2.0), espeak-ng (GPL 3.0), and the Bricolage
Grotesque and Figtree typefaces (SIL Open Font License).
