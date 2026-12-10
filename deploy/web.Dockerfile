# The web app, hosted: sign-in, sending bots, reading notes. Stateless; run as
# many copies as the load needs. Build from the repository root:
#
#   docker build -f deploy/web.Dockerfile -t notetaker-web .

FROM node:22-slim

WORKDIR /srv/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/ ./
# The meeting page previews the bot's avatar with the bot's own drawing code.
COPY bot/src/avatar/renderer.js bot/src/avatar/expression.js /srv/bot/src/avatar/

ENV NODE_ENV=production \
    PORT=8080 \
    ROLE=web \
    OUT_DIR=/tmp/recordings
EXPOSE 8080
USER node
CMD ["node", "server.js"]
