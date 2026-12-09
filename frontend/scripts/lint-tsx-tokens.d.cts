export interface TokenMatch {
  found: string
  replacement: string
  baseToken: string
  targetToken: string
  offset: number
}

export interface TokenViolation {
  filePath: string
  line: number
  column: number
  found: string
  replacement: string
  message: string
}

export const BANNED_TOKEN_REPLACEMENTS: Readonly<Record<string, string>>

export function parseTailwindToken(token: string): {
  prefix: string
  important: string
  baseToken: string
}

export function findBannedClassesInString(classString: string): TokenMatch[]

export function lintTsxSource(
  sourceText: string,
  filePath?: string
): TokenViolation[]

export function lintTsxFiles(
  files: string[],
  baseDir?: string
): TokenViolation[]

export function collectTsxFiles(rootDir: string): string[]

export function collectDefaultTsxFiles(baseDir?: string): string[]

export function formatViolation(violation: TokenViolation): string

export function main(argv?: string[]): number
