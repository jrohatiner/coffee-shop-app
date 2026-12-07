/** @type {import('jest').Config} */
const customJestConfig = {
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.{ts,tsx,js,jsx}'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/$1',
  },
  modulePathIgnorePatterns: ['<rootDir>/.next/'],
}

module.exports = async () => {
  const { default: nextJest } = await import('next/jest.js')
  const createJestConfig = nextJest({
    dir: './',
  })
  return createJestConfig(customJestConfig)()
}
