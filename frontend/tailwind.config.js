module.exports = {
  content: ['./pages/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: {
          page: 'var(--color-surface-page)',
          card: 'var(--color-surface-card)',
          hover: 'var(--color-surface-hover)',
        },
        ink: {
          primary: 'var(--color-ink-primary)',
          secondary: 'var(--color-ink-secondary)',
        },
        status: {
          pending: {
            bg: 'var(--color-status-pending-bg)',
            border: 'var(--color-status-pending-border)',
            text: 'var(--color-status-pending-text)',
          },
          'in-progress': {
            bg: 'var(--color-status-in-progress-bg)',
            border: 'var(--color-status-in-progress-border)',
            text: 'var(--color-status-in-progress-text)',
          },
          completed: {
            bg: 'var(--color-status-completed-bg)',
            border: 'var(--color-status-completed-border)',
            text: 'var(--color-status-completed-text)',
          },
          cancelled: {
            bg: 'var(--color-status-cancelled-bg)',
            border: 'var(--color-status-cancelled-border)',
            text: 'var(--color-status-cancelled-text)',
          },
          neutral: {
            bg: 'var(--color-status-neutral-bg)',
            border: 'var(--color-status-neutral-border)',
            text: 'var(--color-status-neutral-text)',
          },
        },
      },
      borderColor: {
        control: 'var(--color-border-control)',
      },
    },
  },
  plugins: [],
}
