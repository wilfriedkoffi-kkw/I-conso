import type { Metadata } from 'next';
import IconsoDashboard from '@/components/IconsoDashboard';

export const metadata: Metadata = {
  title: 'I-conso · Tableau de bord',
  description: 'Suivi temps réel de la consommation électrique, prédiction d’épuisement et contrôle des prises intelligentes.',
};

export default function DashboardPage() {
  return <IconsoDashboard />;
}
