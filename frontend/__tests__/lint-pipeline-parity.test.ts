import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

interface PackageJsonShape {
  scripts: Record<string, string>
}

const repoRoot = path.resolve(__dirname, '../..')
const frontendRoot = path.resolve(__dirname, '..')

function readText(relativeToRepoRoot: string): string {
  return fs.readFileSync(path.join(repoRoot, relativeToRepoRoot), 'utf8')
}

function loadFrontendScripts(): Record<string, string> {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(frontendRoot, 'package.json'), 'utf8')
  ) as PackageJsonShape
  return pkg.scripts
}

/**
 * Recursively expands all `npm run <script>` invocations found in a shell
 * command string into the underlying leaf commands defined in package.json.
 */
function expandNpmRunCommands(
  commandText: string,
  scripts: Record<string, string>,
  seen: ReadonlySet<string> = new Set()
): string[] {
  const matches = Array.from(
    commandText.matchAll(/\bnpm run ([a-zA-Z0-9:_-]+)/g)
  )
  if (matches.length === 0) {
    return [commandText]
  }

  const expanded: string[] = []
  for (const match of matches) {
    const scriptName = match[1]
    assert.ok(
      !seen.has(scriptName),
      `Detected recursive npm script cycle involving "${scriptName}"`
    )
    const scriptBody = scripts[scriptName]
    assert.ok(
      typeof scriptBody === 'string',
      `Unknown frontend npm script "${scriptName}"`
    )
    const nextSeen = new Set(seen)
    nextSeen.add(scriptName)
    expanded.push(...expandNpmRunCommands(scriptBody, scripts, nextSeen))
  }
  return expanded
}

function countOccurrences(commands: string[], pattern: RegExp): number {
  return commands.filter((cmd) => pattern.test(cmd)).length
}

function extractYamlSection(
  yamlText: string,
  startMarker: string,
  endMarker?: string
): string {
  const startIndex = yamlText.indexOf(startMarker)
  assert.notEqual(
    startIndex,
    -1,
    `Expected marker "${startMarker}" to exist in YAML`
  )
  const endIndex = endMarker
    ? yamlText.indexOf(endMarker, startIndex + startMarker.length)
    : -1
  return endIndex === -1
    ? yamlText.slice(startIndex)
    : yamlText.slice(startIndex, endIndex)
}

describe('frontend lint script unification and pipeline parity', () => {
  it('defines single-purpose lint scripts and one shared lint:all entry point in package.json', () => {
    const scripts = loadFrontendScripts()

    assert.equal(scripts.lint, 'next lint --max-warnings 0')
    assert.equal(
      scripts['lint:css'],
      'stylelint "**/*.css" --ignore-path .prettierignore'
    )
    assert.equal(scripts['lint:tokens'], 'node scripts/lint-tsx-tokens.cjs')
    assert.equal(
      scripts['lint:all'],
      'npm run lint && npm run lint:css && npm run lint:tokens'
    )
    assert.equal(
      scripts.check,
      'npm run typecheck && npm run lint:all && npm run format:check && npm run test:unit'
    )
  })

  it('invokes ESLint, Stylelint, lint:tokens, and format:check once in frontend/cloudbuild.yaml before build and deploy', () => {
    const scripts = loadFrontendScripts()
    const cloudbuild = readText('frontend/cloudbuild.yaml')
    const buildSection = extractYamlSection(
      cloudbuild,
      "- id: 'build-static-export'",
      "- id: 'deploy-firebase-hosting'"
    )

    assert.ok(
      buildSection.includes('npm run check'),
      'frontend/cloudbuild.yaml must invoke npm run check'
    )
    assert.ok(
      buildSection.indexOf('npm run check') <
        buildSection.indexOf('npm run build'),
      'frontend/cloudbuild.yaml must run npm run check before npm run build'
    )

    const leafCommands = expandNpmRunCommands(buildSection, scripts)
    assert.equal(countOccurrences(leafCommands, /\bnext lint\b/), 1)
    assert.equal(countOccurrences(leafCommands, /\bstylelint\b/), 1)
    assert.equal(
      countOccurrences(leafCommands, /scripts\/lint-tsx-tokens\.cjs/),
      1
    )
    assert.equal(countOccurrences(leafCommands, /\bprettier --check\b/), 1)
  })

  it('invokes ESLint, Stylelint, lint:tokens, and format:check once in .github/workflows/ci.yml', () => {
    const scripts = loadFrontendScripts()
    const ciWorkflow = readText('.github/workflows/ci.yml')
    const frontendJob = extractYamlSection(
      ciWorkflow,
      '  frontend-checks-and-unit-tests:',
      '  frontend-e2e:'
    )

    const leafCommands = expandNpmRunCommands(frontendJob, scripts)
    assert.equal(countOccurrences(leafCommands, /\bnext lint\b/), 1)
    assert.equal(countOccurrences(leafCommands, /\bstylelint\b/), 1)
    assert.equal(
      countOccurrences(leafCommands, /scripts\/lint-tsx-tokens\.cjs/),
      1
    )
    assert.equal(countOccurrences(leafCommands, /\bprettier --check\b/), 1)
  })

  it('invokes ESLint, Stylelint, lint:tokens, and format:check once in .github/workflows/deploy-frontend.yml', () => {
    const scripts = loadFrontendScripts()
    const deployWorkflow = readText('.github/workflows/deploy-frontend.yml')
    const verifyJob = extractYamlSection(
      deployWorkflow,
      '  verify:',
      '  deploy:'
    )
    assert.ok(
      verifyJob.includes('npm run check'),
      '.github/workflows/deploy-frontend.yml verify job must invoke npm run check'
    )

    const jobsSection = extractYamlSection(deployWorkflow, 'jobs:')
    const leafCommands = expandNpmRunCommands(jobsSection, scripts)
    assert.equal(countOccurrences(leafCommands, /\bnext lint\b/), 1)
    assert.equal(countOccurrences(leafCommands, /\bstylelint\b/), 1)
    assert.equal(
      countOccurrences(leafCommands, /scripts\/lint-tsx-tokens\.cjs/),
      1
    )
    assert.equal(countOccurrences(leafCommands, /\bprettier --check\b/), 1)
  })

  it('detects duplicate Stylelint runs when a lint:css job is placed before verify', () => {
    const scripts = loadFrontendScripts()
    const duplicateWorkflowFixture = `
name: Deploy Frontend
jobs:
  verify-css:
    runs-on: ubuntu-latest
    steps:
      - run: npm run lint:css
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: npm run check
      - run: npm run build
  deploy:
    needs: [verify, verify-css]
    runs-on: ubuntu-latest
    steps:
      - run: echo deploy
`
    const jobsSection = extractYamlSection(duplicateWorkflowFixture, 'jobs:')
    const leafCommands = expandNpmRunCommands(jobsSection, scripts)

    assert.equal(countOccurrences(leafCommands, /\bstylelint\b/), 2)
    assert.equal(countOccurrences(leafCommands, /\bnext lint\b/), 1)
    assert.equal(
      countOccurrences(leafCommands, /scripts\/lint-tsx-tokens\.cjs/),
      1
    )
    assert.equal(countOccurrences(leafCommands, /\bprettier --check\b/), 1)
  })
})
