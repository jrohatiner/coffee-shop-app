export interface ParsedTailwindToken {
  prefix: string
  important: string
  baseToken: string
}

export interface BannedClassMatch {
  found: string
  replacement: string
  baseToken: string
  targetToken: string
  offset: number
}

export interface TsxTokenViolation {
export interface TokenViolation {
  filePath: string
  line: number
  column: number
  found: string
  replacement: string
  message: string
}

export const BANNED_TOKEN_REPLACEMENTS: Readonly<Record<string, string>>

export interface ParsedTailwindToken {
  prefix: string
  important: string
  baseToken: string
}

export const BANNED_TOKEN_REPLACEMENTS: Record<string, string>
export function parseTailwindToken(token: string): ParsedTailwindToken
export function findBannedClassesInString(
  classString: string
): BannedClassMatch[]
export function lintTsxSource(
  sourceText: string,
  filePath?: string
): TsxTokenViolation[]
export function lintTsxFiles(
  filePaths: string[],
  baseDir?: string
): TsxTokenViolation[]
export function collectTsxFiles(targetPath: string): string[]
export function collectDefaultTsxFiles(frontendDir?: string): string[]
export function formatViolation(violation: TsxTokenViolation): string
): TokenViolation[]
export function lintTsxFiles(
  filePaths: string[],
  baseDir?: string
): TokenViolation[]
export function collectTsxFiles(targetPath: string): string[]
export function collectDefaultTsxFiles(frontendDir: string): string[]
export function formatViolation(violation: TokenViolation): string
export function main(argv?: string[]): number
