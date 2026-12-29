export type LoadType = 'resistive' | 'inductive' | 'smps';

export interface Meter {
  id: string;
  owner_id: string;
  label: string;
  device_uid: string;
  balance_kwh: number;
  relay_on: boolean;
  tariff_fcfa_per_kwh: number;
  alert_hours_before: number;
  phone_sms: string;
  auto_recharge_enabled: boolean;
  auto_recharge_threshold_kwh: number;
  auto_recharge_amount_fcfa: number;
  monthly_auto_cap_fcfa: number;
  last_seen_at: string | null;
}

export interface SmartStrip {
  id: string;
  meter_id: string;
  device_uid: string;
  room_name: string;
  outlet_count: number;
}

export interface ApplianceSignature {
  id: string;
  name: string;
  load_type: LoadType;
  nominal_power_w: number | null;
  typical_pf: number | null;
  min_inrush_ratio: number;
}

export interface StripOutlet {
  id: string;
  strip_id: string;
  outlet_index: number;
  relay_on: boolean;
  detected_signature_id: string | null;
  manual_label: string | null;
  current_power_w: number;
  signature: ApplianceSignature | null;
}

export interface TelemetryReading {
  id: number;
  meter_id: string;
  outlet_id: string | null;
  recorded_at: string;
  voltage_v: number | null;
  current_a: number | null;
  power_w: number;
  power_factor: number | null;
  energy_delta_kwh: number;
  inrush_peak_a: number | null;
}

export interface Recharge {
  id: string;
  meter_id: string;
  trigger_type: 'manual' | 'auto';
  amount_fcfa: number;
  energy_kwh: number;
  provider_ref: string | null;
  status: 'pending' | 'confirmed' | 'failed';
  created_at: string;
}

export interface PredictionInputs {
  avg_power_24h_w: number;
  avg_power_7d_same_day_type_w: number;
  samples_24h: number;
  samples_7d: number;
}

export interface ConsumptionEstimate {
  hoursRemaining: number | null;
  weightedPowerW: number;
  avg24hW: number;
  avg7dW: number;
  source: 'weighted' | '24h' | 'live' | 'empty' | 'idle';
  depletionDate: Date | null;
}

export interface TopOutletItem {
  outlet_id: string;
  outlet_index: number;
  room_name: string;
  label: string;
  total_kwh: number;
}