async function main() {
  const { execFileSync } = await import('node:child_process')
  const { default: fs } = await import('node:fs')
  const { default: http } = await import('node:http')
  const { default: path } = await import('node:path')

  const frontendDir = path.resolve(__dirname, '..')
  const firebaseConfigPath = path.join(frontendDir, 'firebase.json')
  const firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'))
  const publicDirName = firebaseConfig.hosting?.public || 'out'
  const cleanUrls = Boolean(firebaseConfig.hosting?.cleanUrls)
  const outDir = path.resolve(frontendDir, publicDirName)
  const loginHtmlPath = path.join(outDir, 'login.html')

  if (!fs.existsSync(loginHtmlPath)) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    execFileSync(npmCmd, ['run', 'build'], {
      cwd: frontendDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || '/',
      },
    })
  }

  const MIME_TYPES = {
    '.css': 'text/css; charset=utf-8',
    '.gif': 'image/gif',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
  }

  const isWithinOutDir = (targetPath) =>
    targetPath === outDir || targetPath.startsWith(outDir + path.sep)

  const isFile = (filePath) => {
    try {
      return fs.statSync(filePath).isFile()
    } catch {
      return false
    }
  }

  const isDirectory = (dirPath) => {
    try {
      return fs.statSync(dirPath).isDirectory()
    } catch {
      return false
    }
  }

  const sendFile = (req, res, statusCode, filePath) => {
    const ext = path.extname(filePath).toLowerCase()
    const contentType = MIME_TYPES[ext] || 'application/octet-stream'
    const body = fs.readFileSync(filePath)
    res.writeHead(statusCode, {
      'Cache-Control': 'no-cache',
      'Content-Length': body.length,
      'Content-Type': contentType,
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    res.end(body)
  }

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const body = Buffer.from(JSON.stringify({ detail: 'Not Found' }))
      res.writeHead(404, {
        'Content-Length': body.length,
        'Content-Type': 'application/json; charset=utf-8',
      })
      res.end(body)
      return
    }

    let decodedPathname
    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1:3000')
      decodedPathname = decodeURIComponent(parsedUrl.pathname)
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }

    const relativePath = decodedPathname.replace(/^\/+/, '')
    const candidate = path.resolve(outDir, relativePath)

    if (!isWithinOutDir(candidate)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }

    if (isDirectory(candidate)) {
      const indexCandidate = path.join(candidate, 'index.html')
      if (isFile(indexCandidate)) {
        sendFile(req, res, 200, indexCandidate)
        return
      }
    }

    if (isFile(candidate)) {
      sendFile(req, res, 200, candidate)
      return
    }

    if (cleanUrls) {
      const trimmedRelative = relativePath.replace(/\/+$/, '')
      if (trimmedRelative) {
        const htmlCandidate = path.resolve(outDir, `${trimmedRelative}.html`)
        if (isWithinOutDir(htmlCandidate) && isFile(htmlCandidate)) {
          sendFile(req, res, 200, htmlCandidate)
          return
        }
      }
    }

    const notFoundHtml = path.join(outDir, '404.html')
    if (isFile(notFoundHtml)) {
      sendFile(req, res, 404, notFoundHtml)
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(req.method === 'HEAD' ? undefined : 'Not Found')
  })

  const host = process.env.HOST || '127.0.0.1'
  const port = Number(process.env.PORT) || 3000

  server.listen(port, host)

  const shutdown = () => {
    server.close(() => {
      process.exit(0)
    })
    setTimeout(() => {
      process.exit(0)
    }, 1000).unref()
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
