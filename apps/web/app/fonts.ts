import localFont from 'next/font/local';

/** Archivo, variable weight (100-900) and width (62-125%): the headline and the body text of the landing page. */
export const archivo = localFont({
  src: './fonts/Archivo-latin-wdth-wght.woff2',
  weight: '100 900',
  declarations: [{ prop: 'font-stretch', value: '62% 125%' }],
  display: 'swap',
  variable: '--font-archivo',
  fallback: ['system-ui', 'sans-serif'],
});

/** Silkscreen: the pixel font of the phone screen on the landing page. */
export const silkscreen = localFont({
  src: './fonts/Silkscreen-latin-400.woff2',
  weight: '400',
  display: 'swap',
  variable: '--font-silkscreen',
  fallback: ['ui-monospace', 'monospace'],
});
