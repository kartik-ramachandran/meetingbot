# Buddy

**Be present. We'll take notes.** Buddy is a meeting notetaker for Windows.
Paste a Microsoft Teams, Google Meet or Zoom link: Buddy joins as a guest,
listens, answers when you talk to it, and writes the notes. It runs on your own
computer, and nobody gets the notes until you have checked them.

**[See it on its website →](https://kartik-ramachandran.github.io/meetingbot/)**

![Buddy's Meetings page: “Be present. We’ll take notes.”, with a box for a meeting link and Buddy, a 3D robot in headphones](docs/images/buddy.jpg)

| The notes | The transcript |
|---|---|
| ![A meeting's notes: summary, decisions and action items](docs/images/notes.jpg) | ![The transcript, with who said what](docs/images/transcript.jpg) |
| **My day** | **Heartbeat** |
| ![The calendar, with the meeting on now](docs/images/day.jpg) | ![Heartbeat: what needs you today](docs/images/heartbeat.jpg) |
| **Where meetings are kept** | **All your meetings** |
| ![Settings: this computer, OneDrive, Dropbox or Google Drive](docs/images/storage.jpg) | ![The list of meetings](docs/images/meetings.jpg) |

The pictures use made-up meetings and people.

## Get Buddy

1. **Download** `Buddy-Setup.exe` from the
   [latest release](https://github.com/kartik-ramachandran/meetingbot/releases/latest)
   and run it. Buddy isn't signed yet, so Windows may say it "protected your
   PC": choose **More info**, then **Run anyway**.
2. **Sign in to [Claude Code](https://claude.ai/code)** on the same computer.
   Buddy writes the notes and answers you with your own Claude account, and
   finds Claude Code by itself.
3. That's it. Speech to text (Whisper) and Buddy's voice (Kokoro) are built in
   and free, and need no keys.

You need Windows 10 or 11 and Microsoft Edge, which Windows comes with. Buddy
starts with Windows and lives in the tray by the clock, so it can join
meetings you scheduled even when its window is closed. It says when a newer
version is out.

## What it does

- **Joins your meetings** as a guest, now or at a time you pick, several at
  once. It is tested most on Teams; Google Meet and Zoom work through their own
  pages, which change without notice.
- **Asks first.** When it is let in, it asks, out loud and in the chat, whether
  everyone is happy to be recorded. "Buddy, please leave" and it goes; said in
  the first five minutes, it keeps nothing.
- **Writes the notes**: a summary, decisions, action items with owners and
  dates, open questions, and what was shown on screen. You check them, change
  anything, and share them yourself.
- **Answers out loud** when someone says its name: "Buddy, what did we decide
  about the launch?" It can note things and do small pieces of work, posted in
  the meeting chat. Talk over it and it stops.
- **My day** shows your calendar, what clashes, and sends Buddy to the meeting
  you can't make. **Heartbeat** reads your meeting notes, Gmail and calendar
  (or Outlook and Teams, with Microsoft sign-in) and lists what needs you.
- **A robot on your desktop** reminds you of meetings, brings back the notes,
  and answers when you talk to it (Ctrl+Alt+B).
- **Your files stay yours**, one folder per meeting, on this computer or in
  OneDrive, Dropbox or Google Drive.

## What leaves your computer

| Job | Done by | What leaves |
|---|---|---|
| Speech to text | Whisper, built in | Nothing |
| Buddy's voice | Kokoro, built in | Nothing |
| Notes, answers, reading screens | Claude, on your own account | The words, or the picture, go to Claude |

Help in the app shows this table for whatever Buddy is set up to use. A team
can choose its own services instead (Azure, OpenAI, Ollama and more) with a
setup file: see the [guide](GUIDE.md).

## For developers and teams

[GUIDE.md](GUIDE.md) covers how Buddy is built, running it from the source,
every setting, signing in with Microsoft, Buddy as a Teams app, and hosting it
on Azure for a whole team. The tests run on every push:
`cd server && node --experimental-test-module-mocks --test`, `cd bot && node --test`,
and `cd desktop && npm test`.

## Licence

Copyright © 2026 Kartik Ramachandran.

Buddy is free software under the [GNU Affero General Public License](LICENSE),
version 3 or later. You may use, change and share it. If you share a changed
version, or run one for other people over a network, you must give them its source
code under the same licence. It comes with no warranty.

Parts made by others keep their own licences: Phosphor Icons (MIT), Whisper and
whisper.cpp (MIT), Kokoro and sherpa-onnx (Apache 2.0), espeak-ng (GPL 3.0), and the Bricolage
Grotesque and Figtree typefaces (SIL Open Font License).
