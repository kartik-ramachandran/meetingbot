#!/usr/bin/env bash
#
# NOTE: this came from the original deployment and is specific to that Azure
# setup - registry name, resource group, container app and job names are all
# hardcoded below. It is included as a worked example of the shape, not as
# something to run as-is. Change every name in the block at the top first.
#!/bin/bash
# GenPrompt — Build & Deploy the meeting bot image
# Run from: c:\Others\promptdashboard
# Usage: bash deploy-meetingbot.sh
#
# The bot is a separate deployable from the app: its own image, its own runtime
# (Node + Playwright + ffmpeg + PulseAudio), and its own lifecycle -- one
# throwaway container per meeting, started by the API through the ARM /start
# API. deploy.sh does not touch it, which is why this exists: without it the app
# ships new code that keeps starting an old bot, and nothing says so.
#
# Which bot actually runs is decided by MeetingBot__Image on the container app,
# because the launcher sends the image in the /start payload and that overrides
# whatever the job template says. So both are set here, and both are set to the
# same timestamped tag -- never :latest, so a bad bot can be rolled back and a
# recorded meeting can be traced to the build that recorded it.

set -e
cd "$(dirname "$0")"

TAG=$(date +%Y%m%d%H%M%S)
ACR="genpromptacr"
IMAGE="$ACR.azurecr.io/meetingbot:$TAG"
APP="genprompt-app"
JOB="meetingbot"
RG="genprompt-rg"
SUB="PromptDashboardSubscription"

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║  GenPrompt meeting bot — $TAG  ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

# The CLI context can silently flip to another subscription between sessions,
# so it is set immediately before every command that depends on it.
echo "▶ Step 1/5 — Subscription"
az account set --name "$SUB"

echo ""
echo "▶ Step 2/5 — Building $IMAGE"
docker build -t "$IMAGE" ./meetingbot

echo ""
echo "▶ Step 3/5 — Push"
# ACR tokens expire between sessions; log in right before the push.
az acr login --name "$ACR"
docker push "$IMAGE"

echo ""
echo "▶ Step 4/5 — Point the job at $TAG"
az account set --name "$SUB"
az containerapp job update \
  --name "$JOB" \
  --resource-group "$RG" \
  --image "$IMAGE" \
  --output none

echo ""
echo "▶ Step 5/5 — Tell the app which bot to start"
az account set --name "$SUB"
az containerapp update \
  --name "$APP" \
  --resource-group "$RG" \
  --set-env-vars "MeetingBot__Image=$IMAGE" \
  --output none

echo ""
echo "✅ Meeting bot deployed: $IMAGE"
echo "   Roll back with: az containerapp update --name $APP --resource-group $RG \\"
echo "     --set-env-vars MeetingBot__Image=$ACR.azurecr.io/meetingbot:<older-tag>"
