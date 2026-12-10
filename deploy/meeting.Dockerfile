# The meeting runner, hosted: one container per meeting, holding the bot and
# the server code that turns its audio into a transcript, live replies and
# notes. Built on top of the bot's image (bot/Dockerfile), so the browser,
# ffmpeg and PulseAudio are exactly the ones the bot was tested with.
#
#   docker build -t notetaker-bot ./bot
#   docker build -f deploy/meeting.Dockerfile --build-arg BOT_IMAGE=notetaker-bot -t notetaker-meeting .

ARG BOT_IMAGE=notetaker-bot
FROM ${BOT_IMAGE}

# The runner starts as root only to start the bot as pwuser: the browser then
# cannot read the runner's keys, even if a meeting page breaks out of it.
USER root
WORKDIR /server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server/*.js ./

ENV NODE_ENV=production \
    ROLE=meeting \
    BOT_DIR=/app \
    BOT_USER=pwuser \
    OUT_DIR=/tmp/meetings
CMD ["node", "meeting-runner.js"]
