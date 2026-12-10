# The web app for one server: the same as deploy/web.Dockerfile, plus the
# Docker command line, because here the web app starts each meeting's bot as
# a container on this machine (through the mounted Docker socket).

FROM docker:27-cli AS dockercli

FROM node:22-slim
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker

WORKDIR /srv/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/ ./
# The meeting page previews the bot's avatar with the bot's own drawing code.
COPY bot/src/avatar/renderer.js bot/src/avatar/expression.js /srv/bot/src/avatar/

# Recordings live on a volume mounted here; it inherits this ownership.
RUN mkdir -p /data/recordings && chown node:node /data/recordings

ENV NODE_ENV=production \
    PORT=8080 \
    OUT_DIR=/data/recordings
EXPOSE 8080
USER node
CMD ["node", "server.js"]
