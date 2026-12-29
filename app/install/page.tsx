/* eslint-disable @next/next/no-img-element */
'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import QRCode from 'qrcode';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const APK_URL = process.env.NEXT_PUBLIC_APK_URL ?? '';

export default function InstallPage() {
  const [chambre, setChambre] = useState('');
  const [installUrl, setInstallUrl] = useState('https://i-conso.vercel.app/install');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const roomParam = (params.get('chambre') ?? '').trim();
    setChambre(roomParam);

    const url = roomParam
      ? `${window.location.origin}/install?chambre=${encodeURIComponent(roomParam)}`
      : `${window.location.origin}/install`;
    setInstallUrl(url);

    QRCode.toDataURL(url, {
      width: 320,
      margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  async function handlePwaInstall() {
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    setDeferredPrompt(null);
  }

  return (
    <main className="min-h-screen bg-white text-neutral-900 px-4 py-10 flex items-center justify-center">
      <div className="w-full max-w-md border border-neutral-200 rounded-2xl p-6 space-y-6">
        <header className="flex items-center gap-3">
          <img
            src="/icon-192.png?v=2"
            alt="I-conso"
            className="w-12 h-12 rounded-xl border border-neutral-200"
          />
          <div>
            <h1 className="text-xl font-bold tracking-tight">I-conso · 2iE</h1>
            <p className="text-xs text-neutral-600">
              Suivi énergétique de votre chambre et signalement de pannes
            </p>
          </div>
        </header>

        {chambre && (
          <div className="border border-neutral-900 rounded-xl px-3 py-2 text-xs font-medium text-center">
            Chambre ciblée : {chambre}
          </div>
        )}

        <section className="space-y-2.5">
          {APK_URL && (
            <a
              href={APK_URL}
              className="block w-full text-center bg-black text-white rounded-xl py-3 text-sm font-semibold hover:bg-neutral-800"
            >
              Télécharger l’application Android (APK)
            </a>
          )}

          {deferredPrompt && !installed && (
            <button
              type="button"
              onClick={handlePwaInstall}
              className="w-full bg-black text-white rounded-xl py-3 text-sm font-semibold hover:bg-neutral-800"
            >
              Installer I-conso sur ce téléphone
            </button>
          )}

          {installed && (
            <p className="text-xs text-center border border-neutral-200 rounded-xl py-2 font-medium">
              Application installée. Vous pouvez l’ouvrir depuis votre écran d’accueil.
            </p>
          )}

          <Link
            href="/app"
            className="block w-full text-center border border-neutral-900 text-neutral-900 rounded-xl py-3 text-sm font-semibold hover:bg-neutral-50"
          >
            Ouvrir I-conso (version web)
          </Link>
        </section>

        <section className="border-t border-neutral-200 pt-4 space-y-2 text-xs text-neutral-700">
          <p className="font-semibold text-neutral-900">Installation manuelle rapide :</p>
          <p>
            <strong>Android (Chrome) :</strong> ouvrez <em>Ouvrir I-conso</em>, touchez{' '}
            <strong>⋮</strong> puis <strong>Installer l’application</strong>.
          </p>
          <p>
            <strong>iPhone (Safari) :</strong> ouvrez <em>Ouvrir I-conso</em>, touchez{' '}
            <strong>Partager</strong> puis <strong>Sur l’écran d’accueil</strong>.
          </p>
        </section>

        {qrDataUrl && (
          <section className="border-t border-neutral-200 pt-4 flex flex-col items-center space-y-3">
            <img
              src={qrDataUrl}
              alt="QR code d’installation I-conso"
              className="w-48 h-48 border border-neutral-200 rounded-xl p-2 bg-white"
            />
            <p className="text-[11px] text-neutral-500 text-center break-all">{installUrl}</p>
            <div className="flex gap-2 print:hidden">
              <a
                href={qrDataUrl}
                download={`qr-iconso${chambre ? `-${chambre}` : ''}.png`}
                className="border border-neutral-300 rounded-lg px-3 py-1.5 text-xs font-medium hover:bg-neutral-50"
              >
                Télécharger QR (PNG)
              </a>
              <button
                type="button"
                onClick={() => window.print()}
                className="border border-neutral-300 rounded-lg px-3 py-1.5 text-xs font-medium hover:bg-neutral-50"
              >
                Imprimer la fiche
              </button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
