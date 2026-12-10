export type NumericValidationResult =
  | { valid: true; value: number; error?: undefined }
  | { valid: false; value?: undefined; error: string }

const DECIMAL_PATTERN = /^[+-]?(\d+(\.\d+)?|\.\d+)$/
const INTEGER_PATTERN = /^[+-]?\d+$/

export function validatePrice(raw: string): NumericValidationResult {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return { valid: false, error: 'Price is required.' }
  }
  if (!DECIMAL_PATTERN.test(trimmed)) {
    return { valid: false, error: 'Enter a valid non-negative price.' }
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) {
    return { valid: false, error: 'Enter a valid non-negative price.' }
  }
  if (value < 0) {
    return { valid: false, error: 'Price must be 0 or greater.' }
  }
  return { valid: true, value }
}

export function validateStock(raw: string): NumericValidationResult {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return { valid: false, error: 'Stock is required.' }
  }
  if (!INTEGER_PATTERN.test(trimmed)) {
    return { valid: false, error: 'Stock must be a non-negative whole number.' }
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value)) {
    return { valid: false, error: 'Stock must be a non-negative whole number.' }
  }
  if (value < 0) {
    return { valid: false, error: 'Stock must be 0 or greater.' }
  }
  return { valid: true, value }
}
