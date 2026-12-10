// The two HTTP helpers both the bot endpoints and the web app need.

export function readBody(req, limit = Infinity) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', c => {
      size += c.length
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function send(res, status, body) {
  const payload = JSON.stringify(body ?? {})
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(payload)
}
