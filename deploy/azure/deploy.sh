#!/usr/bin/env bash
#
# Deploy (or update) the hosted notetaker in one Azure resource group.
#
#   cp deploy/azure/notetaker.env.example deploy/azure/notetaker.env   # fill it in
#   bash deploy/azure/deploy.sh <resource-group> [location]
#
# Three steps, safe to run again for every release:
#   1. the registry, Postgres, Storage and Key Vault (main.bicep, deployApps=false)
#   2. the three images, built in Azure by ACR Tasks (no Docker needed here),
#      tagged with the time, never :latest, so a meeting can be traced to the
#      build that recorded it and a bad release rolled back by redeploying a tag
#   3. the web app and the meeting job, pointed at those images
#
# Needs: az (logged in, `az account set` to the right subscription), openssl.
# Secrets go to Azure in a temporary parameters file, never on the command line.

set -euo pipefail
cd "$(dirname "$0")"

RG="${1:?usage: deploy.sh <resource-group> [location]}"
LOCATION="${2:-eastus2}"
[ -f notetaker.env ] || { echo "Copy notetaker.env.example to notetaker.env and fill it in first."; exit 1; }
set -a; . ./notetaker.env; set +a

: "${NAME:=notetaker}"
[ -n "${DATA_KEY:-}" ] || { echo "Set DATA_KEY in notetaker.env (openssl rand -base64 32), once, and keep it: it decrypts everything already stored."; exit 1; }
[ -n "${POSTGRES_PASSWORD:-}" ] || { echo "Set POSTGRES_PASSWORD in notetaker.env (openssl rand -base64 24)."; exit 1; }
TAG="${TAG:-$(date +%Y%m%d%H%M%S)}"

PARAMS="$(mktemp)"
trap 'rm -f "$PARAMS"' EXIT
chmod 600 "$PARAMS"
params() {  # $1 = deployApps, $2 = web image, $3 = meeting image
  cat > "$PARAMS" <<EOF
{
  "\$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
  "contentVersion": "1.0.0.0",
  "parameters": {
    "name": { "value": "$NAME" },
    "deployApps": { "value": $1 },
    "webImage": { "value": "$2" },
    "meetingImage": { "value": "$3" },
    "msClientId": { "value": "${MS_CLIENT_ID:-}" },
    "msClientSecret": { "value": "${MS_CLIENT_SECRET:-}" },
    "msTenantId": { "value": "${MS_TENANT_ID:-organizations}" },
    "allowedTenants": { "value": "${ALLOWED_TENANTS:-}" },
    "adminEmails": { "value": "${ADMIN_EMAILS:-}" },
    "publicUrl": { "value": "${PUBLIC_URL:-}" },
    "dataKey": { "value": "$DATA_KEY" },
    "postgresPassword": { "value": "$POSTGRES_PASSWORD" },
    "azureSpeechRegion": { "value": "${AZURE_SPEECH_REGION:-}" },
    "azureSpeechKey": { "value": "${AZURE_SPEECH_KEY:-}" },
    "azureOpenAiEndpoint": { "value": "${AZURE_OPENAI_ENDPOINT:-}" },
    "azureOpenAiChatDeployment": { "value": "${AZURE_OPENAI_CHAT_DEPLOYMENT:-}" },
    "azureOpenAiKey": { "value": "${AZURE_OPENAI_API_KEY:-}" },
    "azureRealtimeEndpoint": { "value": "${AZURE_REALTIME_ENDPOINT:-}" },
    "azureRealtimeDeployment": { "value": "${AZURE_REALTIME_DEPLOYMENT:-}" },
    "azureRealtimeKey": { "value": "${AZURE_REALTIME_API_KEY:-}" },
    "maxConcurrentMeetings": { "value": ${MAX_CONCURRENT_MEETINGS:-100} },
    "maxMeetingMinutes": { "value": ${MAX_MEETING_MINUTES:-240} },
    "retentionDays": { "value": ${RETENTION_DAYS:-365} }
  }
}
EOF
}

deploy() {
  az deployment group create --resource-group "$RG" --name "notetaker-$TAG-$1" \
    --template-file main.bicep --parameters @"$PARAMS" --query properties.outputs --output json
}

echo "▶ 1/3  Registry, database, storage and Key Vault in $RG ($LOCATION)"
az group create --name "$RG" --location "$LOCATION" --output none
params false "" ""
OUT="$(deploy base)"
ACR="$(echo "$OUT" | python -c 'import sys,json; print(json.load(sys.stdin)["registryName"]["value"])')"
SERVER="$(az acr show --name "$ACR" --query loginServer --output tsv)"

if az acr repository show --name "$ACR" --image "notetaker-web:$TAG" --output none 2>/dev/null \
   && az acr repository show --name "$ACR" --image "notetaker-meeting:$TAG" --output none 2>/dev/null; then
  # Rolling back (or forward) to a tag built before: use its images as they are.
  echo "▶ 2/3  Images $TAG already built; using them"
else
  echo "▶ 2/3  Images, tag $TAG (built in $ACR)"
  az acr build --registry "$ACR" --image "notetaker-bot:$TAG" ../../bot --output none
  az acr build --registry "$ACR" --image "notetaker-meeting:$TAG" --file ../meeting.Dockerfile \
    --build-arg "BOT_IMAGE=$SERVER/notetaker-bot:$TAG" ../.. --output none
  az acr build --registry "$ACR" --image "notetaker-web:$TAG" --file ../web.Dockerfile ../.. --output none
fi

echo "▶ 3/3  The web app and the meeting job"
params true "$SERVER/notetaker-web:$TAG" "$SERVER/notetaker-meeting:$TAG"
# A new identity's Key Vault and registry access can take a minute to reach
# Container Apps; one retry covers it.
OUT="$(deploy apps || { echo "  (retrying once while permissions settle)"; sleep 60; deploy apps-retry; })"

URL="$(echo "$OUT" | python -c 'import sys,json; print(json.load(sys.stdin)["appUrl"]["value"])')"
echo
echo "✅ Deployed $TAG"
echo "   Notetaker:     $URL"
echo "   Sign-in reply: $URL/api/auth/callback"
echo "     (add this as a Web redirect URI on the app registration if it isn't there yet)"
echo "   Roll back:     TAG=<an earlier tag> bash deploy/azure/deploy.sh $RG $LOCATION"
