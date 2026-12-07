// eslint-disable-next-line @typescript-eslint/no-var-requires
const browserslist = require('browserslist')

// Next.js 14.1.0 bundles an older browserslist that predates the
// "baseline widely available" query; point it at the installed browserslist.
const nextBrowserslistPath = require.resolve('next/dist/compiled/browserslist')
require.cache[nextBrowserslistPath] = {
  id: nextBrowserslistPath,
  filename: nextBrowserslistPath,
  loaded: true,
  exports: browserslist,
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'export',
  images: {
    unoptimized: true,
  },
  eslint: {
    dirs: ['.'],
  },
}

module.exports = nextConfig
