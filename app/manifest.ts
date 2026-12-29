import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/app',
    name: 'I-conso — Suivi énergétique campus',
    short_name: 'I-conso',
    description: 'Suivi pédagogique de consommation électrique, alertes d’absence et pilotage campus.',
    start_url: '/app',
    scope: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#000000',
    icons: [
      {
        src: '/iconso-icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
      },
    ],
  };
}
