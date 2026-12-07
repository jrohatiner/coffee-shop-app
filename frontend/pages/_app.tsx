'use client'
import '../styles/globals.css'
import type { NextPage } from 'next'
import type { AppProps } from 'next/app'
import Head from 'next/head'
import { Toaster } from '../components/ui/toaster'
import Navbar from '../components/Navbar'
import ErrorBoundary from '../components/ErrorBoundary'
import { AuthProvider, useAuthUser } from '../hooks/useAuth'
import { SocketProvider } from '../hooks/useSocket'
import { useRouter } from 'next/router'

export { ErrorBoundary }

export type PageWithTitle<P = object, IP = P> = NextPage<P, IP> & {
  pageTitle?: string
}

type AppPropsWithTitle = AppProps & {
  Component: PageWithTitle
}

export const ROUTE_TITLES: Record<string, string> = {
  '/': 'Coffee Shop POS',
  '/login': 'Login - Coffee Shop POS',
  '/dashboard': 'Dashboard - Coffee Shop POS',
  '/orders': 'Orders - Coffee Shop POS',
  '/inventory': 'Inventory - Coffee Shop POS',
  '/reports': 'Sales Reports - Coffee Shop POS',
  '/users': 'User Management - Coffee Shop POS',
}

function AppShell({ Component, pageProps }: AppPropsWithTitle) {
  const router = useRouter()
  const user = useAuthUser()
  const hideNav = router.pathname === '/login' || !user
  const pageTitle =
    Component.pageTitle || ROUTE_TITLES[router.pathname] || 'Coffee Shop POS'
  const routeResetKey = `${router?.pathname ?? ''}::${router?.asPath ?? ''}`

  return (
    <>
      <Head>
        <title>{pageTitle}</title>
      </Head>
      {!hideNav && (
        <a
          href="#main-content"
          onClick={() => document.getElementById('main-content')?.focus()}
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:max-w-[calc(100vw-2rem)] focus:whitespace-normal focus:break-words focus:rounded focus:bg-blue-700 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white focus:shadow-md focus:outline-none focus:ring-2 focus:ring-blue-900 focus:ring-offset-2"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-blue-700 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white focus:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-900"
        >
          Skip to main content
        </a>
      )}
      {!hideNav && <Navbar />}
      <main
        id="main-content"
        tabIndex={-1}
        className={hideNav ? '' : 'px-4 py-6 sm:p-6'}
      >
        <ErrorBoundary resetKey={routeResetKey}>
          <Component {...pageProps} />
        </ErrorBoundary>
      </main>
      <Toaster />
    </>
  )
}

export default function App(props: AppPropsWithTitle) {
  return (
    <AuthProvider>
      <SocketProvider>
        <AppShell {...props} />
      </SocketProvider>
    </AuthProvider>
  )
}
