const express = require('express')
const cors = require('cors')
const https = require('https')
const { URL } = require('url')

const app = express()

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}))

app.use(express.json())

// app.use with prefix — req.url will be everything AFTER /zerodev-proxy
app.use('/zerodev-proxy', async (req, res) => {
  const targetUrl = `https://rpc.zerodev.app${req.url}`

  console.log(`→ Proxying ${req.method} ${targetUrl}`)
  console.log(`  Body: ${JSON.stringify(req.body)}`)

  try {
    const parsed = new URL(targetUrl)
    const bodyStr = JSON.stringify(req.body)

    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + (parsed.search || ''),
      method: req.method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
        'Accept': 'application/json',
      },
      agent: new https.Agent({
        keepAlive: false,
        rejectUnauthorized: true,
      }),
    }

    const proxyReq = https.request(options, (proxyRes) => {
      console.log(`  ← ZeroDev responded: ${proxyRes.statusCode}`)
      let data = ''
      proxyRes.on('data', (chunk) => { data += chunk })
      proxyRes.on('end', () => {
        console.log(`  ← Body: ${data}`)
        res.status(proxyRes.statusCode).set('Content-Type', 'application/json').send(data)
      })
    })

    proxyReq.on('error', (err) => {
      console.error('Proxy request error:', err.message)
      res.status(502).json({ error: err.message })
    })

    proxyReq.write(bodyStr)
    proxyReq.end()

  } catch (err) {
    console.error('Proxy handler error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

app.get('/health', (req, res) => res.json({ status: 'ok' }))

app.listen(3001, () => console.log('ZeroDev proxy running on http://localhost:3001'))