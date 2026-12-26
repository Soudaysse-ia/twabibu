'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Download, Trash2 } from 'lucide-react';
import { Button, Card } from '@twabibu/ui';
import { api, ApiError, errorMessage } from '@/lib/api-client';

/** What the export gathers: the same views the patient already sees in their account, nothing more. */
const SOURCES: [string, string][] = [
  ['compte', '/v1/me'],
  ['profil', '/v1/me/profile'],
  ['rendezVousAVenir', '/v1/me/appointments?scope=upcoming'],
  ['rendezVousPasses', '/v1/me/appointments?scope=past'],
  ['ordonnances', '/v1/me/prescriptions'],
  ['commandes', '/v1/me/orders'],
  ['partageDuDossier', '/v1/me/record/consents'],
  ['accesAuDossier', '/v1/me/record/access-log'],
  ['preferences', '/v1/me/notification-preferences'],
];

/**
 * ACCOUNT-05 « Mes données »: download everything as a JSON file, or delete the account. Deleting asks twice, and the
 * server refuses while an appointment or an order is still to come.
 */
export function MyData() {
  const router = useRouter();
  const [busy, setBusy] = useState<'export' | 'delete' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  async function exportData() {
    setBusy('export');
    setStatus(null);
    try {
      const parts = await Promise.all(SOURCES.map(async ([key, path]) => [key, await api<unknown>(path).catch(() => null)] as const));
      const data = { exporteLe: new Date().toISOString(), source: 'Twabibu', ...Object.fromEntries(parts) };
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `twabibu-mes-donnees-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setStatus({ ok: true, text: 'Le fichier de vos données a été téléchargé.' });
    } catch (e) {
      setStatus({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  }

  async function deleteAccount() {
    setBusy('delete');
    setStatus(null);
    try {
      await api('/v1/me/delete-account', { method: 'POST' });
      router.replace('/?compte=supprime');
      router.refresh();
    } catch (e) {
      const reason = e instanceof ApiError ? (e.details as { reason?: string } | undefined)?.reason : undefined;
      const text =
        reason === 'UPCOMING_APPOINTMENTS'
          ? 'Annulez d’abord vos rendez-vous à venir, pour que le cabinet puisse proposer la place à quelqu’un d’autre.'
          : reason === 'OPEN_ORDERS'
            ? 'Une commande en pharmacie est encore en cours. Attendez qu’elle soit remise ou annulez-la.'
            : reason === 'MEMBERSHIP'
              ? 'Ce compte sert aussi à Twabibu Pro ou Twabibu Pharma : écrivez-nous depuis la page Contact pour le fermer.'
              : errorMessage(e);
      setStatus({ ok: false, text });
      setConfirming(false);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="flex flex-col gap-4" id="mes-donnees">
      <div>
        <h2 className="text-lg font-bold">Mes données</h2>
        <p className="text-sm text-text">Téléchargez une copie de vos informations, ou supprimez votre compte.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={exportData} disabled={busy !== null}>
          <Download aria-hidden="true" size={16} /> {busy === 'export' ? 'Préparation…' : 'Télécharger mes données'}
        </Button>
        {confirming ? null : (
          <Button variant="ghost" size="sm" onClick={() => setConfirming(true)} disabled={busy !== null}>
            <Trash2 aria-hidden="true" size={16} /> Supprimer mon compte
          </Button>
        )}
      </div>
      {confirming ? (
        <div className="flex flex-col gap-3 rounded-md bg-danger-soft p-4 text-sm">
          <p className="text-ink">
            Supprimer votre compte efface votre identité, vos coordonnées et vos proches, ferme toutes vos connexions et retire le partage de votre dossier médical avec les cabinets. Les cabinets et les pharmacies gardent ce qu’ils ont noté dans leurs propres dossiers, comme la loi le demande. Cette action est définitive.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" size="sm" onClick={deleteAccount} disabled={busy !== null}>
              {busy === 'delete' ? 'Suppression…' : 'Oui, supprimer définitivement'}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setConfirming(false)} disabled={busy !== null}>
              Garder mon compte
            </Button>
          </div>
        </div>
      ) : null}
      {status ? (
        <p role={status.ok ? 'status' : 'alert'} aria-live="polite" className={status.ok ? 'text-sm text-success' : 'rounded-md bg-danger-soft px-3 py-2 text-sm text-danger'}>
          {status.text}
        </p>
      ) : null}
    </Card>
  );
}
