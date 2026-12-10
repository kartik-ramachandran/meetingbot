# The meeting bot: a headless Chromium that joins a call as a guest and streams
# what it hears back to the ingest API.
#
# One container per meeting, started when the meeting starts and gone when it
# ends. It needs a real audio stack, not because anything is played out loud but
# because the meeting's audio has to land somewhere ffmpeg can record: Chromium
# plays into a PulseAudio null sink and we record that sink's monitor.

# The browsers live in this image, so playwright-core in package.json must be
# pinned to exactly this version. A caret range floats to a release whose
# browser build is not here and the bot cannot launch at all.
FROM mcr.microsoft.com/playwright:v1.49.0-jammy

# ffmpeg does the recording and segmenting; pulseaudio gives it something to
# record. dbus keeps pulseaudio quiet about not having a session bus.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg \
        pulseaudio \
        dbus-x11 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

# Google Chrome, not only the bundled open-source Chromium: Chromium has no
# H.264, and Teams video needs it. On Chromium the avatar never reaches the
# meeting and the bot cannot see anyone's video, while audio works fine.
# Installed as root, before switching user; playwright-core fetches the
# stable .deb and its dependencies.
RUN node node_modules/playwright-core/cli.js install --with-deps chrome \
    && rm -rf /var/lib/apt/lists/*

COPY src/ ./src/

# Playwright's image ships the browsers already; this is the one we drive.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Segment length is a trade: shorter means the transcript keeps up with the
# meeting more closely, longer means fewer requests and better transcription
# context per call.
ENV SEGMENT_SECONDS=25

# Nothing here should outlive the meeting it was started for.
ENV MAX_MINUTES=240
ENV ADMIT_TIMEOUT_S=300

# Runs as the image's non-root pwuser.
USER pwuser

CMD ["node", "src/index.js"]
