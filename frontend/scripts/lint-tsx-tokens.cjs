/* eslint-disable @typescript-eslint/no-var-requires */
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

/**
 * Known raw Tailwind color utilities mapped to their semantic token replacements
 * defined in frontend/styles/tokens.css and mapped in frontend/tailwind.config.js.
 */
const BANNED_TOKEN_REPLACEMENTS = Object.freeze({
  'bg-gray-50': 'bg-surface-page',
  'bg-white': 'bg-surface-card',
  'bg-gray-100': 'bg-surface-hover',
  'bg-black/30': 'bg-surface-backdrop',
  'text-gray-900': 'text-ink-primary',
  'text-gray-800': 'text-ink-secondary',
  'text-gray-700': 'text-ink-muted',
  'text-gray-600': 'text-ink-subtle',
  'text-gray-500': 'text-ink-disabled',
  'text-white': 'text-ink-inverse',
  'border-gray-500': 'border-control',
  'border-gray-300': 'border-subtle',
  'bg-blue-50': 'bg-accent-surface',
  'bg-blue-700': 'bg-accent-solid',
  'bg-blue-800': 'bg-accent-solid-hover',
  'border-blue-700': 'border-accent-solid',
  'text-blue-600': 'text-accent-ink',
  'text-blue-700': 'text-accent-solid',
  'text-blue-800': 'text-accent-solid-hover',
  'outline-blue-600': 'outline-focus-ring',
  'outline-blue-700': 'outline-focus-ring-strong',
  'outline-blue-900': 'outline-focus-ring-contrast',
  'bg-red-50': 'bg-danger-surface',
  'bg-red-100': 'bg-danger-surface-hover',
  'border-red-700': 'border-danger-border',
  'border-l-red-700': 'border-l-danger-border',
  'outline-red-700': 'outline-danger-border',
  'outline-red-800': 'outline-danger-ink-strong',
  'text-red-900': 'text-danger-ink',
  'text-red-800': 'text-danger-ink-strong',
  'text-red-600': 'text-danger-ink-accent',
  'bg-amber-50': 'bg-warning-surface',
  'border-amber-300': 'border-warning-border-subtle',
  'border-amber-700': 'border-warning-border',
  'bg-amber-800': 'bg-warning-solid',
  'bg-amber-900': 'bg-warning-solid-hover',
  'text-amber-800': 'text-warning-solid',
  'outline-amber-800': 'outline-warning-solid',
  'text-amber-950': 'text-warning-ink',
  'border-l-emerald-700': 'border-l-success-border',
  'text-emerald-800': 'text-success-ink',
})

const ALLOWED_CSS_COLOR_KEYWORDS = new Set([
  'transparent',
  'current',
  'inherit',
])

const COLOR_UTILITY_PATTERN =
  /^(bg|text|border-[trblxyse]|border|outline|ring-offset|ring|divide|from|via|to|fill|stroke|accent|caret|decoration|shadow)-(.+)$/

const RAW_PALETTE_VALUE_PATTERN =
  /^(?:black|white|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+)$/

const ARBITRARY_COLOR_VALUE_PATTERN =
  /^\[(?:color:)?(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|hwb|color)\(.*\))\]$/i

const CLASS_HELPER_NAMES = new Set(['twMerge', 'clsx', 'cn', 'cva', 'cx'])

const CLASS_ATTR_PATTERN = /^(className|.*ClassName)$/
const CLASS_VAR_PATTERN = /(class|classes|className|classNames|styles?)$/i

/**
 * Splits a Tailwind utility token into variant prefix (including trailing `:`),
 * optional `!` important modifier, base utility name, and optional `/opacity` suffix.
 * Colons and slashes inside arbitrary bracket expressions (e.g. `[&_a:hover]:bg-white`
 * or `bg-[rgb(0_0_0/30%)]`) are preserved inside their respective segments.
 */
function parseTailwindToken(token) {
  let bracketDepth = 0
  let lastTopLevelColon = -1

  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]
    if (ch === '[') {
      bracketDepth += 1
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1
    } else if (ch === ':' && bracketDepth === 0) {
      lastTopLevelColon = i
    }
  }

  const prefix =
    lastTopLevelColon >= 0 ? token.slice(0, lastTopLevelColon + 1) : ''
  const remainder =
    lastTopLevelColon >= 0 ? token.slice(lastTopLevelColon + 1) : token
  const important = remainder.startsWith('!') ? '!' : ''
  const utilityWithOpacity = important ? remainder.slice(1) : remainder

  bracketDepth = 0
  let lastTopLevelSlash = -1
  for (let i = 0; i < utilityWithOpacity.length; i += 1) {
    const ch = utilityWithOpacity[i]
    if (ch === '[') {
      bracketDepth += 1
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1
    } else if (ch === '/' && bracketDepth === 0) {
      lastTopLevelSlash = i
    }
  }

  const baseToken =
    lastTopLevelSlash >= 0
      ? utilityWithOpacity.slice(0, lastTopLevelSlash)
      : utilityWithOpacity
  const opacity =
    lastTopLevelSlash >= 0 ? utilityWithOpacity.slice(lastTopLevelSlash) : ''

  return { prefix, important, baseToken, opacity }
}

function classifyRawColorToken(found) {
  const { prefix, important, baseToken, opacity } = parseTailwindToken(found)
  const tokenWithOpacity = `${baseToken}${opacity}`

  const exactReplacement =
    BANNED_TOKEN_REPLACEMENTS[tokenWithOpacity] ||
    (!opacity ? BANNED_TOKEN_REPLACEMENTS[baseToken] : null)

  if (exactReplacement) {
    return {
      found,
      replacement: `${prefix}${important}${exactReplacement}`,
      baseToken: tokenWithOpacity,
      targetToken: exactReplacement,
      reason: 'mapped-raw-color',
    }
  }

  const utilityMatch = COLOR_UTILITY_PATTERN.exec(baseToken)
  if (!utilityMatch) {
    return null
  }

  const colorValue = utilityMatch[2]
  if (ALLOWED_CSS_COLOR_KEYWORDS.has(colorValue)) {
    return null
  }

  if (RAW_PALETTE_VALUE_PATTERN.test(colorValue)) {
    return {
      found,
      replacement: null,
      baseToken: tokenWithOpacity,
      targetToken: null,
      reason: opacity ? 'opacity-raw-palette' : 'raw-palette',
    }
  }

  if (ARBITRARY_COLOR_VALUE_PATTERN.test(colorValue)) {
    return {
      found,
      replacement: null,
      baseToken: tokenWithOpacity,
      targetToken: null,
      reason: 'arbitrary-color',
    }
  }

  return null
}

function findBannedClassesInString(classString) {
  const matches = []
  const tokenRegex = /\S+/g
  let match

  while ((match = tokenRegex.exec(classString)) !== null) {
    const found = match[0]
    const classified = classifyRawColorToken(found)
    if (classified) {
      matches.push({
        ...classified,
        offset: match.index,
      })
    }
  }

  return matches
}

function getCalleeName(expression) {
  if (ts.isIdentifier(expression)) {
    return expression.text
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text
  }
  return null
}

function lintTsxSource(sourceText, filePath = '<input>.tsx') {
  const scriptKind = filePath.endsWith('.ts')
    ? ts.ScriptKind.TS
    : ts.ScriptKind.TSX
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  )

  const violations = []
  const seenKeys = new Set()
  const visitedFunctions = new Set()

  function unwrapExpression(node) {
    let current = node
    while (current) {
      if (
        ts.isParenthesizedExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isNonNullExpression(current)
      ) {
        current = current.expression
      } else {
        break
      }
    }
    return current
  }

  function resolveLocalFunction(identifierName, fromNode) {
    let scope = fromNode ? fromNode.parent : null
    while (scope) {
      if (
        ts.isBlock(scope) ||
        ts.isSourceFile(scope) ||
        ts.isModuleBlock(scope) ||
        ts.isCaseClause(scope) ||
        ts.isDefaultClause(scope)
      ) {
        for (const stmt of scope.statements) {
          if (
            ts.isFunctionDeclaration(stmt) &&
            stmt.name &&
            stmt.name.text === identifierName &&
            stmt.body
          ) {
            return stmt
          }
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (
                ts.isIdentifier(decl.name) &&
                decl.name.text === identifierName &&
                decl.initializer
              ) {
                const init = unwrapExpression(decl.initializer)
                if (
                  init &&
                  (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
                ) {
                  return init
                }
              }
            }
          }
        }
      }
      scope = scope.parent
    }
    return null
  }

  function reportFromLiteral(node, text, contentOffset) {
    const matches = findBannedClassesInString(text)
    if (matches.length === 0) return

    const baseStart = node.getStart(sourceFile) + contentOffset
    for (const match of matches) {
      const pos = baseStart + match.offset
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos)
      const lineNum = line + 1
      const colNum = character + 1
      const dedupeKey = `${lineNum}:${colNum}:${match.found}`
      if (seenKeys.has(dedupeKey)) continue
      seenKeys.add(dedupeKey)

      const message = match.replacement
        ? `Raw Tailwind color utility "${match.found}" is disallowed; use "${match.replacement}" instead.`
        : match.reason === 'arbitrary-color'
          ? `Arbitrary color utility "${match.found}" is disallowed; define and use a semantic color token in frontend/styles/tokens.css and frontend/tailwind.config.js instead.`
          : `Raw Tailwind palette color utility "${match.found}" is disallowed; use a semantic color token defined in frontend/styles/tokens.css and frontend/tailwind.config.js instead.`

      violations.push({
        filePath,
        line: lineNum,
        column: colNum,
        found: match.found,
        replacement: match.replacement,
        message,
      })
    }
  }

  function scanClassStatement(stmt, options) {
    if (!stmt) return

    if (ts.isBlock(stmt)) {
      for (const child of stmt.statements) {
        scanClassStatement(child, options)
      }
      return
    }

    if (ts.isReturnStatement(stmt)) {
      if (stmt.expression) {
        scanClassExpression(stmt.expression, options)
      }
      return
    }

    if (ts.isSwitchStatement(stmt)) {
      for (const clause of stmt.caseBlock.clauses) {
        for (const child of clause.statements) {
          scanClassStatement(child, options)
        }
      }
      return
    }

    if (ts.isIfStatement(stmt)) {
      scanClassStatement(stmt.thenStatement, options)
      if (stmt.elseStatement) {
        scanClassStatement(stmt.elseStatement, options)
      }
      return
    }

    if (ts.isTryStatement(stmt)) {
      scanClassStatement(stmt.tryBlock, options)
      if (stmt.catchClause) {
        scanClassStatement(stmt.catchClause.block, options)
      }
      if (stmt.finallyBlock) {
        scanClassStatement(stmt.finallyBlock, options)
      }
      return
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (decl.initializer) {
          scanClassExpression(decl.initializer, options)
        }
      }
      return
    }

    if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      (stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
        stmt.expression.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)
    ) {
      scanClassExpression(stmt.expression.right, options)
    }
  }

  function scanFunctionLike(fnNode, options = {}) {
    if (!fnNode || !fnNode.body) return
    if (visitedFunctions.has(fnNode)) return
    visitedFunctions.add(fnNode)

    if (ts.isBlock(fnNode.body)) {
      scanClassStatement(fnNode.body, options)
    } else {
      scanClassExpression(fnNode.body, options)
    }
  }

  function scanClassExpression(node, { scanObjectKeys = false } = {}) {
    if (!node) return

    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node)
    ) {
      scanFunctionLike(node, { scanObjectKeys })
      return
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      // +1 skips the opening quote or backtick
      reportFromLiteral(node, node.text, 1)
      return
    }

    if (ts.isTemplateExpression(node)) {
      // TemplateHead starts with `
      reportFromLiteral(node.head, node.head.text, 1)
      for (const span of node.templateSpans) {
        scanClassExpression(span.expression, { scanObjectKeys })
        // TemplateMiddle and TemplateTail start with }
        reportFromLiteral(span.literal, span.literal.text, 1)
      }
      return
    }

    if (ts.isJsxExpression(node)) {
      if (node.expression) {
        scanClassExpression(node.expression, { scanObjectKeys })
      }
      return
    }

    if (ts.isParenthesizedExpression(node)) {
      scanClassExpression(node.expression, { scanObjectKeys })
      return
    }

    if (ts.isConditionalExpression(node)) {
      scanClassExpression(node.whenTrue, { scanObjectKeys })
      scanClassExpression(node.whenFalse, { scanObjectKeys })
      return
    }

    if (ts.isBinaryExpression(node)) {
      scanClassExpression(node.left, { scanObjectKeys })
      scanClassExpression(node.right, { scanObjectKeys })
      return
    }

    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        scanClassExpression(element, { scanObjectKeys })
      }
      return
    }

    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          if (
            scanObjectKeys &&
            (ts.isStringLiteral(prop.name) ||
              ts.isNoSubstitutionTemplateLiteral(prop.name))
          ) {
            reportFromLiteral(prop.name, prop.name.text, 1)
          }
          scanClassExpression(prop.initializer, { scanObjectKeys })
        } else if (ts.isSpreadAssignment(prop)) {
          scanClassExpression(prop.expression, { scanObjectKeys })
        } else if (ts.isMethodDeclaration(prop)) {
          scanFunctionLike(prop, { scanObjectKeys })
        }
      }
      return
    }

    if (ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression)
      const isHelper = callee !== null && CLASS_HELPER_NAMES.has(callee)
      if (ts.isIdentifier(node.expression) && !isHelper) {
        const localFn = resolveLocalFunction(node.expression.text, node)
        if (localFn) {
          scanFunctionLike(localFn, { scanObjectKeys })
        }
      }
      for (const arg of node.arguments) {
        scanClassExpression(arg, {
          scanObjectKeys: scanObjectKeys || isHelper,
        })
      }
      return
    }

    if (
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      scanClassExpression(node.expression, { scanObjectKeys })
    }
  }

  function visit(node) {
    if (ts.isJsxAttribute(node)) {
      const attrName = ts.isIdentifier(node.name) ? node.name.text : ''
      if (CLASS_ATTR_PATTERN.test(attrName) && node.initializer) {
        scanClassExpression(node.initializer)
      }
    } else if (ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression)
      if (callee !== null && CLASS_HELPER_NAMES.has(callee)) {
        for (const arg of node.arguments) {
          scanClassExpression(arg, { scanObjectKeys: true })
        }
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      CLASS_VAR_PATTERN.test(node.name.text) &&
      node.initializer
    ) {
      scanClassExpression(node.initializer)
    } else if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      CLASS_VAR_PATTERN.test(node.name.text)
    ) {
      scanFunctionLike(node)
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

function isLintableSourceFile(filePath) {
  return (
    (filePath.endsWith('.tsx') || filePath.endsWith('.ts')) &&
    !filePath.endsWith('.d.ts')
  )
}

function collectTsxFiles(targetPath) {
  const results = []
  if (!fs.existsSync(targetPath)) {
    return results
  }

  const stat = fs.statSync(targetPath)
  if (stat.isFile()) {
    if (isLintableSourceFile(targetPath)) {
      results.push(targetPath)
    }
    return results
  }

  if (stat.isDirectory()) {
    const entries = fs.readdirSync(targetPath, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const fullPath = path.join(targetPath, entry.name)
      if (entry.isDirectory()) {
        results.push(...collectTsxFiles(fullPath))
      } else if (entry.isFile() && isLintableSourceFile(entry.name)) {
        results.push(fullPath)
      }
    }
  }

  return results
}

function collectDefaultTsxFiles(frontendDir = path.resolve(__dirname, '..')) {
  return [
    ...collectTsxFiles(path.join(frontendDir, 'pages')),
    ...collectTsxFiles(path.join(frontendDir, 'components')),
  ]
}

function lintTsxFiles(filePaths, baseDir = path.resolve(__dirname, '..')) {
  const allViolations = []
  for (const filePath of filePaths) {
    const absPath = path.resolve(filePath)
    const displayPath = path.relative(baseDir, absPath) || absPath
    const sourceText = fs.readFileSync(absPath, 'utf8')
    allViolations.push(...lintTsxSource(sourceText, displayPath))
  }
  return allViolations
}

function formatViolation(violation) {
  return `${violation.filePath}:${violation.line}:${violation.column}  Error: ${violation.message}`
}

function main(argv = process.argv.slice(2)) {
  const frontendDir = path.resolve(__dirname, '..')
  const files =
    argv.length > 0
      ? argv.flatMap((arg) => collectTsxFiles(path.resolve(process.cwd(), arg)))
      : collectDefaultTsxFiles(frontendDir)

  const violations = lintTsxFiles(files, frontendDir)
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(formatViolation(violation))
    }
    console.error(
      `\nFound ${violations.length} raw color token violation${violations.length === 1 ? '' : 's'} across ${files.length} TS/TSX file${files.length === 1 ? '' : 's'}.`
    )
    return 1
  }

  console.log(
    `TS/TSX token lint passed: 0 raw color violations found across ${files.length} TS/TSX files.`
  )
  return 0
}

if (require.main === module) {
  process.exit(main())
}

module.exports = {
  BANNED_TOKEN_REPLACEMENTS,
  parseTailwindToken,
  findBannedClassesInString,
  lintTsxSource,
  lintTsxFiles,
  collectTsxFiles,
  collectDefaultTsxFiles,
  formatViolation,
  main,
}
