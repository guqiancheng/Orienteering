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
        // Web 深曜石四色战术 Token（定义见 src/index.css `.web-tactical`）
        tactical: {
          bg: 'var(--tactical-bg, #05090C)',
          'bg-end': 'var(--tactical-bg-end, #0A1318)',
          surface: 'var(--tactical-surface, #0B1419)',
          'surface-2': 'var(--tactical-surface-2, rgba(16, 29, 36, 0.88))',
          glass: 'var(--tactical-glass, rgba(11, 20, 25, 0.32))',
          'glass-nested': 'var(--tactical-glass-nested, rgba(16, 29, 36, 0.26))',
          'glass-strong': 'var(--tactical-glass-strong, rgba(10, 22, 27, 0.86))',
          'control-bg': 'var(--tactical-control-bg, rgba(9, 18, 23, 0.90))',
          border: 'var(--tactical-border, rgba(148, 226, 213, 0.16))',
          'border-strong': 'var(--tactical-border-strong, rgba(16, 185, 129, 0.56))',
          divider: 'var(--tactical-divider, rgba(148, 226, 213, 0.12))',
          ink: 'var(--tactical-ink, #F3F7F8)',
          muted: 'var(--tactical-ink-muted, #93ACB2)',
          accent: 'var(--tactical-accent, #10B981)',
          'accent-hover': 'var(--tactical-accent-hover, #34D399)',
          'accent-soft': 'var(--tactical-accent-soft, rgba(16, 185, 129, 0.14))',
          north: 'var(--tactical-north, #FF5A1F)',
          iof: 'var(--tactical-accent-iof, #C026D3)',
          'iof-xray': 'var(--tactical-accent-iof-xray, #A626A4)',
          'iof-ground': 'var(--tactical-iof-ground, #03090B)',
          'xray-bg': 'var(--tactical-xray-bg, #F4F1EA)',
          green: 'var(--tactical-green, #10B981)',
          amber: 'var(--tactical-amber, #F59E0B)',
          danger: 'var(--tactical-danger, #F87171)',
          focus: 'var(--tactical-focus, #79F2CC)',
          'on-accent': 'var(--tactical-on-accent, #04130D)',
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
          north: 'var(--mobile-north, #FF5A1F)',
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
