# Buddy as a Teams app

Upload this to Teams and add Buddy to a meeting or a chat. When the meeting
ends, Buddy reads **the meeting's own Teams transcript** and posts notes in
the meeting chat: a summary, decisions, and action items with owners. The
notes are also kept in the Buddy app. People can @mention Buddy in the chat
to ask about the meeting.

Compared with sending Buddy into a meeting through Edge:

| | Teams app | Buddy joining through Edge |
|---|---|---|
| Speaker names | Exactly as Teams has them | Worked out from the meeting window |
| Lobby, admitting a guest | None: it is not in the call | Someone admits it |
| Needs | Transcription on in the meeting | Guests allowed to join |
| Talks in the meeting, answers live | No | Yes |
| Google Meet, Zoom, other organisations' meetings | No | Yes |

Both can be used: the app for notes from your own Teams meetings, the Edge
bot for everything else.

## What's in this folder

- `manifest.template.json`: the app's manifest. The bot's ID and address
  are filled in when the package is built. It asks for two permissions, only
  for the meetings and chats Buddy is added to: the meeting's basic details,
  and its transcripts.
- `color.png`, `outline.png`: the icons.
- `package.mjs`: builds `build/buddy-teams.zip`, the file to upload.

The bot itself is in `server/teams-bot.js` and runs inside Buddy.

## Setting it up (once, about 15 minutes)

Teams has to reach Buddy over the internet. To try it, a **dev tunnel**
connects Teams to the Buddy on your PC: it works while your PC is on and
Buddy is running. For everyone, all the time, run the server in Azure
instead and give the bot that address.

### 1. Open a dev tunnel

The dev tunnel tool is installed with `winget install Microsoft.devtunnel`.
In a terminal:

```
devtunnel user login
devtunnel create buddy-bot --allow-anonymous
devtunnel port create buddy-bot -p 47201
devtunnel show buddy-bot
```

`devtunnel show` prints the tunnel's address for port 47201, like
`https://abcd1234-47201.aue.devtunnels.ms`. Keep it for steps 2 and 3.

The tunnel is open to anyone because Teams can't sign in to it. That's safe:
it reaches only the bot's port, which answers nothing but messages signed by
Microsoft's Bot Framework for this bot. Buddy's app and its other APIs are
never exposed.

### 2. Register the bot

1. Open **Teams Developer Portal → Tools → Bot management**
   (https://dev.teams.microsoft.com/bots) and choose **New Bot**. Name it
   *Buddy*.
2. In **Configure**, set the **Endpoint address** to the tunnel address plus
   `/api/messages`, e.g. `https://abcd1234-47201.aue.devtunnels.ms/api/messages`.
   Save.
3. In **Client secrets**, choose **Add a client secret for your bot** and copy
   the secret now (it is shown once).
4. Copy the **Bot ID** from the top of the page.

### 3. Tell Buddy

Add these lines to Buddy's setup, `%APPDATA%\Buddy\notetaker.env`, or
`server/.env` when running from the repository:

```
TEAMS_BOT_ID=<the Bot ID>
TEAMS_BOT_SECRET=<the client secret>
TEAMS_BOT_DOMAIN=abcd1234-47201.aue.devtunnels.ms
TEAMS_TUNNEL=buddy-bot
```

If the bot is single-tenant (Azure shows its type), also add
`TEAMS_BOT_TENANT=<your tenant ID>`. Buddy works this out by itself
otherwise, after the first refused sign-in.

Restart Buddy (tray → **Quit**, then start it). `buddy.log` shows
`the Teams app’s bot is listening on 47201` and `keeping dev tunnel buddy-bot open`.
`TEAMS_TUNNEL` makes Buddy keep the tunnel open whenever it runs.

These settings are never copied into the setup file made for other people.
Only the PC that runs the bot needs them.

### 4. Build and upload the app

```
node teams-app/package.mjs
```

This writes `teams-app/build/buddy-teams.zip`. In Teams:
**Apps → Manage your apps → Upload an app → Upload a custom app**, choose the
zip, then **Add**. In a chat or channel, the **Apps** tab's **Upload an app**
does the same.

After a change, build again and upload again. The version follows the
desktop app's, and Teams only replaces an app with a higher version.

### 5. Use it in a meeting

1. Open the meeting from the calendar, go to its **Chat**, choose **+** (Add
   an app) and pick **Buddy**. Accept the permissions: this meeting's details
   and its transcripts.
2. In the meeting, **start transcription** (**More → Record and transcribe →
   Start transcription**), or set it to start automatically in **Meeting
   options**. No transcript, no notes.
3. When the meeting ends, the notes arrive in the meeting chat within a few
   minutes (Teams takes a while to publish the transcript; Buddy checks for
   half an hour).
4. In the chat: **@Buddy notes** posts them again. **@Buddy** with a question
   ("what did we decide about the release?") answers from the meeting.

## If it doesn't work

- **"Upload a custom app" is missing or blocked:** your Teams admin has
  turned off custom apps for you (Teams admin centre → Teams apps → Setup
  policies → *Upload custom apps*). Or ask them to publish
  `buddy-teams.zip` to your organisation's app catalogue.
- **Buddy says Teams didn't let it read the transcript:** your organisation
  may not let users grant apps access to meeting data (Teams admin centre →
  Teams apps → Permissions → *resource-specific consent* for chats and
  meetings). An admin can allow it, or consent for everyone.
- **No reply at all:** check that Buddy is running, the tunnel is open
  (`devtunnel show buddy-bot`), and the endpoint address in Developer Portal
  ends in `/api/messages`. `buddy.log` shows every refused request.
- **"I couldn't find a transcript":** transcription wasn't on, or your
  meeting policy doesn't allow it.

This has not been tried against a real tenant yet. Expect the first meeting
to need a fix or two; `buddy.log` will say what Teams answered.
