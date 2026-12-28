/**
 * Wraps a CSS custom property color token with CSS color-mix() and Tailwind's
 * `<alpha-value>` placeholder so Tailwind v3 generates opacity-modified
 * utilities (e.g. `hover:bg-surface-hover/60`, `text-ink-primary/80`) while
 * keeping `styles/tokens.css` as the single source of truth.
 *
 * Note: Arbitrary percentage opacity modifiers such as `/[50%]` are unsupported
 * because `calc(50% * 100%)` is invalid CSS. Use standard Tailwind numeric
 * scales (e.g. `/60`) or decimal arbitrary values (e.g. `/[0.6]`) instead.
 *
 * @param {string} cssVar - CSS custom property name (e.g. '--color-surface-hover')
 * @returns {string}
 */
function withAlpha(cssVar) {
  return `color-mix(in srgb, var(${cssVar}) calc(<alpha-value> * 100%), transparent)`
}

module.exports = {
  content: ['./pages/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: {
          page: withAlpha('--color-surface-page'),
          card: withAlpha('--color-surface-card'),
          hover: withAlpha('--color-surface-hover'),
          backdrop: withAlpha('--color-surface-backdrop'),
        },
        ink: {
          primary: withAlpha('--color-ink-primary'),
          secondary: withAlpha('--color-ink-secondary'),
          muted: withAlpha('--color-ink-muted'),
          subtle: withAlpha('--color-ink-subtle'),
          disabled: withAlpha('--color-ink-disabled'),
          inverse: withAlpha('--color-ink-inverse'),
        },
        accent: {
          surface: withAlpha('--color-accent-surface'),
          solid: withAlpha('--color-accent-solid'),
          'solid-hover': withAlpha('--color-accent-solid-hover'),
          ink: withAlpha('--color-accent-ink'),
        },
        'focus-ring': {
          DEFAULT: withAlpha('--color-focus-ring'),
          strong: withAlpha('--color-focus-ring-strong'),
          contrast: withAlpha('--color-focus-ring-contrast'),
        },
        danger: {
          surface: withAlpha('--color-danger-surface'),
          'surface-hover': withAlpha('--color-danger-surface-hover'),
          border: withAlpha('--color-danger-border'),
          ink: withAlpha('--color-danger-ink'),
          'ink-strong': withAlpha('--color-danger-ink-strong'),
          'ink-accent': withAlpha('--color-danger-ink-accent'),
        },
        warning: {
          surface: withAlpha('--color-warning-surface'),
          'border-subtle': withAlpha('--color-warning-border-subtle'),
          border: withAlpha('--color-warning-border'),
          solid: withAlpha('--color-warning-solid'),
          'solid-hover': withAlpha('--color-warning-solid-hover'),
          ink: withAlpha('--color-warning-ink'),
        },
        success: {
          border: withAlpha('--color-success-border'),
          ink: withAlpha('--color-success-ink'),
        },
        status: {
          pending: {
            bg: withAlpha('--color-status-pending-bg'),
            border: withAlpha('--color-status-pending-border'),
            text: withAlpha('--color-status-pending-text'),
          },
          'in-progress': {
            bg: withAlpha('--color-status-in-progress-bg'),
            border: withAlpha('--color-status-in-progress-border'),
            text: withAlpha('--color-status-in-progress-text'),
          },
          completed: {
            bg: withAlpha('--color-status-completed-bg'),
            border: withAlpha('--color-status-completed-border'),
            text: withAlpha('--color-status-completed-text'),
          },
          cancelled: {
            bg: withAlpha('--color-status-cancelled-bg'),
            border: withAlpha('--color-status-cancelled-border'),
            text: withAlpha('--color-status-cancelled-text'),
          },
          neutral: {
            bg: withAlpha('--color-status-neutral-bg'),
            border: withAlpha('--color-status-neutral-border'),
            text: withAlpha('--color-status-neutral-text'),
          },
        },
      },
      borderColor: {
        control: withAlpha('--color-border-control'),
        subtle: withAlpha('--color-border-subtle'),
      },
    },
  },
  plugins: [],
}
