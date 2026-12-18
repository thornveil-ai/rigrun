import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './src/**/*.{ts,tsx}',
    './shared/**/*.{ts,tsx}',
    './apps/desktop/src/**/*.{ts,tsx}',
    './packages/*/src/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        card: { DEFAULT: 'hsl(var(--card))', foreground: 'hsl(var(--card-foreground))' },
        primary: { DEFAULT: 'hsl(var(--primary))', foreground: 'hsl(var(--primary-foreground))' },
        secondary: { DEFAULT: 'hsl(var(--secondary))', foreground: 'hsl(var(--secondary-foreground))' },
        muted: { DEFAULT: 'hsl(var(--muted))', foreground: 'hsl(var(--muted-foreground))' },
        accent: { DEFAULT: 'hsl(var(--accent))', foreground: 'hsl(var(--accent-foreground))' },
        destructive: { DEFAULT: 'hsl(var(--destructive))', foreground: 'hsl(var(--destructive-foreground))' },
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        security: {
          consentAmber: '#FFB300',
          consentAmberDark: '#FF8F00',
          consentAmberLight: '#FFD54F',
          bannerUnclassified: '#15803D',
          bannerCUI: '#EAB308',
          bannerClassified: '#DC2626',
        },
        tier: {
          cache: '#66BB6A',
          local: '#5C9CE6',
          ollama: '#FF8A65',
          auto: '#AB47BC',
          budget: '#78909C',
          standard: '#42A5F5',
          premium: '#FFD54F',
          external: '#EF5350',
        },
      },
      spacing: { '0': '0px', '1': '4px', '2': '8px', '3': '12px', '4': '16px', '5': '20px', '6': '24px', '8': '32px', '10': '40px', '12': '48px', '16': '64px', '20': '80px', '24': '96px', '0.5': '2px' },
      borderRadius: { lg: 'var(--radius)', md: 'calc(var(--radius) - 2px)', sm: 'calc(var(--radius) - 4px)', xl: '1rem', '2xl': '1.25rem', full: '9999px' },
      fontFamily: { sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'sans-serif'], mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'] },
      fontSize: { xs: '0.6875rem', sm: '0.75rem', base: '0.875rem', lg: '1rem', xl: '1.125rem', '2xl': '1.375rem', '3xl': '1.75rem', '4xl': '2.25rem', code: '0.8125rem' },
      boxShadow: { subtle: '0 1px 2px rgba(20, 17, 14, 0.04)', DEFAULT: '0 2px 4px rgba(20, 17, 14, 0.06), 0 1px 2px rgba(20, 17, 14, 0.04)', medium: '0 4px 12px rgba(20, 17, 14, 0.08), 0 2px 4px rgba(20, 17, 14, 0.04)', large: '0 8px 24px rgba(20, 17, 14, 0.12), 0 4px 8px rgba(20, 17, 14, 0.06)' },
      transitionDuration: { instant: '100ms', fast: '150ms', normal: '200ms', slow: '300ms', slower: '500ms' },
      screens: { mobile: '640px', tablet: '768px', desktop: '1024px', wide: '1280px' },
    },
  },
  plugins: [],
};
export default config;
