'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import {
  AlertTriangle,
  Check,
  Clock,
  LogOut,
  Pencil,
  PlugZap,
  Plus,
  Power,
  RefreshCw,
  SlidersHorizontal,
  X,
  Zap,
} from 'lucide-react';
import { getSupabaseClient, isSupabaseConfigured } from '@/lib/supabase';
import {
  computeConsumptionEstimate,
  formatDepletionLabel,
  formatFcfa,
  formatRelativeTime,
  formatRemainingDuration,
  loadTypeLabel,
  toNum,
} from '@/lib/energy';
import type {
  ApplianceSignature,
  Meter,
  PredictionInputs,
  Recharge,
  SmartStrip,
  StripOutlet,
  TelemetryReading,
  TopOutletItem,
} from '@/types/iconso';

interface RawOutletRow {
  id: string;
  strip_id: string;
  outlet_index: number;
  relay_on: boolean;
  detected_signature_id: string | null;
  manual_label: string | null;
  current_power_w: number | string;
  signature: ApplianceSignature | ApplianceSignature[] | null;
}

function normalizeSignature(
  sig: ApplianceSignature | ApplianceSignature[] | null | undefined
): ApplianceSignature | null {
  if (!sig) return null;
  return Array.isArray(sig) ? sig[0] ?? null : sig;
}

function normalizeMeter(row: Meter): Meter {
  return {
    ...row,
    balance_kwh: toNum(row.balance_kwh),
    tariff_fcfa_per_kwh: toNum(row.tariff_fcfa_per_kwh, 120),
    alert_hours_before: toNum(row.alert_hours_before, 24),
    auto_recharge_threshold_kwh: toNum(row.auto_recharge_threshold_kwh, 3),
    auto_recharge_amount_fcfa: toNum(row.auto_recharge_amount_fcfa, 2000),
    monthly_auto_cap_fcfa: toNum(row.monthly_auto_cap_fcfa, 15000),
  };
}

function normalizeOutlet(row: RawOutletRow): StripOutlet {
  return {
    id: row.id,
    strip_id: row.strip_id,
    outlet_index: toNum(row.outlet_index),
    relay_on: Boolean(row.relay_on),
    detected_signature_id: row.detected_signature_id,
    manual_label: row.manual_label,
    current_power_w: toNum(row.current_power_w),
    signature: normalizeSignature(row.signature),
  };
}

function normalizeTelemetry(row: TelemetryReading): TelemetryReading {
  return {
    ...row,
    voltage_v: row.voltage_v === null ? null : toNum(row.voltage_v),
    current_a: row.current_a === null ? null : toNum(row.current_a),
    power_w: toNum(row.power_w),
    power_factor: row.power_factor === null ? null : toNum(row.power_factor),
    energy_delta_kwh: toNum(row.energy_delta_kwh),
    inrush_peak_a: row.inrush_peak_a === null ? null : toNum(row.inrush_peak_a),
  };
}

function normalizeRecharge(row: Recharge): Recharge {
  return {
    ...row,
    amount_fcfa: toNum(row.amount_fcfa),
    energy_kwh: toNum(row.energy_kwh),
  };
}

/** Sparkline SVG strictement monochrome (aucune librairie externe) */
function PowerSparkline({ readings }: { readings: TelemetryReading[] }) {
  const ordered = useMemo(() => [...readings].reverse(), [readings]);

  if (ordered.length < 2) {
    return (
      <div className="flex h-24 items-center justify-center border border-dashed border-neutral-200 text-xs text-neutral-500">
        En attente de relevés temps réel…
      </div>
    );
  }

  const width = 640;
  const height = 96;
  const padY = 10;
  const values = ordered.map((r) => r.power_w);
  const maxVal = Math.max(100, ...values);
  const minVal = 0;

  const points = values.map((val, idx) => {
    const x = (idx / Math.max(1, values.length - 1)) * width;
    const ratio = (val - minVal) / (maxVal - minVal);
    const y = height - padY - ratio * (height - padY * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const polyline = points.join(' ');
  const areaPath = `M 0,${height} L ${polyline.replace(/ /g, ' L ')} L ${width},${height} Z`;

  return (
    <div className="w-full">
      <div className="mb-1 flex items-center justify-between font-mono text-[11px] text-neutral-500 tabular-nums">
        <span>Crête : {Math.round(maxVal)} W</span>
        <span>{ordered.length} derniers points</span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-24 w-full overflow-visible border-b border-neutral-200"
        preserveAspectRatio="none"
        aria-label="Courbe de puissance instantanée"
      >
        <line x1="0" y1={height / 2} x2={width} y2={height / 2} stroke="#e5e5e5" strokeWidth="1" strokeDasharray="4 4" />
        <path d={areaPath} fill="#000000" fillOpacity="0.04" />
        <polyline fill="none" stroke="#000000" strokeWidth="2" points={polyline} vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

/** Interrupteur minimaliste noir / blanc */
function MonoSwitch({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={[
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors',
        checked ? 'border-black bg-black' : 'border-neutral-300 bg-neutral-100',
        disabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer',
      ].join(' ')}
    >
      <span
        className={[
          'inline-block h-4 w-4 transform rounded-full bg-white transition-transform',
          checked ? 'translate-x-6' : 'translate-x-1 border border-neutral-300',
        ].join(' ')}
      />
    </button>
  );
}

export default function IconsoDashboard() {
  const supabase = getSupabaseClient();

  const [session, setSession] = useState<Session | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [meters, setMeters] = useState<Meter[]>([]);
  const [selectedMeterId, setSelectedMeterId] = useState<string | null>(null);
  const [strips, setStrips] = useState<SmartStrip[]>([]);
  const [outlets, setOutlets] = useState<StripOutlet[]>([]);
  const [recentReadings, setRecentReadings] = useState<TelemetryReading[]>([]);
  const [recharges, setRecharges] = useState<Recharge[]>([]);
  const [predictionInputs, setPredictionInputs] = useState<PredictionInputs | null>(null);
  const [topOutlets, setTopOutlets] = useState<TopOutletItem[]>([]);
  const [rankDays, setRankDays] = useState<1 | 7 | 30>(7);

  const [loadingData, setLoadingData] = useState(false);
  const [realtimeStatus, setRealtimeStatus] = useState<'connecting' | 'live' | 'error'>('connecting');
  const [togglingMeter, setTogglingMeter] = useState(false);
  const [togglingOutlets, setTogglingOutlets] = useState<Set<string>>(new Set());
  const [editingOutletId, setEditingOutletId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');

  const [rechargeOpen, setRechargeOpen] = useState(false);
  const [rechargeAmount, setRechargeAmount] = useState<string>('2000');
  const [rechargeSaving, setRechargeSaving] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsForm, setSettingsForm] = useState({
    phone_sms: '',
    alert_hours_before: 24,
    auto_recharge_enabled: false,
    auto_recharge_threshold_kwh: 3,
    auto_recharge_amount_fcfa: 2000,
    monthly_auto_cap_fcfa: 15000,
  });

  const [toast, setToast] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(0);

  const stripIdsRef = useRef<Set<string>>(new Set());
  const selectedMeter = useMemo(
    () => meters.find((m) => m.id === selectedMeterId) ?? meters[0] ?? null,
    [meters, selectedMeterId]
  );

  const notify = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  // Horloge client (évite tout warning d'hydratation Next.js)
  useEffect(() => {
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, []);

  // Synchroniser stripIdsRef pour les callbacks Realtime
  useEffect(() => {
    stripIdsRef.current = new Set(strips.map((s) => s.id));
  }, [strips]);

  // Session Supabase Auth
  useEffect(() => {
    if (!supabase) {
      setAuthLoading(false);
      return;
    }

    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session ?? null);
      setAuthLoading(false);
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession ?? null);
      setAuthLoading(false);
    });

    return () => {
      listener.subscription.unsubscribe();
    };
  }, [supabase]);

  // Chargement initial de la liste des compteurs
  const loadMeters = useCallback(async () => {
    if (!supabase || !session) return;
    const { data, error } = await supabase
      .from('meters')
      .select('*')
      .order('label', { ascending: true });

    if (error) {
      notify(`Erreur chargement compteurs : ${error.message}`);
      return;
    }

    const normalized = ((data ?? []) as Meter[]).map(normalizeMeter);
    setMeters(normalized);
    setSelectedMeterId((prev) =>
      prev && normalized.some((m) => m.id === prev) ? prev : normalized[0]?.id ?? null
    );
  }, [supabase, session, notify]);

  useEffect(() => {
    if (session) {
      loadMeters();
    } else {
      setMeters([]);
      setSelectedMeterId(null);
      setStrips([]);
      setOutlets([]);
      setRecentReadings([]);
      setRecharges([]);
      setPredictionInputs(null);
      setTopOutlets([]);
    }
  }, [session, loadMeters]);

  // Chargement du classement des appareils selon la période sélectionnée
  const loadTopOutlets = useCallback(
    async (meterId: string, days: 1 | 7 | 30) => {
      if (!supabase) return;
      const { data, error } = await supabase.rpc('get_meter_top_outlets', {
        p_meter_id: meterId,
        p_days: days,
      });

      if (!error && Array.isArray(data)) {
        setTopOutlets(
          data.map((item: TopOutletItem) => ({
            ...item,
            outlet_index: toNum(item.outlet_index),
            total_kwh: toNum(item.total_kwh),
          }))
        );
        return;
      }

      // Repli si la fonction RPC n'est pas encore déployée
      const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
      const { data: rawReadings } = await supabase
        .from('telemetry_readings')
        .select('outlet_id, energy_delta_kwh')
        .eq('meter_id', meterId)
        .not('outlet_id', 'is', null)
        .gte('recorded_at', sinceIso)
        .limit(1000);

      if (!rawReadings) return;
      const totals = new Map<string, number>();
      for (const r of rawReadings) {
        if (!r.outlet_id) continue;
        totals.set(r.outlet_id, (totals.get(r.outlet_id) ?? 0) + toNum(r.energy_delta_kwh));
      }
      setTopOutlets(
        outlets
          .map((o) => {
            const strip = strips.find((s) => s.id === o.strip_id);
            return {
              outlet_id: o.id,
              outlet_index: o.outlet_index,
              room_name: strip?.room_name ?? 'Rallonge',
              label: o.manual_label?.trim() || o.signature?.name || `Prise #${o.outlet_index}`,
              total_kwh: totals.get(o.id) ?? 0,
            };
          })
          .sort((a, b) => b.total_kwh - a.total_kwh)
      );
    },
    [supabase, outlets, strips]
  );

  // Chargement complet pour le compteur sélectionné
  const loadMeterDetails = useCallback(
    async (meterId: string) => {
      if (!supabase) return;
      setLoadingData(true);

      const [stripsRes, telemetryRes, rechargesRes, predRes] = await Promise.all([
        supabase
          .from('smart_strips')
          .select('*')
          .eq('meter_id', meterId)
          .order('room_name', { ascending: true }),
        supabase
          .from('telemetry_readings')
          .select('*')
          .eq('meter_id', meterId)
          .is('outlet_id', null)
          .order('recorded_at', { ascending: false })
          .limit(60),
        supabase
          .from('recharges')
          .select('*')
          .eq('meter_id', meterId)
          .order('created_at', { ascending: false })
          .limit(8),
        supabase.rpc('get_meter_prediction_inputs', { p_meter_id: meterId }),
      ]);

      if (stripsRes.error) {
        notify(`Erreur rallonges : ${stripsRes.error.message}`);
      }
      const nextStrips = (stripsRes.data ?? []) as SmartStrip[];
      setStrips(nextStrips);

      if (nextStrips.length > 0) {
        const { data: outletRows, error: outletErr } = await supabase
          .from('strip_outlets')
          .select(
            'id, strip_id, outlet_index, relay_on, detected_signature_id, manual_label, current_power_w, signature:appliance_signatures(id, name, load_type, nominal_power_w, typical_pf, min_inrush_ratio)'
          )
          .in(
            'strip_id',
            nextStrips.map((s) => s.id)
          )
          .order('outlet_index', { ascending: true });

        if (outletErr) {
          notify(`Erreur prises : ${outletErr.message}`);
        } else {
          setOutlets(((outletRows ?? []) as RawOutletRow[]).map(normalizeOutlet));
        }
      } else {
        setOutlets([]);
      }

      if (!telemetryRes.error && telemetryRes.data) {
        setRecentReadings((telemetryRes.data as TelemetryReading[]).map(normalizeTelemetry));
      }

      if (!rechargesRes.error && rechargesRes.data) {
        setRecharges((rechargesRes.data as Recharge[]).map(normalizeRecharge));
      }

      if (!predRes.error && Array.isArray(predRes.data) && predRes.data[0]) {
        const row = predRes.data[0] as PredictionInputs;
        setPredictionInputs({
          avg_power_24h_w: toNum(row.avg_power_24h_w),
          avg_power_7d_same_day_type_w: toNum(row.avg_power_7d_same_day_type_w),
          samples_24h: toNum(row.samples_24h),
          samples_7d: toNum(row.samples_7d),
        });
      } else {
        setPredictionInputs(null);
      }

      setLoadingData(false);
    },
    [supabase, notify]
  );

  useEffect(() => {
    if (!selectedMeter?.id) return;
    loadMeterDetails(selectedMeter.id);
  }, [selectedMeter?.id, loadMeterDetails]);

  useEffect(() => {
    if (!selectedMeter?.id || loadingData) return;
    loadTopOutlets(selectedMeter.id, rankDays);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMeter?.id, rankDays, loadingData]);

  // Pré-remplir le formulaire de paramètres quand on ouvre la modale
  useEffect(() => {
    if (!settingsOpen || !selectedMeter) return;
    setSettingsForm({
      phone_sms: selectedMeter.phone_sms ?? '',
      alert_hours_before: selectedMeter.alert_hours_before,
      auto_recharge_enabled: selectedMeter.auto_recharge_enabled,
      auto_recharge_threshold_kwh: selectedMeter.auto_recharge_threshold_kwh,
      auto_recharge_amount_fcfa: selectedMeter.auto_recharge_amount_fcfa,
      monthly_auto_cap_fcfa: selectedMeter.monthly_auto_cap_fcfa,
    });
  }, [settingsOpen, selectedMeter]);

  // Souscription Supabase Realtime
  useEffect(() => {
    if (!supabase || !selectedMeter?.id) return;

    const meterId = selectedMeter.id;
    setRealtimeStatus('connecting');

    const channel = supabase
      .channel(`iconso-meter-${meterId}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'meters', filter: `id=eq.${meterId}` },
        (payload) => {
          const updated = normalizeMeter(payload.new as Meter);
          setMeters((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'strip_outlets' },
        (payload) => {
          const incoming = payload.new as RawOutletRow;
          if (!stripIdsRef.current.has(incoming.strip_id)) return;
          setOutlets((prev) =>
            prev.map((o) =>
              o.id === incoming.id
                ? {
                    ...o,
                    relay_on: Boolean(incoming.relay_on),
                    manual_label: incoming.manual_label,
                    current_power_w: toNum(incoming.current_power_w),
                    detected_signature_id: incoming.detected_signature_id,
                  }
                : o
            )
          );
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'telemetry_readings',
          filter: `meter_id=eq.${meterId}`,
        },
        (payload) => {
          const row = normalizeTelemetry(payload.new as TelemetryReading);
          if (row.outlet_id === null) {
            setRecentReadings((prev) => [row, ...prev.filter((r) => r.id !== row.id)].slice(0, 60));
          } else {
            // Actualise aussi la puissance instantanée de la prise concernée
            setOutlets((prev) =>
              prev.map((o) =>
                o.id === row.outlet_id ? { ...o, current_power_w: row.power_w } : o
              )
            );
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'recharges',
          filter: `meter_id=eq.${meterId}`,
        },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const added = normalizeRecharge(payload.new as Recharge);
            setRecharges((prev) => [added, ...prev.filter((r) => r.id !== added.id)].slice(0, 8));
          } else if (payload.eventType === 'UPDATE') {
            const updated = normalizeRecharge(payload.new as Recharge);
            setRecharges((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
          }
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') setRealtimeStatus('live');
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          setRealtimeStatus('error');
        } else {
          setRealtimeStatus('connecting');
        }
      });

    return () => {
      supabase.removeChannel(channel);
    };
  }, [supabase, selectedMeter?.id]);

  // Actions utilisateur
  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setAuthError(null);
    setAuthSubmitting(true);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setAuthSubmitting(false);
    if (error) setAuthError(error.message);
  };

  const handleSignOut = async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
  };

  const handleToggleMeterRelay = async () => {
    if (!supabase || !selectedMeter || togglingMeter) return;
    const nextState = !selectedMeter.relay_on;

    if (nextState && selectedMeter.balance_kwh <= 0) {
      notify('Impossible de réactiver : le solde kWh est épuisé.');
      return;
    }

    setTogglingMeter(true);
    setMeters((prev) =>
      prev.map((m) => (m.id === selectedMeter.id ? { ...m, relay_on: nextState } : m))
    );

    const { error } = await supabase
      .from('meters')
      .update({ relay_on: nextState })
      .eq('id', selectedMeter.id);

    setTogglingMeter(false);
    if (error) {
      setMeters((prev) =>
        prev.map((m) => (m.id === selectedMeter.id ? { ...m, relay_on: !nextState } : m))
      );
      notify(`Échec commande relais principal : ${error.message}`);
    } else {
      notify(nextState ? 'Compteur principal réactivé.' : 'Compteur principal coupé.');
    }
  };

  const handleToggleOutletRelay = async (outlet: StripOutlet) => {
    if (!supabase || togglingOutlets.has(outlet.id)) return;
    const nextState = !outlet.relay_on;

    setTogglingOutlets((prev) => new Set(prev).add(outlet.id));
    setOutlets((prev) =>
      prev.map((o) =>
        o.id === outlet.id
          ? { ...o, relay_on: nextState, current_power_w: nextState ? o.current_power_w : 0 }
          : o
      )
    );

    const { error } = await supabase
      .from('strip_outlets')
      .update({ relay_on: nextState })
      .eq('id', outlet.id);

    setTogglingOutlets((prev) => {
      const next = new Set(prev);
      next.delete(outlet.id);
      return next;
    });

    if (error) {
      setOutlets((prev) =>
        prev.map((o) => (o.id === outlet.id ? { ...o, relay_on: outlet.relay_on } : o))
      );
      notify(`Échec commande prise #${outlet.outlet_index} : ${error.message}`);
    }
  };

  const handleSaveOutletLabel = async (outlet: StripOutlet) => {
    if (!supabase) return;
    const clean = editingLabel.trim();
    const prevLabel = outlet.manual_label;

    setOutlets((prev) =>
      prev.map((o) => (o.id === outlet.id ? { ...o, manual_label: clean || null } : o))
    );
    setEditingOutletId(null);

    const { error } = await supabase
      .from('strip_outlets')
      .update({ manual_label: clean || null })
      .eq('id', outlet.id);

    if (error) {
      setOutlets((prev) =>
        prev.map((o) => (o.id === outlet.id ? { ...o, manual_label: prevLabel } : o))
      );
      notify(`Erreur renommage : ${error.message}`);
    } else if (selectedMeter) {
      loadTopOutlets(selectedMeter.id, rankDays);
    }
  };

  const handleSubmitRecharge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase || !selectedMeter) return;
    const amount = Number(rechargeAmount);
    if (!Number.isFinite(amount) || amount < 100) {
      notify('Montant minimum : 100 FCFA.');
      return;
    }

    const energyKwh = Number((amount / selectedMeter.tariff_fcfa_per_kwh).toFixed(3));
    const providerRef = `WEB-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;

    setRechargeSaving(true);
    const { data, error } = await supabase
      .from('recharges')
      .insert({
        meter_id: selectedMeter.id,
        trigger_type: 'manual',
        amount_fcfa: amount,
        energy_kwh: energyKwh,
        provider_ref: providerRef,
        status: 'pending',
      })
      .select('*')
      .single();
    setRechargeSaving(false);

    if (error) {
      notify(`Erreur recharge : ${error.message}`);
      return;
    }

    if (data) {
      const created = normalizeRecharge(data as Recharge);
      setRecharges((prev) => [created, ...prev.filter((r) => r.id !== created.id)].slice(0, 8));
    }
    setRechargeOpen(false);
    notify(`Recharge de ${formatFcfa(amount)} enregistrée (en attente webhook).`);
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase || !selectedMeter) return;
    setSettingsSaving(true);

    const payload = {
      phone_sms: settingsForm.phone_sms.trim(),
      alert_hours_before: Math.max(1, Math.round(toNum(settingsForm.alert_hours_before, 24))),
      auto_recharge_enabled: settingsForm.auto_recharge_enabled,
      auto_recharge_threshold_kwh: Math.max(0.5, toNum(settingsForm.auto_recharge_threshold_kwh, 3)),
      auto_recharge_amount_fcfa: Math.max(500, toNum(settingsForm.auto_recharge_amount_fcfa, 2000)),
      monthly_auto_cap_fcfa: Math.max(1000, toNum(settingsForm.monthly_auto_cap_fcfa, 15000)),
    };

    const { error } = await supabase
      .from('meters')
      .update(payload)
      .eq('id', selectedMeter.id);

    setSettingsSaving(false);
    if (error) {
      notify(`Erreur sauvegarde : ${error.message}`);
      return;
    }

    setMeters((prev) =>
      prev.map((m) => (m.id === selectedMeter.id ? { ...m, ...payload } : m))
    );
    setSettingsOpen(false);
    notify('Paramètres SMS et recharge automatique enregistrés.');
  };

  // Données dérivées
  const latestReading = recentReadings[0] ?? null;
  const outletsPowerSumW = useMemo(
    () => outlets.reduce((sum, o) => sum + (o.relay_on ? o.current_power_w : 0), 0),
    [outlets]
  );
  const livePowerW = selectedMeter?.relay_on
    ? latestReading?.power_w ?? outletsPowerSumW
    : 0;

  const estimate = useMemo(() => {
    if (!selectedMeter) return null;
    return computeConsumptionEstimate(
      selectedMeter.balance_kwh,
      livePowerW,
      predictionInputs,
      nowMs || Date.now()
    );
  }, [selectedMeter, livePowerW, predictionInputs, nowMs]);

  const isMeterOnline = useMemo(() => {
    if (!selectedMeter?.last_seen_at || !nowMs) return false;
    return nowMs - new Date(selectedMeter.last_seen_at).getTime() < 90_000;
  }, [selectedMeter?.last_seen_at, nowMs]);

  const balanceReferenceKwh = selectedMeter
    ? Math.max(50, selectedMeter.balance_kwh, selectedMeter.auto_recharge_threshold_kwh * 2)
    : 50;
  const balancePct = selectedMeter
    ? Math.min(100, Math.max(0, (selectedMeter.balance_kwh / balanceReferenceKwh) * 100))
    : 0;
  const thresholdPct = selectedMeter
    ? Math.min(100, Math.max(0, (selectedMeter.auto_recharge_threshold_kwh / balanceReferenceKwh) * 100))
    : 0;
  const isLowBalance = Boolean(
    selectedMeter &&
      estimate &&
      (selectedMeter.balance_kwh <= selectedMeter.auto_recharge_threshold_kwh ||
        (estimate.hoursRemaining !== null &&
          estimate.hoursRemaining <= selectedMeter.alert_hours_before))
  );

  const maxRankKwh = Math.max(0.01, ...topOutlets.map((i) => i.total_kwh));

  // État 1 : variables d'environnement absentes
  if (!isSupabaseConfigured) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-white p-6 text-black">
        <div className="w-full max-w-md border border-black p-6">
          <h1 className="text-lg font-semibold tracking-tight">Configuration Supabase manquante</h1>
          <p className="mt-2 text-sm text-neutral-600">
            Renseigne <code className="font-mono text-black">NEXT_PUBLIC_SUPABASE_URL</code> et{' '}
            <code className="font-mono text-black">NEXT_PUBLIC_SUPABASE_ANON_KEY</code> dans{' '}
            <code className="font-mono text-black">.env.local</code> puis redémarre Next.js.
          </p>
        </div>
      </main>
    );
  }

  // État 2 : chargement auth
  if (authLoading) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-white text-black">
        <span className="font-mono text-xs uppercase tracking-widest text-neutral-500">
          Chargement I-conso…
        </span>
      </main>
    );
  }

  // État 3 : écran de connexion minimaliste (requis pour RLS)
  if (!session) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-white p-6 text-black">
        <div className="w-full max-w-sm border border-neutral-200 p-8">
          <div className="mb-8 flex items-center gap-2">
            <Zap className="h-5 w-5" strokeWidth={1.75} />
            <span className="text-base font-semibold tracking-tight">I-CONSO</span>
          </div>
          <h1 className="text-xl font-semibold tracking-tight">Connexion au tableau de bord</h1>
          <p className="mt-1 text-sm text-neutral-500">
            Suivi temps réel et contrôle des prises intelligentes.
          </p>
          <form onSubmit={handleSignIn} className="mt-6 space-y-4">
            <div>
              <label htmlFor="email" className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                Email
              </label>
              <input
                id="email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-1.5 w-full border border-neutral-300 bg-white px-3 py-2 text-sm text-black outline-none focus:border-black"
                placeholder="nom@exemple.com"
              />
            </div>
            <div>
              <label htmlFor="password" className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                Mot de passe
              </label>
              <input
                id="password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1.5 w-full border border-neutral-300 bg-white px-3 py-2 text-sm text-black outline-none focus:border-black"
              />
            </div>
            {authError && (
              <p className="border border-black bg-neutral-50 px-3 py-2 text-xs text-black">
                {authError}
              </p>
            )}
            <button
              type="submit"
              disabled={authSubmitting}
              className="w-full bg-black py-2.5 text-sm font-medium text-white transition-colors hover:bg-neutral-800 disabled:opacity-50"
            >
              {authSubmitting ? 'Connexion…' : 'Se connecter'}
            </button>
          </form>
        </div>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-white text-black">
      {/* Notification toast */}
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 flex items-center gap-3 bg-black px-4 py-3 text-xs font-medium text-white"
        >
          <span>{toast}</span>
          <button type="button" onClick={() => setToast(null)} aria-label="Fermer la notification">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* En-tête minimaliste */}
      <header className="border-b border-neutral-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2">
              <Zap className="h-5 w-5" strokeWidth={1.75} />
              <span className="text-sm font-semibold tracking-tight">I-CONSO</span>
            </div>

            {meters.length > 1 ? (
              <select
                value={selectedMeter?.id ?? ''}
                onChange={(e) => setSelectedMeterId(e.target.value)}
                className="border border-neutral-300 bg-white px-2.5 py-1 text-xs font-medium text-black outline-none focus:border-black"
                aria-label="Sélectionner un compteur"
              >
                {meters.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} ({m.device_uid})
                  </option>
                ))}
              </select>
            ) : selectedMeter ? (
              <span className="hidden border-l border-neutral-200 pl-4 font-mono text-xs text-neutral-500 sm:inline">
                {selectedMeter.label} · {selectedMeter.device_uid}
              </span>
            ) : null}

            <span className="inline-flex items-center gap-1.5 border border-neutral-200 px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider">
              <span
                className={[
                  'h-1.5 w-1.5 rounded-full',
                  realtimeStatus === 'live' ? 'bg-black' : 'bg-neutral-300',
                ].join(' ')}
              />
              {realtimeStatus === 'live'
                ? 'Temps réel'
                : realtimeStatus === 'error'
                ? 'Hors sync'
                : 'Connexion…'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {selectedMeter && (
              <>
                <button
                  type="button"
                  onClick={() => loadMeterDetails(selectedMeter.id)}
                  className="inline-flex items-center gap-1.5 border border-neutral-300 bg-white px-3 py-1.5 text-xs font-medium hover:border-black"
                  aria-label="Actualiser les données"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingData ? 'animate-spin' : ''}`} />
                  <span className="hidden sm:inline">Actualiser</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="inline-flex items-center gap-1.5 border border-neutral-300 bg-white px-3 py-1.5 text-xs font-medium hover:border-black"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Alertes &amp; Auto</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRechargeOpen(true)}
                  className="inline-flex items-center gap-1.5 bg-black px-3.5 py-1.5 text-xs font-medium text-white hover:bg-neutral-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Recharger
                </button>
              </>
            )}
            <button
              type="button"
              onClick={handleSignOut}
              className="inline-flex items-center border border-neutral-200 p-1.5 text-neutral-500 hover:border-black hover:text-black"
              aria-label="Déconnexion"
              title="Déconnexion"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-8 px-4 py-8 sm:px-6">
        {!selectedMeter ? (
          <div className="border border-neutral-200 p-10 text-center">
            <p className="text-sm font-medium">Aucun compteur rattaché à ce compte.</p>
            <p className="mt-1 text-xs text-neutral-500">
              Ajoute une ligne dans la table <code className="font-mono text-black">meters</code> avec ton{' '}
              <code className="font-mono text-black">owner_id</code> pour commencer.
            </p>
          </div>
        ) : (
          <>
            {/* Bandeau d'état discret */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-4 text-xs text-neutral-600">
              <div className="flex flex-wrap items-center gap-4">
                <span className="font-medium text-black">
                  {isMeterOnline ? 'Compteur en ligne' : 'Compteur hors ligne'}
                </span>
                <span className="font-mono tabular-nums">
                  Dernier signal : {formatRelativeTime(selectedMeter.last_seen_at, nowMs || Date.now())}
                </span>
                <span className="font-mono tabular-nums">
                  Tarif : {formatFcfa(selectedMeter.tariff_fcfa_per_kwh)}/kWh
                </span>
              </div>
              {selectedMeter.auto_recharge_enabled && (
                <span className="border border-black px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-black">
                  Auto-recharge active (&le; {selectedMeter.auto_recharge_threshold_kwh.toFixed(1)} kWh)
                </span>
              )}
            </div>

            {/* 3 indicateurs principaux : Solde | Prédiction | Compteur principal */}
            <section className="grid grid-cols-1 gap-px bg-neutral-200 md:grid-cols-3 border border-neutral-200">
              {/* Carte 1 : Solde kWh */}
              <div className="flex flex-col justify-between bg-white p-6">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium uppercase tracking-wider text-neutral-500">
                      Solde disponible
                    </span>
                    {selectedMeter.balance_kwh <= 0 ? (
                      <span className="bg-black px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-white">
                        Épuisé
                      </span>
                    ) : isLowBalance ? (
                      <span className="inline-flex items-center gap-1 border border-black px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-black">
                        <AlertTriangle className="h-3 w-3" />
                        Faible
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-3 font-mono text-4xl font-semibold tracking-tight tabular-nums">
                    {selectedMeter.balance_kwh.toFixed(3)}
                    <span className="ml-1.5 text-base font-normal text-neutral-500">kWh</span>
                  </div>
                  <p className="mt-1 font-mono text-xs text-neutral-500 tabular-nums">
                    &asymp; {formatFcfa(selectedMeter.balance_kwh * selectedMeter.tariff_fcfa_per_kwh)}
                  </p>
                </div>

                {/* Barre de progression minimaliste + repère seuil */}
                <div className="mt-6">
                  <div className="relative h-2 w-full bg-neutral-100">
                    <div
                      className="h-full bg-black transition-all duration-300"
                      style={{ width: `${balancePct}%` }}
                    />
                    <div
                      className="absolute top-[-3px] h-[14px] w-px bg-black"
                      style={{ left: `${thresholdPct}%` }}
                      title={`Seuil alerte / auto-recharge : ${selectedMeter.auto_recharge_threshold_kwh} kWh`}
                    />
                  </div>
                  <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-neutral-500 tabular-nums">
                    <span>0 kWh</span>
                    <span>Seuil {selectedMeter.auto_recharge_threshold_kwh.toFixed(1)} kWh</span>
                  </div>
                </div>
              </div>

              {/* Carte 2 : Temps restant estimé */}
              <div className="flex flex-col justify-between bg-white p-6">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium uppercase tracking-wider text-neutral-500">
                      Temps restant estimé
                    </span>
                    <Clock className="h-4 w-4 text-neutral-400" strokeWidth={1.75} />
                  </div>
                  <div className="mt-3 font-mono text-4xl font-semibold tracking-tight tabular-nums">
                    {estimate ? formatRemainingDuration(estimate.hoursRemaining) : '—'}
                  </div>
                  <p className="mt-1 text-xs text-neutral-600">
                    {estimate ? formatDepletionLabel(estimate.depletionDate, nowMs || Date.now()) : '—'}
                  </p>
                </div>

                <div className="mt-6 border-t border-neutral-100 pt-3 font-mono text-[11px] text-neutral-500 tabular-nums">
                  {estimate?.source === 'weighted' ? (
                    <div className="flex flex-wrap justify-between gap-2">
                      <span>Moy. pondérée : {Math.round(estimate.weightedPowerW)} W</span>
                      <span>
                        24h {Math.round(estimate.avg24hW)} W · 7j {Math.round(estimate.avg7dW)} W
                      </span>
                    </div>
                  ) : estimate?.source === '24h' ? (
                    <span>Basé sur les 24 dernières h : {Math.round(estimate.weightedPowerW)} W</span>
                  ) : estimate?.source === 'live' ? (
                    <span>Basé sur la charge actuelle : {Math.round(estimate.weightedPowerW)} W</span>
                  ) : estimate?.source === 'empty' ? (
                    <span>Recharge requise pour rétablir le courant.</span>
                  ) : (
                    <span>Aucune consommation active détectée.</span>
                  )}
                </div>
              </div>

              {/* Carte 3 : Disjoncteur / Compteur principal */}
              <div className="flex flex-col justify-between bg-white p-6">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium uppercase tracking-wider text-neutral-500">
                      Compteur principal
                    </span>
                    <MonoSwitch
                      checked={selectedMeter.relay_on}
                      disabled={togglingMeter}
                      label="Basculer le relais principal"
                      onToggle={handleToggleMeterRelay}
                    />
                  </div>
                  <div className="mt-3 font-mono text-4xl font-semibold tracking-tight tabular-nums">
                    {Math.round(livePowerW)}
                    <span className="ml-1.5 text-base font-normal text-neutral-500">W</span>
                  </div>
                  <p className="mt-1 text-xs text-neutral-600">
                    Relais {selectedMeter.relay_on ? 'fermé (alimentation active)' : 'ouvert (alimentation coupée)'}
                  </p>
                </div>

                <div className="mt-6 grid grid-cols-3 gap-2 border-t border-neutral-100 pt-3 font-mono text-[11px] tabular-nums">
                  <div>
                    <span className="block text-neutral-400">Tension</span>
                    <span className="text-black">
                      {latestReading?.voltage_v !== null && latestReading?.voltage_v !== undefined
                        ? `${latestReading.voltage_v.toFixed(1)} V`
                        : '—'}
                    </span>
                  </div>
                  <div>
                    <span className="block text-neutral-400">Courant</span>
                    <span className="text-black">
                      {latestReading?.current_a !== null && latestReading?.current_a !== undefined
                        ? `${latestReading.current_a.toFixed(2)} A`
                        : '—'}
                    </span>
                  </div>
                  <div>
                    <span className="block text-neutral-400">cos φ</span>
                    <span className="text-black">
                      {latestReading?.power_factor !== null && latestReading?.power_factor !== undefined
                        ? latestReading.power_factor.toFixed(2)
                        : '—'}
                    </span>
                  </div>
                </div>
              </div>
            </section>

            {/* Courbe temps réel */}
            <section className="border border-neutral-200 p-6">
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-sm font-semibold tracking-tight">Puissance instantanée</h2>
                <span className="font-mono text-[11px] uppercase tracking-wider text-neutral-500">
                  Flux MQTT → Supabase
                </span>
              </div>
              <PowerSparkline readings={recentReadings} />
            </section>

            {/* Contrôle des prises des rallonges intelligentes */}
            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold tracking-tight">Rallonges intelligentes &amp; prises</h2>
                  <p className="text-xs text-neutral-500">
                    Commande individuelle à distance et identification des appareils branchés.
                  </p>
                </div>
                <span className="font-mono text-xs text-neutral-600 tabular-nums">
                  Total prises : {Math.round(outletsPowerSumW)} W
                </span>
              </div>

              {strips.length === 0 ? (
                <div className="border border-dashed border-neutral-200 p-8 text-center text-xs text-neutral-500">
                  Aucune rallonge intelligente associée à ce compteur.
                </div>
              ) : (
                <div className="space-y-6">
                  {strips.map((strip) => {
                    const stripOutlets = outlets.filter((o) => o.strip_id === strip.id);
                    const stripTotalW = stripOutlets.reduce(
                      (acc, o) => acc + (o.relay_on ? o.current_power_w : 0),
                      0
                    );

                    return (
                      <div key={strip.id} className="border border-neutral-200">
                        <div className="flex items-center justify-between border-b border-neutral-200 bg-neutral-50 px-5 py-3">
                          <div className="flex items-center gap-2.5">
                            <PlugZap className="h-4 w-4 text-black" strokeWidth={1.75} />
                            <span className="text-sm font-medium">{strip.room_name}</span>
                            <span className="font-mono text-[11px] text-neutral-500">
                              {strip.device_uid}
                            </span>
                          </div>
                          <span className="font-mono text-xs font-medium tabular-nums">
                            {Math.round(stripTotalW)} W
                          </span>
                        </div>

                        <div className="divide-y divide-neutral-200">
                          {stripOutlets.length === 0 ? (
                            <div className="px-5 py-6 text-xs text-neutral-500">
                              Aucune prise déclarée sur cette rallonge.
                            </div>
                          ) : (
                            stripOutlets.map((outlet) => {
                              const resolvedName =
                                outlet.manual_label?.trim() ||
                                outlet.signature?.name ||
                                'Appareil non identifié';
                              const sharePct =
                                stripTotalW > 0 && outlet.relay_on
                                  ? Math.min(100, (outlet.current_power_w / stripTotalW) * 100)
                                  : 0;
                              const isEditing = editingOutletId === outlet.id;
                              const isBusy = togglingOutlets.has(outlet.id);
                              const needsConfirmation =
                                !outlet.manual_label?.trim() && outlet.current_power_w > 5;

                              return (
                                <div
                                  key={outlet.id}
                                  className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="inline-flex h-5 w-5 items-center justify-center border border-neutral-300 font-mono text-[11px] tabular-nums">
                                        {outlet.outlet_index}
                                      </span>

                                      {isEditing ? (
                                        <div className="flex items-center gap-1.5">
                                          <input
                                            type="text"
                                            value={editingLabel}
                                            onChange={(e) => setEditingLabel(e.target.value)}
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter') handleSaveOutletLabel(outlet);
                                              if (e.key === 'Escape') setEditingOutletId(null);
                                            }}
                                            placeholder="Ex: Réfrigérateur"
                                            className="border border-black px-2 py-0.5 text-sm outline-none"
                                            autoFocus
                                          />
                                          <button
                                            type="button"
                                            onClick={() => handleSaveOutletLabel(outlet)}
                                            className="bg-black p-1 text-white"
                                            aria-label="Enregistrer le nom"
                                          >
                                            <Check className="h-3.5 w-3.5" />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setEditingOutletId(null)}
                                            className="border border-neutral-300 p-1 text-black"
                                            aria-label="Annuler"
                                          >
                                            <X className="h-3.5 w-3.5" />
                                          </button>
                                        </div>
                                      ) : (
                                        <>
                                          <span
                                            className={[
                                              'truncate text-sm font-medium',
                                              !outlet.relay_on ? 'text-neutral-400 line-through' : 'text-black',
                                            ].join(' ')}
                                          >
                                            {resolvedName}
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setEditingOutletId(outlet.id);
                                              setEditingLabel(
                                                outlet.manual_label ?? outlet.signature?.name ?? ''
                                              );
                                            }}
                                            className="text-neutral-400 hover:text-black"
                                            aria-label={`Renommer la prise ${outlet.outlet_index}`}
                                          >
                                            <Pencil className="h-3.5 w-3.5" />
                                          </button>
                                          {needsConfirmation && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setEditingOutletId(outlet.id);
                                                setEditingLabel(outlet.signature?.name ?? '');
                                              }}
                                              className="border border-black px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider hover:bg-black hover:text-white"
                                            >
                                              Confirmer ?
                                            </button>
                                          )}
                                        </>
                                      )}
                                    </div>

                                    <div className="mt-1.5 flex items-center gap-3 text-[11px] text-neutral-500">
                                      <span>{loadTypeLabel(outlet.signature?.load_type)}</span>
                                      {outlet.signature?.typical_pf !== null &&
                                        outlet.signature?.typical_pf !== undefined && (
                                          <span className="font-mono tabular-nums">
                                            cos φ {toNum(outlet.signature.typical_pf).toFixed(2)}
                                          </span>
                                        )}
                                      {outlet.relay_on && stripTotalW > 0 && (
                                        <span className="font-mono tabular-nums">
                                          {Math.round(sharePct)} % de la rallonge
                                        </span>
                                      )}
                                    </div>

                                    {/* Mini barre de part énergétique */}
                                    <div className="mt-2 h-1 w-full max-w-xs bg-neutral-100">
                                      <div
                                        className="h-full bg-black transition-all duration-300"
                                        style={{ width: `${sharePct}%` }}
                                      />
                                    </div>
                                  </div>

                                  <div className="flex items-center justify-between gap-6 sm:justify-end">
                                    <div className="text-right">
                                      <div className="font-mono text-lg font-semibold tabular-nums">
                                        {outlet.relay_on ? Math.round(outlet.current_power_w) : 0}
                                        <span className="ml-1 text-xs font-normal text-neutral-500">W</span>
                                      </div>
                                      <div className="font-mono text-[10px] uppercase tracking-wider text-neutral-500">
                                        {outlet.relay_on ? 'Actif' : 'Coupé'}
                                      </div>
                                    </div>

                                    <MonoSwitch
                                      checked={outlet.relay_on}
                                      disabled={isBusy}
                                      label={`Basculer la prise ${outlet.outlet_index}`}
                                      onToggle={() => handleToggleOutletRelay(outlet)}
                                    />
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Classement énergivore + historique recharges */}
            <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {/* Top consommateurs */}
              <div className="border border-neutral-200 p-6">
                <div className="mb-5 flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold tracking-tight">Appareils les plus énergivores</h2>
                  <div className="inline-flex border border-neutral-200">
                    {([1, 7, 30] as const).map((days) => (
                      <button
                        key={days}
                        type="button"
                        onClick={() => setRankDays(days)}
                        className={[
                          'px-2.5 py-1 font-mono text-[11px] transition-colors',
                          rankDays === days
                            ? 'bg-black text-white'
                            : 'bg-white text-neutral-600 hover:text-black',
                        ].join(' ')}
                      >
                        {days === 1 ? '24h' : `${days}j`}
                      </button>
                    ))}
                  </div>
                </div>

                {topOutlets.length === 0 ? (
                  <p className="text-xs text-neutral-500">
                    Aucune mesure par prise enregistrée sur cette période.
                  </p>
                ) : (
                  <ul className="space-y-4">
                    {topOutlets.slice(0, 6).map((item) => {
                      const pct = Math.min(100, (item.total_kwh / maxRankKwh) * 100);
                      return (
                        <li key={item.outlet_id}>
                          <div className="flex items-baseline justify-between gap-2 text-xs">
                            <span className="truncate font-medium">
                              {item.label}{' '}
                              <span className="font-normal text-neutral-400">· {item.room_name}</span>
                            </span>
                            <span className="shrink-0 font-mono tabular-nums text-neutral-700">
                              {item.total_kwh.toFixed(2)} kWh (
                              {formatFcfa(item.total_kwh * selectedMeter.tariff_fcfa_per_kwh)})
                            </span>
                          </div>
                          <div className="mt-1.5 h-1.5 w-full bg-neutral-100">
                            <div className="h-full bg-black" style={{ width: `${pct}%` }} />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {/* Historique des recharges */}
              <div className="border border-neutral-200 p-6">
                <div className="mb-5 flex items-center justify-between">
                  <h2 className="text-sm font-semibold tracking-tight">Dernières recharges</h2>
                  <button
                    type="button"
                    onClick={() => setRechargeOpen(true)}
                    className="text-xs underline underline-offset-4 hover:text-neutral-600"
                  >
                    Nouvelle recharge
                  </button>
                </div>

                {recharges.length === 0 ? (
                  <p className="text-xs text-neutral-500">Aucune recharge enregistrée.</p>
                ) : (
                  <div className="divide-y divide-neutral-200">
                    {recharges.map((r) => (
                      <div key={r.id} className="flex items-center justify-between py-3 text-xs">
                        <div>
                          <div className="font-mono font-medium tabular-nums">
                            {formatFcfa(r.amount_fcfa)} · +{r.energy_kwh.toFixed(3)} kWh
                          </div>
                          <div className="mt-0.5 text-[11px] text-neutral-500">
                            {r.trigger_type === 'auto' ? 'Recharge auto' : 'Manuelle'} ·{' '}
                            {new Date(r.created_at).toLocaleDateString('fr-FR', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </div>
                        </div>
                        <span
                          className={[
                            'px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider',
                            r.status === 'confirmed'
                              ? 'bg-black text-white'
                              : r.status === 'failed'
                              ? 'border border-black text-black line-through'
                              : 'border border-neutral-300 text-neutral-600',
                          ].join(' ')}
                        >
                          {r.status === 'confirmed'
                            ? 'Confirmée'
                            : r.status === 'failed'
                            ? 'Échec'
                            : 'En attente'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </>
        )}
      </main>

      {/* Modale Recharge manuelle */}
      {rechargeOpen && selectedMeter && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md border border-black bg-white p-6">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold tracking-tight">Recharger le compteur</h3>
              <button type="button" onClick={() => setRechargeOpen(false)} aria-label="Fermer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-1 text-xs text-neutral-500">
              Crée une demande <code className="font-mono text-black">pending</code> validée par le webhook Mobile Money avant crédit réel sur l&apos;ESP32.
            </p>

            <form onSubmit={handleSubmitRecharge} className="mt-5 space-y-4">
              <div className="grid grid-cols-4 gap-2">
                {['1000', '2000', '5000', '10000'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setRechargeAmount(preset)}
                    className={[
                      'border py-2 font-mono text-xs tabular-nums',
                      rechargeAmount === preset
                        ? 'border-black bg-black text-white'
                        : 'border-neutral-300 bg-white text-black hover:border-black',
                    ].join(' ')}
                  >
                    {Number(preset).toLocaleString('fr-FR')}
                  </button>
                ))}
              </div>

              <div>
                <label className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                  Montant (FCFA)
                </label>
                <input
                  type="number"
                  min={100}
                  step={100}
                  required
                  value={rechargeAmount}
                  onChange={(e) => setRechargeAmount(e.target.value)}
                  className="mt-1.5 w-full border border-neutral-300 bg-white px-3 py-2 font-mono text-sm outline-none focus:border-black"
                />
                <p className="mt-1.5 font-mono text-xs text-neutral-500 tabular-nums">
                  Équivalent estimé :{' '}
                  {(
                    Math.max(0, Number(rechargeAmount) || 0) / selectedMeter.tariff_fcfa_per_kwh
                  ).toFixed(3)}{' '}
                  kWh
                </p>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRechargeOpen(false)}
                  className="border border-neutral-300 px-4 py-2 text-xs font-medium hover:border-black"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={rechargeSaving}
                  className="inline-flex items-center gap-1.5 bg-black px-4 py-2 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-50"
                >
                  <Power className="h-3.5 w-3.5" />
                  {rechargeSaving ? 'Envoi…' : 'Initier la recharge'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modale Alertes SMS & Recharge automatique */}
      {settingsOpen && selectedMeter && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md border border-black bg-white p-6">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold tracking-tight">Alertes SMS &amp; Recharge auto</h3>
              <button type="button" onClick={() => setSettingsOpen(false)} aria-label="Fermer">
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveSettings} className="mt-5 space-y-4">
              <div>
                <label className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                  Numéro SMS de rappel
                </label>
                <input
                  type="tel"
                  required
                  value={settingsForm.phone_sms}
                  onChange={(e) => setSettingsForm({ ...settingsForm, phone_sms: e.target.value })}
                  placeholder="+226XXXXXXXX"
                  className="mt-1.5 w-full border border-neutral-300 px-3 py-2 font-mono text-sm outline-none focus:border-black"
                />
              </div>

              <div>
                <label className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                  Alerter avant coupure (heures)
                </label>
                <input
                  type="number"
                  min={1}
                  max={168}
                  value={settingsForm.alert_hours_before}
                  onChange={(e) =>
                    setSettingsForm({
                      ...settingsForm,
                      alert_hours_before: Number(e.target.value),
                    })
                  }
                  className="mt-1.5 w-full border border-neutral-300 px-3 py-2 font-mono text-sm outline-none focus:border-black"
                />
              </div>

              <div className="flex items-center justify-between border-y border-neutral-200 py-3">
                <div>
                  <span className="block text-sm font-medium">Recharge automatique</span>
                  <span className="text-xs text-neutral-500">
                    Déclenchée sous le seuil, dans la limite du plafond mensuel.
                  </span>
                </div>
                <MonoSwitch
                  checked={settingsForm.auto_recharge_enabled}
                  label="Activer la recharge automatique"
                  onToggle={() =>
                    setSettingsForm({
                      ...settingsForm,
                      auto_recharge_enabled: !settingsForm.auto_recharge_enabled,
                    })
                  }
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                    Seuil (kWh)
                  </label>
                  <input
                    type="number"
                    min={0.5}
                    step={0.5}
                    value={settingsForm.auto_recharge_threshold_kwh}
                    onChange={(e) =>
                      setSettingsForm({
                        ...settingsForm,
                        auto_recharge_threshold_kwh: Number(e.target.value),
                      })
                    }
                    className="mt-1.5 w-full border border-neutral-300 px-3 py-2 font-mono text-sm outline-none focus:border-black"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                    Recharge (FCFA)
                  </label>
                  <input
                    type="number"
                    min={500}
                    step={500}
                    value={settingsForm.auto_recharge_amount_fcfa}
                    onChange={(e) =>
                      setSettingsForm({
                        ...settingsForm,
                        auto_recharge_amount_fcfa: Number(e.target.value),
                      })
                    }
                    className="mt-1.5 w-full border border-neutral-300 px-3 py-2 font-mono text-sm outline-none focus:border-black"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium uppercase tracking-wider text-neutral-600">
                  Plafond mensuel automatique (FCFA)
                </label>
                <input
                  type="number"
                  min={1000}
                  step={1000}
                  value={settingsForm.monthly_auto_cap_fcfa}
                  onChange={(e) =>
                    setSettingsForm({
                      ...settingsForm,
                      monthly_auto_cap_fcfa: Number(e.target.value),
                    })
                  }
                  className="mt-1.5 w-full border border-neutral-300 px-3 py-2 font-mono text-sm outline-none focus:border-black"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="border border-neutral-300 px-4 py-2 text-xs font-medium hover:border-black"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={settingsSaving}
                  className="bg-black px-4 py-2 text-xs font-medium text-white hover:bg-neutral-800 disabled:opacity-50"
                >
                  {settingsSaving ? 'Enregistrement…' : 'Enregistrer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}