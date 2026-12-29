import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const FRONTEND_ROOT = path.resolve(__dirname, '..')

const IMPORT_STATEMENT_RE = /^\s*import\s+[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/gm

function hasStaticSocketIoValueImport(source: string): boolean {
  for (const match of source.matchAll(IMPORT_STATEMENT_RE)) {
    const specifier = match[1]
    if (specifier !== 'socket.io-client') continue
    if (!/^\s*import\s+type\b/.test(match[0])) {
      return true
    }
  }
  return /^\s*import\s+['"]socket\.io-client['"]/m.test(source)
}

describe('Socket.IO bundle splitting and static import guardrails', () => {
  it('keeps zero static value imports of socket.io-client in shared _app dependency graph', () => {
    const sharedModules = [
      'pages/_app.tsx',
      'hooks/useAuth.ts',
      'lib/api.ts',
      'hooks/useSocket.ts',
    ]

    for (const relPath of sharedModules) {
      const source = fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8')
      assert.equal(
        hasStaticSocketIoValueImport(source),
        false,
        `Expected zero static value imports of socket.io-client in ${relPath}`
      )
    }
  })

  it('keeps orders.tsx, inventory.tsx, and dashboard.tsx socket.io-client imports strictly type-only', () => {
    for (const relPath of [
      'pages/orders.tsx',
      'pages/inventory.tsx',
      'pages/dashboard.tsx',
    ]) {
      const source = fs.readFileSync(path.join(FRONTEND_ROOT, relPath), 'utf8')
      assert.equal(
        hasStaticSocketIoValueImport(source),
        false,
        `Expected only type imports of socket.io-client in ${relPath}`
      )
    }
  })

  it('keeps lib/socketId.ts free of external imports', () => {
    const source = fs.readFileSync(
      path.join(FRONTEND_ROOT, 'lib/socketId.ts'),
      'utf8'
    )
    assert.equal(
      /^\s*import\b/m.test(source),
      false,
      'Expected lib/socketId.ts to have zero imports'
    )
  })

  it('excludes socket.io-client and engine.io-client from built _app chunk when production build exists', () => {
    const candidateDirs = [
      path.join(FRONTEND_ROOT, 'out/_next/static/chunks/pages'),
      path.join(FRONTEND_ROOT, '.next/static/chunks/pages'),
    ]

    for (const dir of candidateDirs) {
      if (!fs.existsSync(dir)) continue
      const appChunks = fs
        .readdirSync(dir)
        .filter((file) => file.startsWith('_app-') && file.endsWith('.js'))

      for (const chunkFile of appChunks) {
        const bundle = fs.readFileSync(path.join(dir, chunkFile), 'utf8')
        assert.equal(
          /socket\.io-client|engine\.io-client|engine\.io-parser|socket\.io-parser/.test(
            bundle
          ),
          false,
          `Expected ${path.join(dir, chunkFile)} to contain zero Socket.IO/Engine.IO modules`
        )
      }
    }
  })
})
