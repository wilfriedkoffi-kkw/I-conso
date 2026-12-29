import type { ConsumptionEstimate, LoadType, PredictionInputs } from '@/types/iconso';

export function toNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Calcule la puissance pondérée selon :
 *   P_ponderee = 0.4 * P_24h + 0.6 * P_7j_type_jour
 * avec repli gracieux si l'historique 7j est insuffisant.
 */
export function computeConsumptionEstimate(
  balanceKwh: number,
  livePowerW: number,
  inputs: PredictionInputs | null,
  nowMs: number
): ConsumptionEstimate {
  const bal = Math.max(0, toNum(balanceKwh));
  const avg24hW = inputs ? toNum(inputs.avg_power_24h_w) : 0;
  const avg7dW = inputs ? toNum(inputs.avg_power_7d_same_day_type_w) : 0;
  const s24 = inputs ? toNum(inputs.samples_24h) : 0;
  const s7 = inputs ? toNum(inputs.samples_7d) : 0;

  if (bal <= 0) {
    return {
      hoursRemaining: 0,
      weightedPowerW: livePowerW,
      avg24hW,
      avg7dW,
      source: 'empty',
      depletionDate: new Date(nowMs),
    };
  }

  let weightedPowerW = 0;
  let source: ConsumptionEstimate['source'] = 'idle';

  if (s24 >= 5 && s7 >= 15 && avg7dW > 0) {
    weightedPowerW = 0.4 * avg24hW + 0.6 * avg7dW;
    source = 'weighted';
  } else if (s24 >= 1 && avg24hW > 0) {
    weightedPowerW = avg24hW;
    source = '24h';
  } else if (livePowerW > 1) {
    weightedPowerW = livePowerW;
    source = 'live';
  }

  if (weightedPowerW <= 1) {
    return {
      hoursRemaining: null,
      weightedPowerW: 0,
      avg24hW,
      avg7dW,
      source: 'idle',
      depletionDate: null,
    };
  }

  const hoursRemaining = (bal * 1000) / weightedPowerW;
  const depletionDate = new Date(nowMs + hoursRemaining * 3600 * 1000);

  return {
    hoursRemaining,
    weightedPowerW,
    avg24hW,
    avg7dW,
    source,
    depletionDate,
  };
}

export function formatRemainingDuration(hours: number | null): string {
  if (hours === null) return '—';
  if (hours <= 0) return 'Épuisé';
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `${mins} min`;
  }
  const totalMinutes = Math.round(hours * 60);
  const days = Math.floor(totalMinutes / (60 * 24));
  const remHours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const remMins = totalMinutes % 60;

  if (days >= 1) {
    return `${days} j ${String(remHours).padStart(2, '0')} h`;
  }
  return `${remHours} h ${String(remMins).padStart(2, '0')} min`;
}

export function formatDepletionLabel(date: Date | null, nowMs: number): string {
  if (!date) return 'Charge nulle ou historique insuffisant';
  if (date.getTime() <= nowMs) return 'Coupure active';

  const now = new Date(nowMs);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startTarget - startToday) / 86_400_000);

  const timeStr = date
    .toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
    .replace(':', 'h');

  if (diffDays === 0) return `Aujourd'hui à ${timeStr}`;
  if (diffDays === 1) return `Demain à ${timeStr}`;

  const dayStr = date.toLocaleDateString('fr-FR', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  return `${dayStr} à ${timeStr}`;
}

export function formatFcfa(amount: number): string {
  return `${Math.round(toNum(amount)).toLocaleString('fr-FR')} FCFA`;
}

export function formatRelativeTime(iso: string | null, nowMs: number): string {
  if (!iso) return 'Jamais vu';
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (diffSec < 10) return "à l'instant";
  if (diffSec < 60) return `il y a ${diffSec} s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `il y a ${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `il y a ${diffHours} h`;
  return `il y a ${Math.floor(diffHours / 24)} j`;
}

export function loadTypeLabel(type: LoadType | undefined): string {
  switch (type) {
    case 'resistive':
      return 'Résistif';
    case 'inductive':
      return 'Inductif / Moteur';
    case 'smps':
      return 'Électronique (SMPS)';
    default:
      return 'Non classé';
  }
}