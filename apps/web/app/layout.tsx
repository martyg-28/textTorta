import type { ReactNode } from 'react';

export const metadata = {
  title: 'TextTorta',
  description: 'Multi-tenant business messaging for agencies',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
