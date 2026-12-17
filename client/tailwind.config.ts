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
        // v1.8 Web 冷青战术 Token（定义见 src/index.css `.web-tactical`）
        tactical: {
          bg: 'var(--tactical-bg, #061013)',
          surface: 'var(--tactical-surface, #0E2026)',
          'surface-2': 'var(--tactical-surface-2, #142B30)',
          glass: 'var(--tactical-glass, rgba(11, 25, 30, 0.56))',
          'glass-strong': 'var(--tactical-glass-strong, rgba(10, 22, 27, 0.78))',
          border: 'var(--tactical-border, rgba(148, 226, 213, 0.14))',
          'border-strong': 'var(--tactical-border-strong, rgba(16, 185, 129, 0.45))',
          divider: 'var(--tactical-divider, rgba(148, 226, 213, 0.12))',
          ink: 'var(--tactical-ink, #F4F4F5)',
          muted: 'var(--tactical-ink-muted, #A9BCC0)',
          accent: 'var(--tactical-accent, #10B981)',
          'accent-hover': 'var(--tactical-accent-hover, #34D399)',
          iof: 'var(--tactical-accent-iof, #A626A4)',
          green: 'var(--tactical-green, #10B981)',
          amber: 'var(--tactical-amber, #F59E0B)',
          danger: 'var(--tactical-danger, #F87171)',
          focus: 'var(--tactical-focus, #79F2CC)',
          'on-accent': 'var(--tactical-on-accent, #061013)',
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
