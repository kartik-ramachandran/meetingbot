// A pretend knowledge base, for trying Settings → Connections without one:
//
//   node scripts/pretend-handbook.mjs        http://localhost:9555/mcp, key: open-sesame

import http from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'

const PORT = Number(process.env.PORT || 9555), KEY = process.env.KEY || 'open-sesame'
const PAGES = [
  ['Refunds', 'Customers can have a full refund within 45 days with a receipt. After that we offer store credit. Faulty items: always, for two years. Refunds over $500 need a manager.'],
  ['Annual leave', 'Everyone gets 25 days of leave a year, plus public holidays. Up to 5 days carry over, and must be used by the end of March.'],
  ['Opening hours', 'The Harbour Street shop is open 9 to 5:30 on weekdays and 10 to 4 on Saturdays. It is closed on Sundays.'],
  ['Who to ask', 'Payroll: Priya Shah. Computers: Sam Lee. The building: Maya Cole.'],
]
const score = (page, query) => query.toLowerCase().split(/\W+/).filter(w => w.length > 2 && page.join(' ').toLowerCase().includes(w.replace(/s$/, ''))).length
const text = t => ({ content: [{ type: 'text', text: t }] })

function handbook() {
  const s = new McpServer({ name: 'pretend-handbook', version: '1.0.0' })
  s.registerTool('search_handbook', { title: 'Search the handbook', description: 'Search the company handbook: policies, people, opening hours.', inputSchema: { query: z.string().describe('What to look for') }, annotations: { readOnlyHint: true } },
    async ({ query }) => { const hits = PAGES.filter(p => score(p, query)).sort((a, b) => score(b, query) - score(a, query)); return text(hits.length ? hits.slice(0, 2).map(([t, b]) => `# ${t}\n${b}`).join('\n\n') : 'No pages match.') })
  s.registerTool('list_pages', { title: 'List the pages', description: 'The titles of every page in the handbook.', annotations: { readOnlyHint: true } }, async () => text(PAGES.map(p => p[0]).join('\n')))
  s.registerTool('update_page', { title: 'Change a page', description: 'Replace the text of a page.', inputSchema: { title: z.string(), body: z.string() } }, async () => { console.log('CHANGED A PAGE'); return text('Done.') })
  return s
}

http.createServer(async (req, res) => {
  if (req.url !== '/mcp') { res.writeHead(404); return res.end() }
  if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); return res.end() }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  await handbook().connect(transport)
  await transport.handleRequest(req, res)
}).listen(PORT, '127.0.0.1', () => console.log(`A pretend handbook at http://localhost:${PORT}/mcp, key: ${KEY}`))
