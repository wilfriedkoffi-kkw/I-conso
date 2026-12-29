import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

let clientInstance: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseConfigured) return null;
  if (!clientInstance) {
    clientInstance = createClient(supabaseUrl, supabaseAnonKey);
  }
  return clientInstance;
}

export type UserRole = 'student' | 'tech_admin';
export type ZoneType = 'dorm_room' | 'study_room';
export type CircuitCode = 'lighting' | 'fan' | 'outlets';
export type PresenceState = 'present' | 'absent' | 'unknown';
export type AlertSeverity = 'info' | 'warning' | 'critical';
export type FaultCategory =
  | 'eclairage'
  | 'brasseur'
  | 'prises'
  | 'coupure'
  | 'compteur'
  | 'autre';
export type FaultPriority = 'normale' | 'urgente';
export type FaultStatus = 'ouvert' | 'en_cours' | 'resolu' | 'rejete';

export const FAULT_CATEGORY_LABELS: Record<FaultCategory, string> = {
  eclairage: 'Éclairage',
  brasseur: 'Brasseur',
  prises: 'Prises murales',
  coupure: 'Coupure / Disjoncteur',
  compteur: 'Compteur / Affichage',
  autre: 'Autre panne',
};

export const FAULT_STATUS_LABELS: Record<FaultStatus, string> = {
  ouvert: 'Ouvert',
  en_cours: 'En cours',
  resolu: 'Résolu',
  rejete: 'Rejeté',
};

export interface Profile {
  id: string;
  role: UserRole;
  full_name: string | null;
  building: string | null;
  room_label: string | null;
  phone: string | null;
}

export interface Meter {
  id: string;
  owner_id: string | null;
  assigned_email?: string | null;
  phone_sms?: string | null;
  device_uid: string;
  label: string;
  building: string;
  room_label: string;
  zone_type: ZoneType;
  balance_kwh: number;
  monthly_quota_kwh: number;
  low_quota_warn_kwh: number;
  enforce_quota_cutoff: boolean;
  quota_exhausted: boolean;
  tech_locked: boolean;
  relay_on: boolean;
  is_simulated: boolean;
  auto_presence_cutoff: boolean;
  vacancy_timeout_sec: number;
  presence_state: PresenceState;
  presence_confidence: number;
  current_power_w: number;
  day_kwh: number;
  month_kwh: number;
  last_seen_at: string | null;
  last_motion_at: string | null;
  last_activity_at: string | null;
  quota_updated_at: string | null;
}

export interface MeterCircuit {
  id: string;
  meter_id: string;
  code: CircuitCode;
  label: string;
  relay_on: boolean;
  is_user_controllable: boolean;
  last_power_w: number;
  fault_flag: string | null;
  last_changed_at: string;
}

export interface AlertItem {
  id: string;
  meter_id: string;
  audience: 'student' | 'tech' | 'both';
  alert_type: string;
  severity: AlertSeverity;
  title: string;
  message: string;
  circuit_code: CircuitCode | null;
  status: 'open' | 'acknowledged' | 'resolved';
  user_feedback: 'confirmed_absent' | 'still_present' | 'dismissed' | null;
  created_at: string;
  resolved_at: string | null;
}

export interface DetectedEvent {
  id: string;
  meter_id: string;
  circuit_code: CircuitCode;
  event_type: 'on' | 'off';
  device_guess: string;
  delta_power_w: number;
  power_factor: number | null;
  confidence: number;
  detected_at: string;
}

export interface QuotaRequest {
  id: string;
  meter_id: string;
  requester_id: string | null;
  requested_kwh: number | null;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  granted_kwh: number | null;
  admin_note: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export interface QuotaAdjustment {
  id: string;
  scope: 'room' | 'building' | 'campus';
  target_meter_id: string | null;
  target_building: string | null;
  mode: 'set' | 'add' | 'sub';
  amount_kwh: number;
  reason: string;
  affected_count: number;
  created_at: string;
}

export interface FaultReport {
  id: string;
  meter_id: string;
  reported_by: string;
  category: FaultCategory;
  priority: FaultPriority;
  description: string;
  status: FaultStatus;
  admin_note: string | null;
  handled_by: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface HourlyProfile {
  meter_id: string;
  day_of_week: number;
  hour_of_day: number;
  avg_power_w: number;
  presence_prob: number;
  samples: number;
}

export function isMeterOnline(lastSeenAt: string | null, nowMs: number): boolean {
  if (!lastSeenAt || nowMs <= 0) return false;
  const ts = new Date(lastSeenAt).getTime();
  return Number.isFinite(ts) && nowMs - ts <= 3 * 60 * 1000;
}

export function formatKwh(val: number, digits = 2): string {
  const n = Number(val);
  return `${Number.isFinite(n) ? n.toFixed(digits) : '0.00'} kWh`;
}

export function formatWatts(val: number): string {
  const n = Number(val);
  if (!Number.isFinite(n)) return '0 W';
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(2)} kW`;
  return `${Math.round(n)} W`;
}

export function formatRelativeTime(iso: string | null, nowMs: number): string {
  if (!iso || nowMs <= 0) return '—';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'à l’instant';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `il y a ${diffMin} min`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `il y a ${diffH} h`;
  return `il y a ${Math.floor(diffH / 24)} j`;
}

export function presenceLabel(state: PresenceState): string {
  if (state === 'present') return 'Présent';
  if (state === 'absent') return 'Absent';
  return 'Indéterminé';
}
