// The hosted notetaker, in one resource group.
//
//   web       Container App: sign-in, sending bots, reading notes. 2+ copies.
//   meeting   Container Apps job, event-driven: one execution per meeting,
//             started by KEDA from the "meetings" storage queue.
//   Postgres  meetings, people, sessions, encrypted tokens, settings.
//   Storage   recordings/<organisation>/<person>/<meeting>/… and the queue.
//   Key Vault every secret; the apps read them with their managed identity.
//   ACR, Log Analytics, one user-assigned identity for both apps.
//
// Deploy with deploy.sh, which runs this twice: first with deployApps=false
// (the registry and data services), then again once the images are built.

targetScope = 'resourceGroup'

@description('Short name used in every resource name, e.g. "notetaker".')
@maxLength(12)
param name string = 'notetaker'
param location string = resourceGroup().location

@description('False on the first run: create the registry and data services before any image exists.')
param deployApps bool = true
param webImage string = ''
param meetingImage string = ''

// Sign-in: an Entra app registration (Web platform) with a client secret.
param msClientId string = ''
@secure()
param msClientSecret string = ''
@description('Your directory (tenant) ID to allow only your organisation, or "organizations" for any work account.')
param msTenantId string = 'organizations'
@description('With msTenantId=organizations: comma-separated tenant IDs allowed to sign in (empty = any).')
param allowedTenants string = ''
@description('Comma-separated emails who may change Settings (as well as anyone with the Notetaker.Admin app role).')
param adminEmails string = ''
@description('The address people use, if not the Container App\'s own (a custom domain), e.g. https://notetaker.example.com')
param publicUrl string = ''

@description('32 random bytes, base64 (openssl rand -base64 32). Encrypts tokens and passcodes. Never change it once set.')
@secure()
param dataKey string

@secure()
param postgresPassword string
param postgresSku string = 'Standard_B2s'
param postgresTier string = 'Burstable'
param postgresStorageGb int = 64

// The AI services the notetaker uses (existing resources; keys go into Key Vault).
param azureSpeechRegion string = ''
@secure()
param azureSpeechKey string = ''
param azureOpenAiEndpoint string = ''
param azureOpenAiChatDeployment string = ''
@secure()
param azureOpenAiKey string = ''
param azureRealtimeEndpoint string = ''
param azureRealtimeDeployment string = ''
@secure()
param azureRealtimeKey string = ''
param transcribeProvider string = 'azure-speech'
param summaryProvider string = 'azure-openai'

@description('Most meetings that can have a bot at once.')
param maxConcurrentMeetings int = 100
@description('Longest meeting, in minutes; the bot leaves after this.')
param maxMeetingMinutes int = 240
@description('Days to keep recordings, transcripts and notes.')
param retentionDays int = 365
param webMinReplicas int = 2
param webMaxReplicas int = 20

var suffix = uniqueString(resourceGroup().id, name)
var short = take(replace(toLower(name), '-', ''), 10)

// ---------------------------------------------------------------------------
// Identity, registry, logs

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${name}-id'
  location: location
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: '${short}acr${suffix}'
  location: location
  sku: { name: 'Standard' }
  properties: { adminUserEnabled: false }
}

resource logs 'Microsoft.OperationalInsights/workspaces@2022-10-01' = {
  name: '${name}-logs'
  location: location
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: 30 }
}

// Built-in role IDs.
var roles = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  blobContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
  queueContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
  kvSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
}

resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: registry
  name: guid(registry.id, identity.id, roles.acrPull)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull) }
}

// ---------------------------------------------------------------------------
// Storage: recordings and the meetings queue

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take('${short}st${suffix}', 24)
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_ZRS' }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    // The KEDA queue trigger reads the queue length with the account key.
    allowSharedKeyAccess: true
    encryption: { services: { blob: { enabled: true }, queue: { enabled: true, keyType: 'Account' } }, keySource: 'Microsoft.Storage' }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: { deleteRetentionPolicy: { enabled: true, days: 14 } }
}

resource recordings 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'recordings'
  properties: { publicAccess: 'None' }
}

resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource meetingsQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queueService
  name: 'meetings'
}

resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    policy: {
      rules: [{
        name: 'recordings-retention'
        enabled: true
        type: 'Lifecycle'
        definition: {
          filters: { blobTypes: ['blockBlob'], prefixMatch: ['recordings/'] }
          actions: { baseBlob: {
            tierToCool: { daysAfterModificationGreaterThan: 30 }
            delete: { daysAfterModificationGreaterThan: retentionDays }
          } }
        }
      }]
    }
  }
}

resource blobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, identity.id, roles.blobContributor)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobContributor) }
}

resource queueRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, identity.id, roles.queueContributor)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.queueContributor) }
}

// ---------------------------------------------------------------------------
// PostgreSQL

resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2023-12-01-preview' = {
  name: '${name}-pg-${suffix}'
  location: location
  sku: { name: postgresSku, tier: postgresTier }
  properties: {
    version: '16'
    administratorLogin: 'notetaker'
    administratorLoginPassword: postgresPassword
    storage: { storageSizeGB: postgresStorageGb, autoGrow: 'Enabled' }
    backup: { backupRetentionDays: 14, geoRedundantBackup: 'Disabled' }
    highAvailability: { mode: 'Disabled' }
    authConfig: { passwordAuth: 'Enabled', activeDirectoryAuth: 'Disabled' }
  }
}

resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2023-12-01-preview' = {
  parent: postgres
  name: 'notetaker'
}

// Container Apps reach Postgres over the public endpoint, restricted to Azure
// services and TLS. For a private network, see the README.
resource allowAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2023-12-01-preview' = {
  parent: postgres
  name: 'AllowAzureServices'
  properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' }
}

// ---------------------------------------------------------------------------
// Key Vault: every secret, read by the apps' identity

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${short}-kv-${take(suffix, 8)}'
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    enablePurgeProtection: true
  }
}

resource vaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, identity.id, roles.kvSecretsUser)
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.kvSecretsUser) }
}

var secretValues = {
  'data-key': dataKey
  'database-url': 'postgres://notetaker:${uriComponent(postgresPassword)}@${postgres.properties.fullyQualifiedDomainName}:5432/notetaker?sslmode=require'
  'ms-client-secret': empty(msClientSecret) ? 'unset' : msClientSecret
  'speech-key': empty(azureSpeechKey) ? 'unset' : azureSpeechKey
  'openai-key': empty(azureOpenAiKey) ? 'unset' : azureOpenAiKey
  'realtime-key': empty(azureRealtimeKey) ? 'unset' : azureRealtimeKey
  'queue-connection': 'DefaultEndpointsProtocol=https;AccountName=${storage.name};AccountKey=${storage.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}'
}

var secretNames = ['data-key', 'database-url', 'ms-client-secret', 'speech-key', 'openai-key', 'realtime-key', 'queue-connection']

resource secrets 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = [for s in secretNames: {
  parent: vault
  name: s
  properties: { value: secretValues[s] }
}]

// ---------------------------------------------------------------------------
// Container Apps

resource env 'Microsoft.App/managedEnvironments@2024-03-01' = if (deployApps) {
  name: '${name}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: { customerId: logs.properties.customerId, sharedKey: logs.listKeys().primarySharedKey }
    }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
    zoneRedundant: false
  }
}

var webName = '${name}-web'
var appUrl = !empty(publicUrl) ? publicUrl : (deployApps ? 'https://${webName}.${env!.properties.defaultDomain}' : '')

var kvSecrets = [for s in secretNames: {
  name: s
  keyVaultUrl: 'https://${vault.name}${environment().suffixes.keyvaultDns}/secrets/${s}'
  identity: identity.id
}]

// Settings both apps share. Keys come from Key Vault (secretRef).
var sharedEnv = [
  { name: 'NODE_ENV', value: 'production' }
  { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
  { name: 'DATABASE_URL', secretRef: 'database-url' }
  { name: 'DATA_KEY', secretRef: 'data-key' }
  { name: 'AZURE_STORAGE_ACCOUNT', value: storage.name }
  { name: 'AZURE_STORAGE_CONTAINER', value: 'recordings' }
  { name: 'MEETING_QUEUE', value: 'meetings' }
  { name: 'BOT_LAUNCHER', value: 'queue' }
  { name: 'TRANSCRIBE_PROVIDER', value: transcribeProvider }
  { name: 'SUMMARY_PROVIDER', value: summaryProvider }
  { name: 'AZURE_SPEECH_REGION', value: azureSpeechRegion }
  { name: 'AZURE_SPEECH_KEY', secretRef: 'speech-key' }
  { name: 'AZURE_OPENAI_ENDPOINT', value: azureOpenAiEndpoint }
  { name: 'AZURE_OPENAI_CHAT_DEPLOYMENT', value: azureOpenAiChatDeployment }
  { name: 'AZURE_OPENAI_API_KEY', secretRef: 'openai-key' }
  { name: 'AZURE_REALTIME_ENDPOINT', value: azureRealtimeEndpoint }
  { name: 'AZURE_REALTIME_DEPLOYMENT', value: azureRealtimeDeployment }
  { name: 'AZURE_REALTIME_API_KEY', secretRef: 'realtime-key' }
  { name: 'BOT_MAX_MINUTES', value: string(maxMeetingMinutes) }
]

resource web 'Microsoft.App/containerApps@2024-03-01' = if (deployApps) {
  name: webName
  location: location
  dependsOn: [acrPull, vaultRole, blobRole, queueRole, secrets, database, allowAzure]
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${identity.id}': {} } }
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: { external: true, targetPort: 8080, transport: 'auto', allowInsecure: false }
      registries: [{ server: registry.properties.loginServer, identity: identity.id }]
      secrets: kvSecrets
    }
    template: {
      containers: [{
        name: 'web'
        image: webImage
        resources: { cpu: json('0.5'), memory: '1Gi' }
        env: concat(sharedEnv, [
          { name: 'ROLE', value: 'web' }
          { name: 'PORT', value: '8080' }
          { name: 'PUBLIC_URL', value: appUrl }
          { name: 'MS_CLIENT_ID', value: msClientId }
          { name: 'MS_CLIENT_SECRET', secretRef: 'ms-client-secret' }
          { name: 'MS_TENANT_ID', value: msTenantId }
          { name: 'ALLOWED_TENANTS', value: allowedTenants }
          { name: 'ADMIN_EMAILS', value: adminEmails }
          { name: 'MEETING_IMAGE', value: meetingImage }
        ])
        probes: [
          { type: 'Liveness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 30 }
          { type: 'Readiness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 10 }
        ]
      }]
      scale: {
        minReplicas: webMinReplicas
        maxReplicas: webMaxReplicas
        rules: [{ name: 'http', http: { metadata: { concurrentRequests: '50' } } }]
      }
    }
  }
}

resource meetingJob 'Microsoft.App/jobs@2024-03-01' = if (deployApps) {
  name: '${name}-meeting'
  location: location
  dependsOn: [acrPull, vaultRole, blobRole, queueRole, secrets, database, allowAzure]
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${identity.id}': {} } }
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Event'
      // The whole meeting, plus time to write the notes afterwards.
      replicaTimeout: (maxMeetingMinutes + 30) * 60
      replicaRetryLimit: 0
      registries: [{ server: registry.properties.loginServer, identity: identity.id }]
      secrets: kvSecrets
      eventTriggerConfig: {
        parallelism: 1
        replicaCompletionCount: 1
        scale: {
          minExecutions: 0
          maxExecutions: maxConcurrentMeetings
          pollingInterval: 5
          rules: [{
            name: 'meetings-queue'
            type: 'azure-queue'
            metadata: { accountName: storage.name, queueName: 'meetings', queueLength: '1' }
            auth: [{ secretRef: 'queue-connection', triggerParameter: 'connection' }]
          }]
        }
      }
    }
    template: {
      containers: [{
        name: 'meeting'
        image: meetingImage
        // Chrome with video, ffmpeg and the pipeline for one meeting.
        resources: { cpu: json('2'), memory: '4Gi' }
        env: concat(sharedEnv, [
          { name: 'ROLE', value: 'meeting' }
        ])
      }]
    }
  }
}

output registryName string = registry.name
output registryServer string = registry.properties.loginServer
output storageAccount string = storage.name
output keyVault string = vault.name
output postgresServer string = postgres.properties.fullyQualifiedDomainName
output appUrl string = appUrl
output redirectUri string = empty(appUrl) ? '' : '${appUrl}/api/auth/callback'
output identityClientId string = identity.properties.clientId
