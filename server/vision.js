// Reading what was shown in a meeting: pictures of the shared screen, taken by
// the bot each time it changes, read by a model that can see (the same Azure
// OpenAI, OpenAI or Claude that writes the notes).
//
// The bot cannot always tell a screen share from someone's camera, so the
// model does: a camera answers "CAMERA", and that picture is deleted unread.

import * as settings from './settings.js'
import { claudeCliAvailable } from './providers.js'
import { lookWithClaude } from './claude.js'

const env = process.env

const PROMPT = `This picture is from a video in an online meeting.

If it shows a person or people on camera, an avatar, or a blank or nearly empty screen, reply with exactly: CAMERA

Otherwise it is something being shared: slides, a document, a spreadsheet, a dashboard, a website or an app. Reply in at most four short lines: first what it is (with its title if it has one), then the key text, numbers and points visible on it. Copy figures exactly. Do not describe people, and do not guess at what is not visible.`

/** Which service reads pictures, or null: the one that writes the notes, if it can see. */
export async function visionProvider() {
  const azure = env.AZURE_OPENAI_ENDPOINT && env.AZURE_OPENAI_API_KEY && env.AZURE_OPENAI_CHAT_DEPLOYMENT
  const order = [settings.get().summary, env.SUMMARY_PROVIDER, 'azure-openai', 'openai', 'anthropic', 'claude-cli']
  for (const p of order) {
    if (p === 'azure-openai' && azure) return p
    if (p === 'openai' && env.OPENAI_API_KEY) return p
    if (p === 'anthropic' && env.ANTHROPIC_API_KEY) return p
    if (p === 'claude-cli' && await claudeCliAvailable()) return p
  }
  return null
}

let openaiClient = null
async function openai(provider) {
  if (openaiClient) return openaiClient
  const { default: OpenAI, AzureOpenAI } = await import('openai')
  openaiClient = provider === 'azure-openai'
    ? new AzureOpenAI({ endpoint: env.AZURE_OPENAI_ENDPOINT, apiKey: env.AZURE_OPENAI_API_KEY,
      apiVersion: env.AZURE_OPENAI_API_VERSION || '2025-04-01-preview', deployment: env.AZURE_OPENAI_CHAT_DEPLOYMENT })
    : new OpenAI({ apiKey: env.OPENAI_API_KEY })
  return openaiClient
}

/**
 * Read one picture. { kind: 'camera' } for a camera, { kind: 'screen', text }
 * for something shared, or null when nothing here can read pictures.
 */
export async function describeScreen(jpeg) {
  const seen = await lookAt(jpeg, PROMPT)
  if (!seen) return null
  const { provider } = seen
  const text = seen.text
  if (!text || /^\W*CAMERA\b/i.test(text)) return { kind: 'camera', provider }
  return { kind: 'screen', text: text.slice(0, 1500), provider }
}

/**
 * Ask the model that can see about one picture (JPEG or PNG): { provider,
 * text }, or null when nothing set up can read pictures.
 */
export async function lookAt(image, prompt, { maxTokens = 400, mediaType = 'image/jpeg' } = {}) {
  const provider = await visionProvider()
  if (!provider) return null
  const b64 = image.toString('base64')
  let text
  if (provider === 'claude-cli') {
    text = await lookWithClaude(b64, mediaType, prompt)
  } else if (provider === 'anthropic') {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })
    const r = await client.messages.create({
      model: env.ANTHROPIC_FAST_MODEL || 'claude-haiku-4-5-20251001',
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
        { type: 'text', text: prompt }] }],
    })
    text = r.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  } else {
    const client = await openai(provider)
    const r = await client.chat.completions.create({
      model: provider === 'azure-openai' ? env.AZURE_OPENAI_CHAT_DEPLOYMENT : (env.OPENAI_MODEL || 'gpt-4o'),
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${mediaType};base64,${b64}`, detail: 'high' } }] }],
    })
    text = r.choices[0]?.message?.content || ''
  }
  return { provider, text: text.trim() }
}
