import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import autoprefixer from 'autoprefixer'
import postcss from 'postcss'

interface NextConfigShape {
  reactStrictMode?: boolean
  output?: string
  images?: {
    unoptimized?: boolean
  }
  eslint?: {
    dirs?: string[]
  }
}

interface PostcssConfigShape {
  plugins?: {
    tailwindcss?: Record<string, unknown>
    autoprefixer?: {
      overrideBrowserslist?: string[]
    }
  }
}

const frontendRoot = path.resolve(__dirname, '..')
const nodeRequire = createRequire(path.join(frontendRoot, 'package.json'))

describe('build browserslist configuration', () => {
  it('loads frontend/next.config.js without mutating require.cache', () => {
    const nextConfigPath = path.join(frontendRoot, 'next.config.js')
    const nextBrowserslistPath = nodeRequire.resolve(
      'next/dist/compiled/browserslist'
    )

    const previousConfigEntry = nodeRequire.cache[nextConfigPath]
    const previousBrowserslistEntry = nodeRequire.cache[nextBrowserslistPath]
    const cacheKeysBefore = new Set(Object.keys(nodeRequire.cache))
    cacheKeysBefore.delete(nextConfigPath)
    cacheKeysBefore.delete(nextBrowserslistPath)

    delete nodeRequire.cache[nextConfigPath]
    delete nodeRequire.cache[nextBrowserslistPath]

    try {
      const nextConfig = nodeRequire(nextConfigPath) as NextConfigShape

      expect(nodeRequire.cache[nextBrowserslistPath]).toBeUndefined()
      const addedKeys = Object.keys(nodeRequire.cache).filter(
        (key) => key !== nextConfigPath && !cacheKeysBefore.has(key)
      )
      expect(addedKeys).toEqual([])

      expect(nextConfig).toEqual({
        reactStrictMode: true,
        output: 'export',
        images: {
          unoptimized: true,
        },
        eslint: {
          dirs: ['.'],
        },
      })
    } finally {
      if (previousConfigEntry) {
        nodeRequire.cache[nextConfigPath] = previousConfigEntry
      } else {
        delete nodeRequire.cache[nextConfigPath]
      }
      if (previousBrowserslistEntry) {
        nodeRequire.cache[nextBrowserslistPath] = previousBrowserslistEntry
      } else {
        delete nodeRequire.cache[nextBrowserslistPath]
      }
    }
  })

  it('configures PostCSS autoprefixer with baseline widely available and removes package.json browserslist', () => {
    const postcssConfigPath = path.join(frontendRoot, 'postcss.config.js')
    const postcssConfig = nodeRequire(postcssConfigPath) as PostcssConfigShape

    expect(postcssConfig).toEqual({
      plugins: {
        tailwindcss: {},
        autoprefixer: {
          overrideBrowserslist: ['baseline widely available'],
        },
      },
    })

    const packageJson = JSON.parse(
      fs.readFileSync(path.join(frontendRoot, 'package.json'), 'utf8')
    ) as Record<string, unknown>
    expect(packageJson).not.toHaveProperty('browserslist')
  })

  it('resolves a non-empty browser list in autoprefixer for the configured target', async () => {
    const postcssConfigPath = path.join(frontendRoot, 'postcss.config.js')
    const postcssConfig = nodeRequire(postcssConfigPath) as PostcssConfigShape
    const overrideBrowserslist =
      postcssConfig.plugins?.autoprefixer?.overrideBrowserslist

    expect(overrideBrowserslist).toEqual(['baseline widely available'])

    const plugin = autoprefixer({ overrideBrowserslist })
    const infoOutput = plugin.info()

    const browsersSection =
      infoOutput.split('Browsers:\n')[1]?.split('\n\n')[0] ?? ''
    const resolvedBrowsers = browsersSection
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)

    expect(resolvedBrowsers.length).toBeGreaterThan(0)

    const result = await postcss([plugin]).process(
      'a { user-select: none; tab-size: 4; }',
      { from: undefined }
    )
    expect(result.css).not.toContain('-moz-tab-size')
    expect(result.css).not.toContain('-o-tab-size')
  })
})
