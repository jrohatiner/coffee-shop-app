import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { twMerge } from 'tailwind-merge'

interface TokenMatch {
  found: string
  replacement: string
  baseToken: string
  targetToken: string
  offset: number
}

interface TokenViolation {
  filePath: string
  line: number
  column: number
  found: string
  replacement: string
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

describe('TSX utility class token lint guard', () => {
  it('passes valid semantic token utilities and leaves non-duplicate neutral utilities intact', () => {
    const validTsx = `
      import { twMerge } from 'tailwind-merge'

      const VARIANT_CLASSES = {
        primary: 'border-blue-700 bg-blue-700 text-white hover:bg-blue-800',
        secondary:
          'border-control bg-surface-card text-ink-primary hover:bg-surface-hover',
      }

      export function SampleCard({ active }: { active: boolean }) {
        return (
          <dialog className="bg-transparent backdrop:bg-black/30">
            <div
              className={twMerge(
                'bg-surface-page text-ink-secondary border border-control bg-white/80',
                active && 'bg-surface-hover',
                VARIANT_CLASSES.secondary
              )}
            >
              <p className="text-gray-700">Helper copy mentions bg-white in prose</p>
              <span className="text-gray-600">Muted caption</span>
            </div>
          </dialog>
        )
      }
    `

    const violations = lintTsxSource(validTsx, 'components/SampleCard.tsx')
    assert.deepEqual(violations, [])
  })

  it('rejects all 6 exact :root token duplicates with actionable replacement diagnostics', () => {
    for (const [rawToken, semanticToken] of Object.entries(
      BANNED_TOKEN_REPLACEMENTS
    )) {
      const source = `export const Box = () => <div className="p-2 ${rawToken}" />`
      const violations = lintTsxSource(source, 'components/Box.tsx')

      assert.equal(violations.length, 1, `expected 1 violation for ${rawToken}`)
      assert.equal(violations[0].found, rawToken)
      assert.equal(violations[0].replacement, semanticToken)
      assert.match(violations[0].message, new RegExp(rawToken))
      assert.match(violations[0].message, new RegExp(semanticToken))
      assert.match(
        formatViolation(violations[0]),
        new RegExp(`components/Box\\.tsx:1:\\d+\\s+Error:.*${semanticToken}`)
      )
    }
  })

  it('rejects responsive, state, arbitrary, and important variants while preserving prefixes', () => {
    const matches = findBannedClassesInString(
      'hover:bg-gray-100 sm:hover:bg-white focus-visible:border-gray-500 !text-gray-900 [&>span]:text-gray-800 md:bg-gray-50'
    )

    assert.deepEqual(
      matches.map((m: { found: string; replacement: string }) => [
        m.found,
        m.replacement,
      ]),
      [
        ['hover:bg-gray-100', 'hover:bg-surface-hover'],
        ['sm:hover:bg-white', 'sm:hover:bg-surface-card'],
        ['focus-visible:border-gray-500', 'focus-visible:border-control'],
        ['!text-gray-900', '!text-ink-primary'],
        ['[&>span]:text-gray-800', '[&>span]:text-ink-secondary'],
        ['md:bg-gray-50', 'md:bg-surface-page'],
      ]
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
      violations.map((v: { found: string; replacement: string }) => [
        v.found,
        v.replacement,
      ]),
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
        const copy = 'bg-white text-gray-900 hover:bg-gray-100'
        return <p className="text-ink-primary">{copy}</p>
      }
    `
    assert.deepEqual(lintTsxSource(source, 'components/Notice.tsx'), [])
  })

  it('preserves tailwind-merge override behavior with migrated semantic utilities', () => {
    assert.equal(twMerge('bg-surface-card', 'bg-blue-700'), 'bg-blue-700')
    assert.equal(
      twMerge('hover:bg-surface-hover', 'hover:bg-red-100'),
      'hover:bg-red-100'
    )
    assert.equal(twMerge('text-ink-primary', 'text-red-900'), 'text-red-900')
    assert.equal(
      twMerge('text-sm text-ink-secondary', 'text-base text-ink-primary'),
      'text-base text-ink-primary'
    )
    assert.equal(
      twMerge('border border-control', 'border-red-700'),
      'border border-red-700'
    )
  })

  it('reports zero violations across frontend/pages and frontend/components', () => {
    const frontendDir = path.resolve(__dirname, '..')
    const files = collectDefaultTsxFiles(frontendDir)
    assert.ok(
      files.length >= 11,
      'expected frontend TSX files to be discovered'
    )
    const violations = lintTsxFiles(files, frontendDir)
    assert.deepEqual(violations, [])
  })
})
