import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { twMerge } from 'tailwind-merge'

interface TokenMatch {
  found: string
  replacement: string | null
  baseToken: string
  targetToken: string | null
  reason: string
  offset: number
}

interface TokenViolation {
  filePath: string
  line: number
  column: number
  found: string
  replacement: string | null
  message: string
}

interface LintTsxTokensModule {
  BANNED_TOKEN_REPLACEMENTS: Readonly<Record<string, string>>
  collectDefaultTsxFiles: (frontendDir: string) => string[]
  findBannedClassesInString: (classString: string) => TokenMatch[]
  formatViolation: (violation: TokenViolation) => string
  lintTsxFiles: (files: string[], baseDir?: string) => TokenViolation[]
  lintTsxSource: (sourceText: string, filePath?: string) => TokenViolation[]
}

const requireModule = createRequire(__filename)
const {
  BANNED_TOKEN_REPLACEMENTS,
  collectDefaultTsxFiles,
  findBannedClassesInString,
  formatViolation,
  lintTsxFiles,
  lintTsxSource,
} = requireModule('../scripts/lint-tsx-tokens.cjs') as LintTsxTokensModule

describe('TS/TSX utility class token lint guard', () => {
  it('passes valid semantic token utilities, CSS keywords, and forced-colors system colors', () => {
    const validTsx = `
      import { twMerge } from 'tailwind-merge'

      const VARIANT_CLASSES = {
        primary:
          'border-accent-solid bg-accent-solid text-ink-inverse hover:bg-accent-solid-hover focus-visible:outline-focus-ring-strong',
        secondary:
          'border-control bg-surface-card text-ink-primary hover:bg-surface-hover focus-visible:outline-focus-ring',
        destructive:
          'border-danger-border bg-danger-surface text-danger-ink hover:bg-danger-surface-hover focus-visible:outline-danger-ink-strong',
      }

      export function SampleCard({ active }: { active: boolean }) {
        return (
          <dialog className="bg-transparent backdrop:bg-surface-backdrop">
            <div
              className={twMerge(
                'bg-surface-page text-ink-secondary border border-control border-l-success-border forced-colors:border-[Highlight]',
                active && 'bg-surface-hover text-current border-inherit',
                VARIANT_CLASSES.secondary
              )}
            >
              <p className="text-ink-muted">Helper copy mentions bg-white in prose</p>
              <span className="text-ink-subtle">Muted caption</span>
            </div>
          </dialog>
        )
      }
    `

    const violations = lintTsxSource(validTsx, 'components/SampleCard.tsx')
    assert.deepEqual(violations, [])
  })

  it('rejects all mapped raw color tokens with actionable replacement diagnostics', () => {
    for (const [rawToken, semanticToken] of Object.entries(
      BANNED_TOKEN_REPLACEMENTS
    )) {
      const source = `export const Box = () => <div className="p-2 ${rawToken}" />`
      const violations = lintTsxSource(source, 'components/Box.tsx')

      assert.equal(violations.length, 1, `expected 1 violation for ${rawToken}`)
      assert.equal(violations[0].found, rawToken)
      assert.equal(violations[0].replacement, semanticToken)
      assert.match(
        violations[0].message,
        new RegExp(rawToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      )
      assert.match(violations[0].message, new RegExp(semanticToken))
      assert.match(
        formatViolation(violations[0]),
        new RegExp(`components/Box\\.tsx:1:\\d+\\s+Error:.*${semanticToken}`)
      )
    }
  })

  it('rejects responsive, state, arbitrary, and important variants while preserving prefixes', () => {
    const matches = findBannedClassesInString(
      'hover:bg-gray-100 sm:hover:bg-white focus-visible:border-gray-500 !text-gray-900 [&>span]:text-gray-800 md:bg-gray-50 backdrop:bg-black/30'
    )

    assert.deepEqual(
      matches.map((m) => [m.found, m.replacement]),
      [
        ['hover:bg-gray-100', 'hover:bg-surface-hover'],
        ['sm:hover:bg-white', 'sm:hover:bg-surface-card'],
        ['focus-visible:border-gray-500', 'focus-visible:border-control'],
        ['!text-gray-900', '!text-ink-primary'],
        ['[&>span]:text-gray-800', '[&>span]:text-ink-secondary'],
        ['md:bg-gray-50', 'md:bg-surface-page'],
        ['backdrop:bg-black/30', 'backdrop:bg-surface-backdrop'],
      ]
    )
  })

  it('rejects unmapped raw Tailwind palette colors and opacity-modified raw colors', () => {
    const matches = findBannedClassesInString(
      'bg-purple-500 text-slate-400 border-indigo-600 ring-teal-500 bg-white/80 hover:bg-black/50 text-red-500/75'
    )

    assert.deepEqual(
      matches.map((m) => m.found),
      [
        'bg-purple-500',
        'text-slate-400',
        'border-indigo-600',
        'ring-teal-500',
        'bg-white/80',
        'hover:bg-black/50',
        'text-red-500/75',
      ]
    )
  })

  it('rejects arbitrary color literals while allowing non-color arbitrary values', () => {
    const matches = findBannedClassesInString(
      'w-[calc(100vw-2rem)] text-[14px] forced-colors:border-[Highlight] bg-[#fff] hover:bg-[#1d4ed8]/90 text-[rgb(0,0,0)] border-[rgba(0,0,0,0.2)] outline-[hsl(220_90%_56%)] fill-[hsla(0,0%,0%,0.5)] bg-[oklch(0.6_0.15_250)] text-[oklab(0.5_0.1_0.1)] border-[hwb(120_0%_0%)] bg-[color(display-p3_1_0_0)] bg-[color:#000]'
    )

    assert.deepEqual(
      matches.map((m) => m.found),
      [
        'bg-[#fff]',
        'hover:bg-[#1d4ed8]/90',
        'text-[rgb(0,0,0)]',
        'border-[rgba(0,0,0,0.2)]',
        'outline-[hsl(220_90%_56%)]',
        'fill-[hsla(0,0%,0%,0.5)]',
        'bg-[oklch(0.6_0.15_250)]',
        'text-[oklab(0.5_0.1_0.1)]',
        'border-[hwb(120_0%_0%)]',
        'bg-[color(display-p3_1_0_0)]',
        'bg-[color:#000]',
      ]
    )
  })

  it('detects violations in .ts helper modules as well as .tsx components', () => {
    const badTs = `
      export const TOAST_CLASSES = {
        error: 'bg-red-50 text-[#7f1d1d] border-purple-500 bg-white/80',
      }
    `
    const violations = lintTsxSource(badTs, 'components/ui/toast-styles.ts')
    assert.deepEqual(
      violations.map((v) => v.found),
      ['bg-red-50', 'text-[#7f1d1d]', 'border-purple-500', 'bg-white/80']
    )
  })

  it('detects violations in JSX *ClassName props, template literals, twMerge/clsx helpers, and class maps', () => {
    const badTsx = `
      import clsx from 'clsx'
      import { twMerge } from 'tailwind-merge'

      const BUTTON_CLASSES = {
        secondary: 'border-control bg-white text-gray-900',
      }

      export function Demo({ active }: { active: boolean }) {
        const merged = twMerge(
          'rounded',
          active && 'hover:bg-gray-100',
          clsx({ 'border-gray-500': active })
        )
        return (
          <section className={\`p-4 \${active ? 'bg-gray-50' : ''}\`}>
            <Field labelClassName="text-sm text-gray-800" className={merged} />
            <button className={BUTTON_CLASSES.secondary}>Click</button>
          </section>
        )
      }
    `

    const violations = lintTsxSource(badTsx, 'components/Demo.tsx')
    assert.deepEqual(
      violations.map((v) => [v.found, v.replacement]),
      [
        ['bg-white', 'bg-surface-card'],
        ['text-gray-900', 'text-ink-primary'],
        ['hover:bg-gray-100', 'hover:bg-surface-hover'],
        ['border-gray-500', 'border-control'],
        ['bg-gray-50', 'bg-surface-page'],
        ['text-gray-800', 'text-ink-secondary'],
      ]
    )
  })

  it('ignores comments and non-class prose strings', () => {
    const source = `
      // Previously used bg-white and text-gray-900
      export function Notice() {
        const copy = 'bg-white text-gray-900 hover:bg-gray-100 bg-[#fff]'
        return <p className="text-ink-primary">{copy}</p>
      }
    `
    assert.deepEqual(lintTsxSource(source, 'components/Notice.tsx'), [])
  })

  it('detects violations in block-bodied and expression-bodied arrow function class helpers', () => {
    const source = `
      const getPillClasses = (active: boolean) =>
        active ? 'bg-blue-700 text-white' : 'bg-gray-100 text-gray-800'

      const getBannerStyles = (level: string) => {
        const base = 'border border-purple-500'
        if (level === 'error') {
          return \`\${base} bg-red-50 text-red-900\`
        } else {
          return \`\${base} bg-white/80\`
        }
      }
    `
    const violations = lintTsxSource(source, 'components/Banner.tsx')
    assert.deepEqual(
      violations.map((v) => [v.found, v.replacement]),
      [
        ['bg-blue-700', 'bg-accent-solid'],
        ['text-white', 'text-ink-inverse'],
        ['bg-gray-100', 'bg-surface-hover'],
        ['text-gray-800', 'text-ink-secondary'],
        ['border-purple-500', null],
        ['bg-red-50', 'bg-danger-surface'],
        ['text-red-900', 'text-danger-ink'],
        ['bg-white/80', null],
      ]
    )
  })

  it('detects violations in function declarations and function expressions with switch, if/else, try/catch, and return statements', () => {
    const source = `
      function getStatusBadgeClasses(status: string): string {
        switch (status) {
          case 'pending':
            return 'bg-amber-50 text-amber-800'
          case 'completed':
            return 'text-emerald-800 bg-[#ecfdf5]'
          default:
            return 'bg-gray-50 text-gray-600'
        }
      }

      const getCardClassName = function (elevated: boolean) {
        try {
          if (elevated) {
            return 'bg-white border-gray-300'
          }
          return 'bg-slate-100'
        } catch {
          return 'bg-red-100'
        } finally {
          const fallback = 'outline-blue-600'
          void fallback
        }
      }
    `
    const violations = lintTsxSource(source, 'components/StatusBadge.tsx')
    assert.deepEqual(
      violations.map((v) => [v.found, v.replacement]),
      [
        ['bg-amber-50', 'bg-warning-surface'],
        ['text-amber-800', 'text-warning-solid'],
        ['text-emerald-800', 'text-success-ink'],
        ['bg-[#ecfdf5]', null],
        ['bg-gray-50', 'bg-surface-page'],
        ['text-gray-600', 'text-ink-subtle'],
        ['bg-white', 'bg-surface-card'],
        ['border-gray-300', 'border-subtle'],
        ['bg-slate-100', null],
        ['bg-red-100', 'bg-danger-surface-hover'],
        ['outline-blue-600', 'outline-focus-ring'],
      ]
    )
  })

  it('resolves and scans local same-file helper functions invoked from className or twMerge even when their name does not match CLASS_VAR_PATTERN', () => {
    const source = `
      import { twMerge } from 'tailwind-merge'

      function getBadgeTone(status: string) {
        switch (status) {
          case 'warn':
            return 'bg-amber-50 border-amber-700'
          default:
            return 'bg-white/90 text-[#111827]'
        }
      }

      const resolveAccent = (active: boolean) =>
        active ? 'bg-indigo-600 text-white' : 'bg-gray-100'

      export function StatusChip({ status, active }: { status: string; active: boolean }) {
        return (
          <div className={getBadgeTone(status)}>
            <span className={twMerge('px-2', resolveAccent(active))}>Status</span>
          </div>
        )
      }
    `
    const violations = lintTsxSource(source, 'components/StatusChip.tsx')
    assert.deepEqual(
      violations.map((v) => [v.found, v.replacement]),
      [
        ['bg-amber-50', 'bg-warning-surface'],
        ['border-amber-700', 'border-warning-border'],
        ['bg-white/90', null],
        ['text-[#111827]', null],
        ['bg-indigo-600', null],
        ['text-white', 'text-ink-inverse'],
        ['bg-gray-100', 'bg-surface-hover'],
      ]
    )
  })

  it('handles recursive local helper functions without infinite loops', () => {
    const source = `
      function getRecursiveClasses(depth: number): string {
        if (depth <= 0) {
          return 'bg-white'
        }
        return getRecursiveClasses(depth - 1)
      }

      export function Nested() {
        return <div className={getRecursiveClasses(3)} />
      }
    `
    const violations = lintTsxSource(source, 'components/Nested.tsx')
    assert.deepEqual(
      violations.map((v) => [v.found, v.replacement]),
      [['bg-white', 'bg-surface-card']]
    )
  })

  it('ignores non-class helper functions returning prose strings and JSX text children', () => {
    const source = `
      function getDocumentationCopy(topic: string) {
        if (topic === 'cards') {
          return 'Avoid raw bg-white and text-gray-900 utilities in cards.'
        }
        return 'Replace bg-[#fff] and bg-purple-500 with semantic tokens.'
      }

      const formatLegend = () => 'Hover state previously used hover:bg-gray-100'

      export function DocsPanel({ topic }: { topic: string }) {
        return (
          <section className="bg-surface-card text-ink-primary">
            <p>{getDocumentationCopy(topic)}</p>
            <small>{formatLegend()}</small>
          </section>
        )
      }
    `
    assert.deepEqual(lintTsxSource(source, 'components/DocsPanel.tsx'), [])
  })

  it('preserves tailwind-merge override behavior across expanded semantic token utilities', () => {
    assert.equal(
      twMerge('bg-surface-card', 'bg-accent-solid'),
      'bg-accent-solid'
    )
    assert.equal(
      twMerge('hover:bg-surface-hover', 'hover:bg-danger-surface-hover'),
      'hover:bg-danger-surface-hover'
    )
    assert.equal(
      twMerge('text-ink-primary', 'text-danger-ink'),
      'text-danger-ink'
    )
    assert.equal(
      twMerge('text-sm text-ink-secondary', 'text-base text-ink-primary'),
      'text-base text-ink-primary'
    )
    assert.equal(
      twMerge('text-ink-muted', 'text-success-ink'),
      'text-success-ink'
    )
    assert.equal(
      twMerge('border border-control', 'border-danger-border'),
      'border border-danger-border'
    )
    assert.equal(
      twMerge('border border-subtle', 'border-warning-border'),
      'border border-warning-border'
    )
    assert.equal(
      twMerge('border-l-4 border-l-success-border', 'border-l-danger-border'),
      'border-l-4 border-l-danger-border'
    )
    assert.equal(
      twMerge(
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus-ring',
        'focus-visible:outline-danger-border'
      ),
      'focus-visible:outline focus-visible:outline-2 focus-visible:outline-danger-border'
    )
  })

  it('scans both .tsx and .ts files and reports zero violations across frontend/pages and frontend/components', () => {
    const frontendDir = path.resolve(__dirname, '..')
    const files = collectDefaultTsxFiles(frontendDir)
    assert.ok(
      files.length >= 11,
      'expected frontend TS/TSX files to be discovered'
    )
    assert.ok(
      files.some((file) => file.endsWith(path.join('ui', 'use-toast.ts'))),
      'expected .ts helper modules under frontend/components to be scanned'
    )
    const violations = lintTsxFiles(files, frontendDir)
    assert.deepEqual(violations, [])
  })
})
