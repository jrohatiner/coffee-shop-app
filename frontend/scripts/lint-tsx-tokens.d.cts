export interface BannedClassMatch {
  found: string
  replacement: string
  baseToken: string
  targetToken: string
  offset: number
}

export interface TokenLintViolation {
  filePath: string
  line: number
  column: number
  found: string
  replacement: string
  message: string
}

export interface ParsedTailwindToken {
  prefix: string
  important: string
  baseToken: string
}

export const BANNED_TOKEN_REPLACEMENTS: Readonly<Record<string, string>>

export function parseTailwindToken(token: string): ParsedTailwindToken
export function findBannedClassesInString(
  classString: string
): BannedClassMatch[]
export function lintTsxSource(
  sourceText: string,
  filePath?: string
): TokenLintViolation[]
export function lintTsxFiles(
  filePaths: string[],
  baseDir?: string
): TokenLintViolation[]
export function collectTsxFiles(targetPath: string): string[]
export function collectDefaultTsxFiles(frontendDir?: string): string[]
export function formatViolation(violation: TokenLintViolation): string
export function main(argv?: string[]): number
