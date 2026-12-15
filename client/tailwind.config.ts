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
      },
    },
  },
  plugins: [tailwindcssAnimate],
};

export default config;
