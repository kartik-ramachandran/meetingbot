// The queue of meetings waiting for a bot, hosted.
//
// The web app puts a meeting's id on an Azure Storage queue; Container Apps
// watches the queue's length and starts one meeting runner per message (an
// event-driven job, scaled by KEDA); the runner takes one message and runs
// that meeting. Nothing but the id travels: the runner reads the rest,
// passcode included, from the database, so no meeting link or passcode ever
// sits in a queue or in a job's settings.

const env = process.env
let client = null

async function queue() {
  if (client) return client
  const { QueueServiceClient } = await import('@azure/storage-queue')
  let service
  if (env.AZURE_STORAGE_CONNECTION_STRING) {
    service = QueueServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING)
  } else {
    const { DefaultAzureCredential } = await import('@azure/identity')
    service = new QueueServiceClient(`https://${env.AZURE_STORAGE_ACCOUNT}.queue.core.windows.net`,
      new DefaultAzureCredential({ managedIdentityClientId: env.AZURE_CLIENT_ID }))
  }
  client = service.getQueueClient(env.MEETING_QUEUE || 'meetings')
  await client.createIfNotExists()
  return client
}

/** Ask for a bot for this meeting. */
export async function enqueue(meetingId) {
  const body = Buffer.from(JSON.stringify({ meetingId })).toString('base64')
  // A message nobody takes within a day is for a meeting long over.
  await (await queue()).sendMessage(body, { messageTimeToLive: 86_400 })
}

/**
 * Take the next meeting off the queue: { meetingId, done() } or null. The
 * message stays hidden for `seconds`; call done() once the meeting is claimed,
 * or it comes back for another runner to try.
 */
export async function take(seconds = 120) {
  const q = await queue()
  const { receivedMessageItems: [msg] = [] } = await q.receiveMessages({ numberOfMessages: 1, visibilityTimeout: seconds })
  if (!msg) return null
  let meetingId = null
  try { meetingId = JSON.parse(Buffer.from(msg.messageText, 'base64').toString('utf8')).meetingId } catch { /* not ours */ }
  return { meetingId, done: () => q.deleteMessage(msg.messageId, msg.popReceipt) }
}

/** The queue can be reached, for the readiness check. */
export async function ready() {
  try { await queue(); return true } catch (e) {
    console.error(`[queue] unreachable: ${e.message}`)
    return false
  }
}
