import type { Config } from 'tailwindcss';
import tailwindcssAnimate from 'tailwindcss-animate';

const config: Config = {
  darkMode: ['class'],
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        control: {
          purple: '#A626A4',
        },
        // v1.6 Web 暗黑战术 Token（定义见 src/index.css `.web-tactical`）
        tactical: {
          bg: 'var(--tactical-bg, #09090B)',
          surface: 'var(--tactical-surface, #111318)',
          'surface-2': 'var(--tactical-surface-2, #161A21)',
          glass: 'var(--tactical-glass, rgba(17, 19, 24, 0.72))',
          border: 'var(--tactical-border, rgba(255, 255, 255, 0.10))',
          'border-strong': 'var(--tactical-border-strong, rgba(217, 70, 239, 0.36))',
          divider: 'var(--tactical-divider, rgba(255, 255, 255, 0.08))',
          ink: 'var(--tactical-ink, #F4F4F5)',
          muted: 'var(--tactical-ink-muted, #A1A1AA)',
          accent: 'var(--tactical-accent, #D946EF)',
          'accent-hover': 'var(--tactical-accent-hover, #E879F9)',
          iof: 'var(--tactical-accent-iof, #A626A4)',
          green: 'var(--tactical-green, #10B981)',
          amber: 'var(--tactical-amber, #F59E0B)',
          danger: 'var(--tactical-danger, #F87171)',
          focus: 'var(--tactical-focus, #F0ABFC)',
          'on-accent': 'var(--tactical-on-accent, #09090B)',
        },
        // v1.6 App 双光学 Token（定义见 src/index.css `.mobile-outdoor` / `.mobile-night`）
        mobile: {
          bg: 'var(--mobile-bg, #F8FAF7)',
          surface: 'var(--mobile-surface, #FFFFFF)',
          'surface-2': 'var(--mobile-surface-2, #EEF3EE)',
          ink: 'var(--mobile-ink, #0B1F1A)',
          muted: 'var(--mobile-ink-muted, #3F554F)',
          primary: 'var(--mobile-primary, #065F46)',
          'primary-hover': 'var(--mobile-primary-hover, #044C38)',
          'on-primary': 'var(--mobile-on-primary, #FFFFFF)',
          accent: 'var(--mobile-accent, #B45309)',
          border: 'var(--mobile-border, #6B7F78)',
          divider: 'var(--mobile-divider, #D4DDD7)',
          danger: 'var(--mobile-danger, #A22D25)',
          warning: 'var(--mobile-warning, #744400)',
          focus: 'var(--mobile-focus, #AD5B00)',
          telemetry: 'var(--mobile-telemetry-bg, #0B0F14)',
          'telemetry-ink': 'var(--mobile-telemetry-ink, #FFFFFF)',
          'telemetry-muted': 'var(--mobile-telemetry-muted, #CBD5E1)',
          'telemetry-accent': 'var(--mobile-telemetry-accent, #34D399)',
          'telemetry-amber': 'var(--mobile-telemetry-amber, #FBBF24)',
        },
      },
      borderRadius: {
        tactical: 'var(--tactical-radius-card, 14px)',
        mobile: 'var(--mobile-radius-card, 14px)',
      },
      fontFamily: {
        tactical: ['var(--tactical-font-sans)', 'system-ui', 'sans-serif'],
        telemetry: ['var(--mobile-font-mono)', 'ui-monospace', 'monospace'],
      },
    },
  },
  plugins: [tailwindcssAnimate],
};

export default config;
