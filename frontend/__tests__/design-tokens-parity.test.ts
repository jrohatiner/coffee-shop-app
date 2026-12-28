import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import postcss from 'postcss'
import tailwindcss, { type Config as TailwindConfig } from 'tailwindcss'

interface TailwindConfigShape extends TailwindConfig {
  theme?: {
    extend?: Record<string, unknown>
  }
}

interface LintTsxTokensModule {
  lintTsxSource: (
    sourceText: string,
    filePath?: string
  ) => Array<{ message: string }>
}

const frontendRoot = path.resolve(__dirname, '..')
const tokensCssPath = path.join(frontendRoot, 'styles', 'tokens.css')
const globalsCssPath = path.join(frontendRoot, 'styles', 'globals.css')
const appTsxPath = path.join(frontendRoot, 'pages', '_app.tsx')
const tailwindConfigPath = path.join(frontendRoot, 'tailwind.config.js')

const requireModule = createRequire(__filename)
const tailwindConfig = requireModule(tailwindConfigPath) as TailwindConfigShape
const { lintTsxSource } = requireModule(
  '../scripts/lint-tsx-tokens.cjs'
) as LintTsxTokensModule

function collectColorVarReferences(
  node: unknown,
  found: Set<string> = new Set()
): Set<string> {
  if (typeof node === 'string') {
    for (const match of node.matchAll(/var\((--color-[a-z0-9-]+)\)/g)) {
      found.add(match[1])
    }
    return found
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectColorVarReferences(item, found)
    }
    return found
  }
  if (node !== null && typeof node === 'object') {
    for (const value of Object.values(node)) {
      collectColorVarReferences(value, found)
    }
  }
  return found
}

function collectConfiguredColorEntries(
  node: unknown,
  prefix = '',
  found: Array<{ key: string; value: string }> = []
): Array<{ key: string; value: string }> {
  if (typeof node === 'string') {
    found.push({ key: prefix, value: node })
    return found
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      collectConfiguredColorEntries(item, `${prefix}[${index}]`, found)
    })
    return found
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key
      collectConfiguredColorEntries(value, nextPrefix, found)
    }
  }
  return found
}

function parseCssCustomProperties(cssText: string): {
  declarations: Array<{ name: string; value: string }>
  map: Map<string, string>
  duplicates: string[]
} {
  const withoutComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '')
  const declarations: Array<{ name: string; value: string }> = []
  const map = new Map<string, string>()
  const duplicates: string[] = []

  for (const match of withoutComments.matchAll(
    /(--color-[a-z0-9-]+)\s*:\s*([^;]+);/g
  )) {
    const name = match[1].trim()
    const value = match[2].trim()
    declarations.push({ name, value })
    if (map.has(name)) {
      duplicates.push(name)
    }
    map.set(name, value)
  }

  return { declarations, map, duplicates }
}

function parseHexToRgb(hex: string): [number, number, number] {
  const trimmed = hex.trim()
  const shortMatch = /^#([0-9a-f]{3})$/i.exec(trimmed)
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].split('').map((ch) => parseInt(ch + ch, 16))
    return [r, g, b]
  }
  const fullMatch = /^#([0-9a-f]{6})$/i.exec(trimmed)
  if (fullMatch) {
    const raw = fullMatch[1]
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ]
  }
  throw new Error(`Expected 3- or 6-digit hex color, got "${hex}"`)
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexToRgb(hex).map((channel) => {
    const srgb = channel / 255
    return srgb <= 0.03928
      ? srgb / 12.92
      : Math.pow((srgb + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA)
  const lumB = relativeLuminance(hexB)
  const lighter = Math.max(lumA, lumB)
  const darker = Math.min(lumA, lumB)
  return (lighter + 0.05) / (darker + 0.05)
}

describe('design tokens consolidation, Tailwind parity, and status badge contrast', () => {
  const tokensCss = fs.readFileSync(tokensCssPath, 'utf8')
  const globalsCss = fs.readFileSync(globalsCssPath, 'utf8')
  const appTsx = fs.readFileSync(appTsxPath, 'utf8')
  const parsedTokens = parseCssCustomProperties(tokensCss)
  const tailwindColorVars = collectColorVarReferences(
    tailwindConfig.theme?.extend ?? {}
  )

  it('defines every var(--color-*) referenced in tailwind.config.js inside styles/tokens.css with zero duplicates', () => {
    assert.equal(
      tailwindColorVars.size,
      48,
      `Expected 48 var(--color-*) references in tailwind.config.js, found ${tailwindColorVars.size}`
    )
    assert.deepEqual(
      parsedTokens.duplicates,
      [],
      `Duplicate --color-* declarations found in styles/tokens.css: ${parsedTokens.duplicates.join(', ')}`
    )

    const missingTokens = Array.from(tailwindColorVars).filter(
      (token) => !parsedTokens.map.has(token)
    )
    assert.deepEqual(
      missingTokens,
      [],
      `Missing --color-* tokens in styles/tokens.css: ${missingTokens.join(', ')}`
    )
    assert.equal(
      parsedTokens.map.get('--color-ink-muted'),
      '#374151',
      'Expected --color-ink-muted to stay pinned to #374151'
    )
  })

  it('includes <alpha-value> in every configured semantic color token in tailwind.config.js', () => {
    const extend = tailwindConfig.theme?.extend ?? {}
    const colorEntries = [
      ...collectConfiguredColorEntries(extend.colors, 'colors'),
      ...collectConfiguredColorEntries(extend.borderColor, 'borderColor'),
    ]

    assert.equal(
      colorEntries.length,
      48,
      `Expected 48 configured semantic color entries in tailwind.config.js, found ${colorEntries.length}`
    )

    const missingAlpha = colorEntries.filter(
      ({ value }) => !value.includes('<alpha-value>')
    )
    assert.deepEqual(
      missingAlpha.map(({ key }) => key),
      [],
      `Semantic color tokens missing <alpha-value> in tailwind.config.js: ${missingAlpha.map(({ key }) => key).join(', ')}`
    )
  })

  it('compiles representative semantic color opacity and backdrop utilities through Tailwind PostCSS', async () => {
    const utilities = [
      'hover:bg-surface-hover/60',
      'bg-accent-solid/50',
      'text-ink-primary/80',
      'border-subtle/40',
      'backdrop:bg-surface-backdrop',
      'bg-surface-backdrop/50',
    ]

    const result = await postcss([
      tailwindcss({
        ...tailwindConfig,
        content: [{ raw: utilities.join(' '), extension: 'html' }],
      }),
    ]).process(globalsCss, { from: globalsCssPath })

    const css = result.css

    assert.match(
      css,
      /\.hover\\:bg-surface-hover\\\/60:hover\s*\{[^}]*background-color:\s*color-mix\(in srgb,\s*var\(--color-surface-hover\)\s*calc\(0\.6 \* 100%\),\s*transparent\)/,
      'Expected Tailwind to emit hover:bg-surface-hover/60 rule with color-mix() at 0.6 alpha'
    )
    assert.match(
      css,
      /\.bg-accent-solid\\\/50\s*\{[^}]*background-color:\s*color-mix\(in srgb,\s*var\(--color-accent-solid\)\s*calc\(0\.5 \* 100%\),\s*transparent\)/,
      'Expected Tailwind to emit bg-accent-solid/50 rule with color-mix() at 0.5 alpha'
    )
    assert.match(
      css,
      /\.text-ink-primary\\\/80\s*\{[^}]*color:\s*color-mix\(in srgb,\s*var\(--color-ink-primary\)\s*calc\(0\.8 \* 100%\),\s*transparent\)/,
      'Expected Tailwind to emit text-ink-primary/80 rule with color-mix() at 0.8 alpha'
    )
    assert.match(
      css,
      /\.border-subtle\\\/40\s*\{[^}]*border-color:\s*color-mix\(in srgb,\s*var\(--color-border-subtle\)\s*calc\(0\.4 \* 100%\),\s*transparent\)/,
      'Expected Tailwind to emit border-subtle/40 rule with color-mix() at 0.4 alpha'
    )
    assert.match(
      css,
      /\.backdrop\\:bg-surface-backdrop::backdrop\s*\{[^}]*background-color:\s*color-mix\(in srgb,\s*var\(--color-surface-backdrop\)\s*calc\(var\(--tw-bg-opacity,\s*1\) \* 100%\),\s*transparent\)/,
      'Expected Tailwind to emit backdrop:bg-surface-backdrop rule preserving --color-surface-backdrop alpha'
    )
    assert.match(
      css,
      /\.bg-surface-backdrop\\\/50\s*\{[^}]*background-color:\s*color-mix\(in srgb,\s*var\(--color-surface-backdrop\)\s*calc\(0\.5 \* 100%\),\s*transparent\)/,
      'Expected Tailwind to emit bg-surface-backdrop/50 rule with color-mix() at 0.5 alpha'
    )
    assert.equal(
      parsedTokens.map.get('--color-surface-backdrop'),
      'rgb(0 0 0 / 30%)',
      'Expected --color-surface-backdrop to preserve 30% black opacity in styles/tokens.css'
    )
  })

  it('imports ./tokens.css in globals.css, leaves zero hex color tokens in globals.css, and removes the duplicate import in _app.tsx', () => {
    assert.match(
      globalsCss,
      /^\s*@import\s+(?:url\(\s*)?['"]\.\/tokens\.css['"]\s*\)?\s*;/,
      'Expected styles/globals.css to import ./tokens.css at the top'
    )

    const globalsTokens = parseCssCustomProperties(globalsCss)
    assert.deepEqual(
      globalsTokens.declarations,
      [],
      `Expected zero --color-* declarations in styles/globals.css, found: ${globalsTokens.declarations.map((d) => d.name).join(', ')}`
    )

    const globalsWithoutComments = globalsCss.replace(/\/\*[\s\S]*?\*\//g, '')
    assert.equal(
      /#[0-9a-f]{3,8}\b/i.test(globalsWithoutComments),
      false,
      'Expected zero hex color literals in styles/globals.css'
    )

    assert.equal(
      /import\s+['"]\.\.\/styles\/tokens\.css['"]/.test(appTsx),
      false,
      'Expected pages/_app.tsx not to separately import ../styles/tokens.css'
    )
  })

  it('meets WCAG AA 4.5:1 text contrast for all five order status badge pairs', () => {
    const statusTones = [
      'pending',
      'in-progress',
      'completed',
      'cancelled',
      'neutral',
    ] as const

    for (const tone of statusTones) {
      const bgToken = `--color-status-${tone}-bg`
      const borderToken = `--color-status-${tone}-border`
      const textToken = `--color-status-${tone}-text`

      const bgHex = parsedTokens.map.get(bgToken)
      const borderHex = parsedTokens.map.get(borderToken)
      const textHex = parsedTokens.map.get(textToken)

      assert.ok(bgHex, `Missing ${bgToken} in styles/tokens.css`)
      assert.ok(borderHex, `Missing ${borderToken} in styles/tokens.css`)
      assert.ok(textHex, `Missing ${textToken} in styles/tokens.css`)

      const ratio = contrastRatio(bgHex, textHex)
      assert.ok(
        ratio >= 4.5,
        `Status badge "${tone}" (${textHex} on ${bgHex}) has contrast ratio ${ratio.toFixed(2)}:1, below WCAG AA 4.5:1`
      )
    }
  })

  it('directs developers to frontend/styles/tokens.css in lint-tsx-tokens diagnostics', () => {
    const violations = lintTsxSource(
      'export const Demo = () => <div className="bg-purple-500 text-[#123456]" />',
      'components/Demo.tsx'
    )
    assert.equal(violations.length, 2)
    for (const violation of violations) {
      assert.ok(
        violation.message.includes('frontend/styles/tokens.css'),
        `Expected diagnostic to reference frontend/styles/tokens.css: ${violation.message}`
      )
      assert.ok(
        !violation.message.includes('frontend/styles/globals.css'),
        `Diagnostic should not reference frontend/styles/globals.css: ${violation.message}`
      )
    }
  })
})
