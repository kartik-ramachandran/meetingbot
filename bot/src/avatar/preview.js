import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'

const routes = new Map([
  ['/', ['preview.html', 'text/html; charset=utf-8']],
  ['/renderer.js', ['renderer.js', 'text/javascript; charset=utf-8']],
  ['/expression.js', ['expression.js', 'text/javascript; charset=utf-8']],
])
createServer(async (req, res) => {
  const route = routes.get(new URL(req.url, 'http://localhost').pathname)
  if (!route) { res.writeHead(404); res.end(); return }
  try {
    const body = await readFile(new URL(route[0], import.meta.url))
    res.writeHead(200, { 'Content-Type': route[1] }); res.end(body)
  } catch { res.writeHead(500); res.end('Could not load preview') }
}).listen(4173, '127.0.0.1', () => console.log('Avatar preview: http://127.0.0.1:4173'))
