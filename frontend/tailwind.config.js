module.exports = {
  content: ['./pages/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: {
          page: 'var(--color-surface-page)',
          card: 'var(--color-surface-card)',
          hover: 'var(--color-surface-hover)',
          backdrop: 'var(--color-surface-backdrop)',
        },
        ink: {
          primary: 'var(--color-ink-primary)',
          secondary: 'var(--color-ink-secondary)',
          muted: 'var(--color-ink-muted)',
          subtle: 'var(--color-ink-subtle)',
          disabled: 'var(--color-ink-disabled)',
          inverse: 'var(--color-ink-inverse)',
        },
        accent: {
          surface: 'var(--color-accent-surface)',
          solid: 'var(--color-accent-solid)',
          'solid-hover': 'var(--color-accent-solid-hover)',
          ink: 'var(--color-accent-ink)',
        },
        'focus-ring': {
          DEFAULT: 'var(--color-focus-ring)',
          strong: 'var(--color-focus-ring-strong)',
          contrast: 'var(--color-focus-ring-contrast)',
        },
        danger: {
          surface: 'var(--color-danger-surface)',
          'surface-hover': 'var(--color-danger-surface-hover)',
          border: 'var(--color-danger-border)',
          ink: 'var(--color-danger-ink)',
          'ink-strong': 'var(--color-danger-ink-strong)',
          'ink-accent': 'var(--color-danger-ink-accent)',
        },
        warning: {
          surface: 'var(--color-warning-surface)',
          'border-subtle': 'var(--color-warning-border-subtle)',
          border: 'var(--color-warning-border)',
          solid: 'var(--color-warning-solid)',
          'solid-hover': 'var(--color-warning-solid-hover)',
          ink: 'var(--color-warning-ink)',
        },
        success: {
          border: 'var(--color-success-border)',
          ink: 'var(--color-success-ink)',
        },
      },
      borderColor: {
        control: 'var(--color-border-control)',
        subtle: 'var(--color-border-subtle)',
      },
    },
  },
  plugins: [],
}
