'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import {
  FAULT_CATEGORY_LABELS,
  FAULT_STATUS_LABELS,
  formatKwh,
  formatRelativeTime,
  formatWatts,
  getSupabase,
  isMeterOnline,
  presenceLabel,
  type AlertItem,
  type CircuitCode,
  type DetectedEvent,
  type FaultCategory,
  type FaultPriority,
  type FaultReport,
  type HourlyProfile,
  type Meter,
  type MeterCircuit,
  type Profile,
  type QuotaRequest,
} from '../../lib/iconsoClient';
import { AuthGate } from './AuthGate';
import {
  AlertIcon,
  BellIcon,
  BoltIcon,
  BulbIcon,
  FanIcon,
  LockIcon,
  LogOutIcon,
  PlugIcon,
  RefreshIcon,
} from './Icons';

type AppTab = 'overview' | 'alerts' | 'activity' | 'support';
type SupportTab = 'fault' | 'quota';

const VALID_TABS: readonly AppTab[] = ['overview', 'alerts', 'activity', 'support'];

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

export function StudentApp() {
  const [authReady, setAuthReady] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);

  const [activeTab, setActiveTab] = useState<AppTab>('overview');
  const [supportTab, setSupportTab] = useState<SupportTab>('fault');

  const [dormMeters, setDormMeters] = useState<Meter[]>([]);
  const [selectedMeterId, setSelectedMeterId] = useState<string | null>(null);
  const [campusAvgRpc, setCampusAvgRpc] = useState<number | null>(null);
  const [circuits, setCircuits] = useState<MeterCircuit[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [events, setEvents] = useState<DetectedEvent[]>([]);
  const [requests, setRequests] = useState<QuotaRequest[]>([]);
  const [faultReports, setFaultReports] = useState<FaultReport[]>([]);
  const [faultLoadError, setFaultLoadError] = useState(false);
  const [hourly, setHourly] = useState<HourlyProfile[]>([]);

  const [loadingData, setLoadingData] = useState(false);
  const [busyCircuit, setBusyCircuit] = useState<CircuitCode | null>(null);
  const [busyAlertId, setBusyAlertId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [reqKwh, setReqKwh] = useState('15');
  const [reqReason, setReqReason] = useState('');
  const [reqBusy, setReqBusy] = useState(false);

  const [faultCategory, setFaultCategory] = useState<FaultCategory>('eclairage');
  const [faultPriority, setFaultPriority] = useState<FaultPriority>('normale');
  const [faultDescription, setFaultDescription] = useState('');
  const [faultBusy, setFaultBusy] = useState(false);

  const [notifPerm, setNotifPerm] = useState<string>('default');
  const [nowMs, setNowMs] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const seenAlertsRef = useRef<Set<string>>(new Set());
  const swRegRef = useRef<ServiceWorkerRegistration | null>(null);

  const selectTab = useCallback((tab: AppTab) => {
    setActiveTab(tab);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', tab);
      window.history.replaceState({}, '', url.toString());
    }
  }, []);

  const selectedMeter = useMemo(
    () => dormMeters.find((m) => m.id === selectedMeterId) ?? dormMeters[0] ?? null,
    [dormMeters, selectedMeterId]
  );

  const campusAvgMonth = useMemo(() => {
    if (campusAvgRpc !== null && campusAvgRpc > 0) return campusAvgRpc;
    const active = dormMeters.filter((m) => Number(m.month_kwh) > 0);
    if (active.length < 2) return null;
    return active.reduce((acc, m) => acc + Number(m.month_kwh), 0) / active.length;
  }, [campusAvgRpc, dormMeters]);

  const hourlyBars = useMemo(() => {
    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      powerSum: 0,
      probSum: 0,
      count: 0,
    }));
    for (const row of hourly) {
      if (row.hour_of_day >= 0 && row.hour_of_day <= 23) {
        buckets[row.hour_of_day].powerSum += Number(row.avg_power_w);
        buckets[row.hour_of_day].probSum += Number(row.presence_prob);
        buckets[row.hour_of_day].count += 1;
      }
    }
    const items = buckets.map((b) => ({
      hour: b.hour,
      avgW: b.count > 0 ? b.powerSum / b.count : 0,
      prob: b.count > 0 ? b.probSum / b.count : 0,
    }));
    const maxW = Math.max(50, ...items.map((x) => x.avgW));
    return { items, maxW };
  }, [hourly]);

  const showNotice = useCallback((type: 'ok' | 'err', text: string) => {
    setFeedback({ type, text });
    window.setTimeout(() => {
      setFeedback((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  const triggerLocalNotification = useCallback((item: AlertItem) => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;
    const tag = item.alert_type || item.id;
    if (swRegRef.current) {
      void swRegRef.current.showNotification(item.title, {
        body: item.message,
        icon: '/icon-192.png?v=2',
        badge: '/icon-192.png?v=2',
        tag,
      });
    } else {
      new Notification(item.title, { body: item.message, icon: '/icon-192.png?v=2', tag });
    }
  }, []);

  const checkSession = useCallback(async () => {
    const sb = getSupabase();
    if (!sb) {
      setAuthReady(true);
      return;
    }
    const { data } = await sb.auth.getSession();
    setUserId(data.session?.user.id ?? null);
    setAuthReady(true);
  }, []);

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 15000);
    if (typeof window !== 'undefined') {
      const tabParam = new URLSearchParams(window.location.search).get('tab');
      if (tabParam && VALID_TABS.includes(tabParam as AppTab)) {
        setActiveTab(tabParam as AppTab);
      }
      if ('Notification' in window) {
        setNotifPerm(Notification.permission);
      }
    }
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => {
          swRegRef.current = reg;
        })
        .catch(() => {
          // Non bloquant en développement local
        });
    }
    void checkSession();
    const sb = getSupabase();
    if (!sb) {
      return () => window.clearInterval(timer);
    }
    const { data: sub } = sb.auth.onAuthStateChange((_ev, session) => {
      setUserId(session?.user.id ?? null);
      setAuthReady(true);
    });
    return () => {
      window.clearInterval(timer);
      sub.subscription.unsubscribe();
    };
  }, [checkSession]);

  const loadMeters = useCallback(async (uid: string) => {
    const sb = getSupabase();
    if (!sb) return;
    setLoadingData(true);
    const [{ data: profData }, { data: meterData }, avgRes] = await Promise.all([
      sb.from('profiles').select('id, role, full_name, building, room_label, phone').eq('id', uid).maybeSingle(),
      sb
        .from('meters')
        .select('*')
        .eq('zone_type', 'dorm_room')
        .order('is_simulated', { ascending: true })
        .order('device_uid', { ascending: true }),
      sb.rpc('get_campus_average_kwh'),
    ]);

    const prof = (profData as Profile | null) ?? null;
    setProfile(prof);

    if (!avgRes.error && avgRes.data !== null && avgRes.data !== undefined) {
      const n = Number(avgRes.data);
      setCampusAvgRpc(Number.isFinite(n) ? n : null);
    }

    const rows = (meterData as Meter[] | null) ?? [];
    setDormMeters(rows);
    if (rows.length > 0) {
      setSelectedMeterId((prev) => {
        if (prev && rows.some((r) => r.id === prev)) return prev;
        const owned = rows.find((r) => r.owner_id === uid);
        return owned ? owned.id : rows[0].id;
      });
    } else {
      setSelectedMeterId(null);
    }
    setLoadingData(false);
  }, []);

  const loadMeterDetails = useCallback(async (meterId: string) => {
    const sb = getSupabase();
    if (!sb) return;
    const [cirRes, alertRes, evRes, reqRes, faultRes, hrRes] = await Promise.all([
      sb.from('meter_circuits').select('*').eq('meter_id', meterId).order('code', { ascending: true }),
      sb
        .from('alerts')
        .select('*')
        .eq('meter_id', meterId)
        .in('audience', ['student', 'both'])
        .order('created_at', { ascending: false })
        .limit(15),
      sb
        .from('detected_events')
        .select('*')
        .eq('meter_id', meterId)
        .order('detected_at', { ascending: false })
        .limit(8),
      sb
        .from('quota_requests')
        .select('*')
        .eq('meter_id', meterId)
        .order('created_at', { ascending: false })
        .limit(5),
      sb
        .from('fault_reports')
        .select('*')
        .eq('meter_id', meterId)
        .order('created_at', { ascending: false })
        .limit(15),
      sb
        .from('room_hourly_profiles')
        .select('meter_id, day_of_week, hour_of_day, avg_power_w, presence_prob, samples')
        .eq('meter_id', meterId),
    ]);

    if (cirRes.error) {
      showNotice('err', `Lecture des circuits impossible : ${cirRes.error.message}`);
    }
    setCircuits((cirRes.data as MeterCircuit[] | null) ?? []);
    const nextAlerts = (alertRes.data as AlertItem[] | null) ?? [];
    for (const a of nextAlerts) seenAlertsRef.current.add(a.id);
    setAlerts(nextAlerts);
    setEvents((evRes.data as DetectedEvent[] | null) ?? []);
    setRequests((reqRes.data as QuotaRequest[] | null) ?? []);
    setFaultLoadError(Boolean(faultRes.error));
    setFaultReports((faultRes.data as FaultReport[] | null) ?? []);
    setHourly((hrRes.data as HourlyProfile[] | null) ?? []);
  }, [showNotice]);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const sb = getSupabase();
      if (!sb) return;
      if (selectedMeterId) {
        const [meterRes, avgRes] = await Promise.all([
          sb.from('meters').select('*').eq('id', selectedMeterId).maybeSingle(),
          sb.rpc('get_campus_average_kwh'),
          loadMeterDetails(selectedMeterId),
        ]);
        if (meterRes.error) {
          showNotice('err', `Actualisation impossible : ${meterRes.error.message}`);
          return;
        }
        if (meterRes.data) {
          const updated = meterRes.data as Meter;
          setDormMeters((prev) => prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
        }
        if (!avgRes.error && avgRes.data != null && Number.isFinite(Number(avgRes.data))) {
          setCampusAvgRpc(Number(avgRes.data));
        }
        showNotice('ok', 'Données actualisées.');
      } else if (userId) {
        await loadMeters(userId);
        showNotice('ok', 'Données actualisées.');
      }
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Actualisation impossible.');
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, selectedMeterId, userId, loadMeterDetails, loadMeters, showNotice]);

  useEffect(() => {
    if (!userId) return;
    void loadMeters(userId);
  }, [userId, loadMeters]);

  useEffect(() => {
    if (!selectedMeterId) return;
    const sb = getSupabase();
    if (!sb) return;

    seenAlertsRef.current.clear();
    void loadMeterDetails(selectedMeterId);

    const ch = sb
      .channel(`iconso-student-${selectedMeterId}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'meters', filter: `id=eq.${selectedMeterId}` },
        (payload) => {
          const updated = payload.new as Meter;
          setDormMeters((prev) => prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'meter_circuits', filter: `meter_id=eq.${selectedMeterId}` },
        (payload) => {
          const row = payload.new as MeterCircuit;
          if (!row?.id) return;
          setCircuits((prev) => {
            const exists = prev.some((c) => c.id === row.id);
            return exists ? prev.map((c) => (c.id === row.id ? row : c)) : [...prev, row];
          });
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'alerts', filter: `meter_id=eq.${selectedMeterId}` },
        (payload) => {
          const row = payload.new as AlertItem;
          if (!row?.id || (row.audience !== 'student' && row.audience !== 'both')) return;
          if (payload.eventType === 'INSERT' && !seenAlertsRef.current.has(row.id)) {
            seenAlertsRef.current.add(row.id);
            triggerLocalNotification(row);
          }
          setAlerts((prev) => {
            const exists = prev.some((a) => a.id === row.id);
            if (exists) return prev.map((a) => (a.id === row.id ? row : a));
            return [row, ...prev].slice(0, 15);
          });
        }
      )
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'detected_events', filter: `meter_id=eq.${selectedMeterId}` },
        (payload) => {
          const row = payload.new as DetectedEvent;
          if (!row?.id) return;
          setEvents((prev) => [row, ...prev].slice(0, 8));
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'quota_requests', filter: `meter_id=eq.${selectedMeterId}` },
        () => {
          void sb
            .from('quota_requests')
            .select('*')
            .eq('meter_id', selectedMeterId)
            .order('created_at', { ascending: false })
            .limit(5)
            .then(({ data }) => setRequests((data as QuotaRequest[] | null) ?? []));
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'fault_reports', filter: `meter_id=eq.${selectedMeterId}` },
        (payload) => {
          if (payload.eventType === 'DELETE') {
            const oldId = (payload.old as { id?: string })?.id;
            if (oldId) setFaultReports((prev) => prev.filter((f) => f.id !== oldId));
            return;
          }
          const row = payload.new as FaultReport;
          if (!row?.id) return;
          setFaultReports((prev) => {
            const exists = prev.some((f) => f.id === row.id);
            return exists ? prev.map((f) => (f.id === row.id ? row : f)) : [row, ...prev].slice(0, 15);
          });
        }
      )
      .subscribe();

    return () => {
      void sb.removeChannel(ch);
    };
  }, [selectedMeterId, loadMeterDetails, triggerLocalNotification]);

  async function enableNotifications() {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      showNotice('err', 'Notifications non prises en charge sur ce navigateur.');
      return;
    }
    const perm = await Notification.requestPermission();
    setNotifPerm(perm);
    if (perm === 'granted') {
      const vapidKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
      const sb = getSupabase();
      const { data: sess } = sb ? await sb.auth.getSession() : { data: { session: null } };
      if (vapidKey && swRegRef.current && sess.session?.access_token) {
        try {
          const existing = await swRegRef.current.pushManager.getSubscription();
          const sub =
            existing ??
            (await swRegRef.current.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: urlBase64ToUint8Array(vapidKey),
            }));
          await fetch('/api/push/subscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${sess.session.access_token}`,
            },
            body: JSON.stringify({ subscription: sub.toJSON(), meterId: selectedMeter?.id ?? null }),
          });
          showNotice('ok', 'Notifications Push téléphone activées.');
        } catch {
          showNotice('ok', 'Alertes navigateur activées (Push VAPID non actif).');
        }
      } else {
        showNotice('ok', 'Alertes navigateur activées.');
      }
    } else {
      showNotice('err', 'Permission refusée — active les notifications dans les réglages.');
    }
  }

  async function toggleCircuit(code: 'lighting' | 'fan', nextOn: boolean) {
    if (!selectedMeter) return;
    const sb = getSupabase();
    if (!sb) return;
    setBusyCircuit(code);
    const { error } = await sb.rpc('student_set_circuit', {
      p_meter_id: selectedMeter.id,
      p_circuit_code: code,
      p_relay_on: nextOn,
    });
    setBusyCircuit(null);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    let confirmed = circuits.some((c) => c.code === code);
    if (confirmed) {
      setCircuits((prev) => prev.map((c) => (c.code === code ? { ...c, relay_on: nextOn } : c)));
    } else {
      const { data: freshRows } = await sb
        .from('meter_circuits')
        .select('*')
        .eq('meter_id', selectedMeter.id)
        .order('code', { ascending: true });
      const list = (freshRows as MeterCircuit[] | null) ?? [];
      setCircuits(list);
      confirmed = list.some((c) => c.code === code && c.relay_on === nextOn);
    }
    if (!confirmed) {
      showNotice(
        'err',
        `Commande envoyée, mais le circuit « ${code} » est introuvable ou inaccessible dans meter_circuits.`
      );
      return;
    }
    showNotice('ok', `${code === 'lighting' ? 'Éclairage' : 'Brasseur'} ${nextOn ? 'allumé' : 'coupé'}.`);
  }

  async function respondAlert(
    alertId: string,
    feedbackChoice: 'confirmed_absent' | 'still_present' | 'dismissed',
    turnOff: boolean
  ) {
    const sb = getSupabase();
    if (!sb) return;
    setBusyAlertId(alertId);
    const { error } = await sb.rpc('student_respond_alert', {
      p_alert_id: alertId,
      p_feedback: feedbackChoice,
      p_turn_off_circuits: turnOff,
    });
    setBusyAlertId(null);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    setAlerts((prev) =>
      prev.map((a) =>
        a.id === alertId ? { ...a, status: 'resolved', user_feedback: feedbackChoice } : a
      )
    );
    showNotice(
      'ok',
      turnOff ? 'Absence enregistrée — éclairage et brasseur coupés.' : 'Merci, préférence enregistrée.'
    );
  }

  async function submitQuotaRequest(e: FormEvent) {
    e.preventDefault();
    if (!selectedMeter) return;
    const sb = getSupabase();
    if (!sb) return;
    const trimmed = reqReason.trim();
    if (trimmed.length < 5) {
      showNotice('err', 'Précise un motif d’au moins 5 caractères.');
      return;
    }
    const parsed = reqKwh.trim() === '' ? null : Number(reqKwh);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed <= 0)) {
      showNotice('err', 'Montant demandé invalide.');
      return;
    }
    setReqBusy(true);
    const { error } = await sb.rpc('student_request_quota', {
      p_meter_id: selectedMeter.id,
      p_reason: trimmed,
      p_requested_kwh: parsed,
    });
    setReqBusy(false);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    setReqReason('');
    showNotice('ok', 'Demande envoyée au service technique.');
    void loadMeterDetails(selectedMeter.id);
  }

  async function submitFaultReport(e: FormEvent) {
    e.preventDefault();
    if (!selectedMeter) return;
    const sb = getSupabase();
    if (!sb) return;
    const trimmed = faultDescription.trim();
    if (trimmed.length < 5) {
      showNotice('err', 'Décris la panne en au moins 5 caractères.');
      return;
    }
    setFaultBusy(true);
    const { error } = await sb.rpc('student_report_fault', {
      p_meter_id: selectedMeter.id,
      p_category: faultCategory,
      p_description: trimmed,
      p_priority: faultPriority,
    });
    setFaultBusy(false);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    setFaultDescription('');
    setFaultPriority('normale');
    showNotice('ok', 'Panne signalée au service technique.');
    void loadMeterDetails(selectedMeter.id);
  }

  async function signOut() {
    const sb = getSupabase();
    if (!sb) return;
    await sb.auth.signOut({ scope: 'local' });
    setUserId(null);
    setProfile(null);
    setDormMeters([]);
    setSelectedMeterId(null);
    setFaultReports([]);
    setCampusAvgRpc(null);
    setActiveTab('overview');
    setSupportTab('fault');
  }

  if (!authReady) {
    return (
      <div className="min-h-screen bg-white text-black flex items-center justify-center text-sm text-neutral-500">
        Chargement...
      </div>
    );
  }

  if (!userId) {
    return (
      <AuthGate
        title="Espace étudiant"
        subtitle="Suivi énergie campus · Gratuit & pédagogique"
        onAuthenticated={() => void checkSession()}
      />
    );
  }

  const online = selectedMeter ? isMeterOnline(selectedMeter.last_seen_at, nowMs) : false;
  const quotaPct =
    selectedMeter && Number(selectedMeter.monthly_quota_kwh) > 0
      ? Math.max(
          0,
          Math.min(100, (Number(selectedMeter.balance_kwh) / Number(selectedMeter.monthly_quota_kwh)) * 100)
        )
      : 0;
  const isLow = selectedMeter
    ? !selectedMeter.quota_exhausted &&
      Number(selectedMeter.balance_kwh) <= Number(selectedMeter.low_quota_warn_kwh)
    : false;

  const openAlerts = alerts.filter((a) => a.status === 'open');
  const resolvedAlerts = alerts.filter((a) => a.status !== 'open');
  const pendingRequest = requests.find((r) => r.status === 'pending') ?? null;
  const openFaultsCount = faultReports.filter(
    (f) => f.status !== 'resolu' && f.status !== 'rejete'
  ).length;
  const openSupportCount = openFaultsCount + (pendingRequest ? 1 : 0);

  const circuitMap: Record<CircuitCode, MeterCircuit | undefined> = {
    lighting: circuits.find((c) => c.code === 'lighting'),
    fan: circuits.find((c) => c.code === 'fan'),
    outlets: circuits.find((c) => c.code === 'outlets'),
  };

  const navItems: Array<{ id: AppTab; label: string; count?: number; urgent?: boolean }> = [
    { id: 'overview', label: 'Aperçu' },
    {
      id: 'alerts',
      label: 'Alertes',
      count: openAlerts.length,
      urgent: openAlerts.some((a) => a.severity === 'critical'),
    },
    { id: 'activity', label: 'Activité' },
    { id: 'support', label: 'Support', count: openSupportCount },
  ];

  return (
    <div className="min-h-screen bg-white text-black">
      {/* En-tête fixe + navigation par boutons */}
      <header className="sticky top-0 z-20 bg-white border-b border-neutral-200">
        <div className="max-w-lg mx-auto px-4 pt-3 pb-2.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-black text-white flex items-center justify-center shrink-0">
                <BoltIcon className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-bold tracking-tight leading-none">I-CONSO</p>
                <p className="text-xs text-neutral-500 truncate mt-1">
                  {selectedMeter
                    ? `${selectedMeter.building} · ${selectedMeter.room_label}`
                    : 'Aucune chambre'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {profile?.role === 'tech_admin' && (
                <Link
                  href="/admin"
                  title="Retour au tableau de bord admin"
                  className="inline-flex items-center gap-1 rounded-lg bg-black text-white px-2.5 py-1.5 text-xs font-semibold hover:bg-neutral-800 whitespace-nowrap transition-colors"
                >
                  <span aria-hidden="true">&larr;</span>
                  <span>Admin</span>
                </Link>
              )}
              <button
                type="button"
                onClick={() => void enableNotifications()}
                title={
                  notifPerm === 'granted'
                    ? 'Notifications activées (cliquer pour vérifier)'
                    : 'Activer les notifications'
                }
                className="relative border border-neutral-200 rounded-lg p-1.5 text-neutral-700 hover:bg-neutral-50 cursor-pointer"
              >
                <BellIcon className="w-4 h-4" />
                {notifPerm === 'granted' && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-500"
                  />
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={refreshing}
                title="Actualiser les données"
                className="border border-neutral-200 rounded-lg p-1.5 text-neutral-700 hover:bg-neutral-50 disabled:opacity-60 cursor-pointer"
              >
                <RefreshIcon className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => void signOut()}
                title="Déconnexion"
                className="border border-neutral-200 rounded-lg p-1.5 text-neutral-700 hover:bg-neutral-50 cursor-pointer"
              >
                <LogOutIcon className="w-4 h-4" />
              </button>
            </div>
          </div>

          {selectedMeter && (
            <nav
              role="tablist"
              aria-label="Sections I-Conso"
              className="grid grid-cols-4 gap-1 bg-neutral-100 p-1 rounded-xl"
            >
              {navItems.map((item) => {
                const isActive = activeTab === item.id;
                const count = item.count ?? 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => selectTab(item.id)}
                    className={`flex items-center justify-center gap-1 rounded-lg px-2 py-2 text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-black text-white shadow-xs'
                        : 'text-neutral-700 hover:bg-white/70 hover:text-black'
                    }`}
                  >
                    <span>{item.label}</span>
                    {count > 0 && (
                      <span
                        className={`inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold leading-none tabular-nums ${
                          isActive
                            ? 'bg-white text-black'
                            : item.urgent
                              ? 'bg-red-600 text-white'
                              : item.id === 'alerts'
                                ? 'bg-amber-500 text-white'
                                : 'bg-neutral-300 text-neutral-900'
                        }`}
                      >
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          )}
        </div>
      </header>

      <main className="max-w-lg mx-auto px-4 pb-10 pt-4 space-y-4">
        {/* Sélecteur de chambre visible uniquement pour l'admin */}
        {profile?.role === 'tech_admin' && dormMeters.length > 1 && (
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-neutral-500">Chambre affichée</span>
            <select
              value={selectedMeter?.id ?? ''}
              onChange={(e) => setSelectedMeterId(e.target.value)}
              className="border border-neutral-200 rounded-lg px-2.5 py-1.5 bg-white text-black text-xs font-medium"
            >
              {dormMeters.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.building} · {m.room_label} {m.is_simulated ? '(sim)' : '(réel)'}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Message retour action */}
        {feedback && (
          <div
            className={`text-xs rounded-xl px-3.5 py-2.5 border ${
              feedback.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-red-200 bg-red-50 text-red-700'
            }`}
          >
            {feedback.text}
          </div>
        )}

        {loadingData && !selectedMeter ? (
          <div className="border border-neutral-200 rounded-2xl p-8 text-center text-sm text-neutral-500">
            Chargement de votre chambre...
          </div>
        ) : !selectedMeter ? (
          <div className="border border-neutral-200 rounded-2xl p-8 text-center space-y-1">
            <p className="text-sm font-semibold">Aucune chambre rattachée</p>
            <p className="text-xs text-neutral-500">
              Demandez au service technique d’associer votre email à votre chambre.
            </p>
          </div>
        ) : (
          <>
            {/* Bandeaux critiques toujours visibles */}
            {selectedMeter.tech_locked && (
              <div className="border border-red-300 bg-red-50 rounded-2xl p-4 flex items-start gap-3">
                <LockIcon className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
                <div className="text-xs space-y-1">
                  <p className="font-semibold text-red-900">Alimentation verrouillée par le service technique</p>
                  <p className="text-red-700">
                    Tous les circuits sont coupés temporairement pour maintenance ou sécurité.
                  </p>
                </div>
              </div>
            )}

            {!selectedMeter.tech_locked && selectedMeter.quota_exhausted && (
              <div className="border border-amber-300 bg-amber-50 rounded-2xl p-4 flex items-start gap-3">
                <AlertIcon className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                <div className="text-xs space-y-1">
                  <p className="font-semibold text-amber-900">Quota épuisé — Éclairage seul actif</p>
                  <p className="text-amber-800">
                    Brasseur et prises sont coupés automatiquement. Seul l’éclairage reste disponible
                    en attendant le 1er du mois ou une dérogation du service technique.
                  </p>
                </div>
              </div>
            )}

            {/* Mini-résumé cliquable sur les onglets secondaires */}
            {activeTab !== 'overview' && (
              <button
                type="button"
                onClick={() => selectTab('overview')}
                className="w-full border border-neutral-200 rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 text-xs hover:bg-neutral-50 cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-neutral-700">
                  <span
                    className={`w-2 h-2 rounded-full ${online ? 'bg-emerald-500' : 'bg-neutral-300'}`}
                  />
                  {online ? 'En ligne' : 'Hors ligne'} · {presenceLabel(selectedMeter.presence_state)}
                </span>
                <span className="tabular-nums font-semibold text-black">
                  {formatKwh(selectedMeter.balance_kwh, 2)} · {formatWatts(selectedMeter.current_power_w)}
                </span>
              </button>
            )}

            {/* ONGLET 1 : APERÇU (Quota + Circuits) */}
            {activeTab === 'overview' && (
              <div className="space-y-4">
                {openAlerts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => selectTab('alerts')}
                    className="w-full border border-amber-200 bg-amber-50 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs text-amber-900 hover:bg-amber-100/70 cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-2 font-medium truncate">
                      <AlertIcon className="w-4 h-4 text-amber-700 shrink-0" />
                      {openAlerts.length} alerte{openAlerts.length > 1 ? 's' : ''} ouverte
                      {openAlerts.length > 1 ? 's' : ''}
                    </span>
                    <span className="font-semibold underline shrink-0">Voir</span>
                  </button>
                )}

                <section className="border border-neutral-200 rounded-2xl p-5 space-y-4">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 font-medium text-neutral-700">
                      <span
                        className={`w-2 h-2 rounded-full ${online ? 'bg-emerald-500' : 'bg-neutral-300'}`}
                      />
                      {online ? 'En ligne' : 'Hors ligne'}
                    </span>
                    <span className="border border-neutral-200 rounded-full px-2.5 py-0.5 text-neutral-600">
                      Présence : <strong className="text-black">{presenceLabel(selectedMeter.presence_state)}</strong>
                    </span>
                  </div>

                  <div className="flex items-end justify-between gap-4">
                    <div>
                      <p className="text-xs text-neutral-500">Quota restant ce mois</p>
                      <p className="text-3xl font-bold tracking-tight tabular-nums mt-0.5">
                        {formatKwh(selectedMeter.balance_kwh, 2)}
                      </p>
                      <p className="text-xs text-neutral-500 mt-1">
                        sur {formatKwh(selectedMeter.monthly_quota_kwh, 0)} alloués (électricité gratuite)
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-neutral-500">Puissance</p>
                      <p className="text-xl font-semibold tabular-nums">
                        {formatWatts(selectedMeter.current_power_w)}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="h-2.5 w-full bg-neutral-100 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${
                          selectedMeter.quota_exhausted
                            ? 'bg-red-500'
                            : isLow
                              ? 'bg-amber-500'
                              : 'bg-black'
                        }`}
                        style={{ width: `${quotaPct}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-[11px] text-neutral-500 tabular-nums">
                      <span>Aujourd’hui : {formatKwh(selectedMeter.day_kwh, 2)}</span>
                      <span>Mois consommé : {formatKwh(selectedMeter.month_kwh, 1)}</span>
                    </div>
                  </div>

                  {campusAvgMonth !== null && (
                    <div className="pt-3 border-t border-neutral-100 flex items-center justify-between text-xs">
                      <span className="text-neutral-500">Moyenne chambres campus</span>
                      <span className="font-medium tabular-nums">
                        {formatKwh(campusAvgMonth, 1)}{' '}
                        {Number(selectedMeter.month_kwh) > 0 && (
                          <span
                            className={
                              Number(selectedMeter.month_kwh) <= campusAvgMonth
                                ? 'text-emerald-700'
                                : 'text-amber-700'
                            }
                          >
                            (
                            {Number(selectedMeter.month_kwh) <= campusAvgMonth ? '' : '+'}
                            {Math.round(
                              ((Number(selectedMeter.month_kwh) - campusAvgMonth) / campusAvgMonth) * 100
                            )}
                            %)
                          </span>
                        )}
                      </span>
                    </div>
                  )}
                </section>

                <section className="space-y-2.5">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
                    Circuits de la chambre
                  </h2>
                  <div className="border border-neutral-200 rounded-2xl divide-y divide-neutral-100">
                    {(() => {
                      const c = circuitMap.lighting;
                      const on = Boolean(c?.relay_on);
                      const disabled = selectedMeter.tech_locked || busyCircuit === 'lighting';
                      return (
                        <div className="p-4 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-3">
                            <div
                              className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                                on ? 'bg-black text-white' : 'bg-neutral-100 text-neutral-500'
                              }`}
                            >
                              <BulbIcon className="w-4 h-4" />
                            </div>
                            <div>
                              <p className="text-sm font-medium leading-tight">Éclairage</p>
                              <p className="text-xs text-neutral-500 tabular-nums mt-0.5">
                                {formatWatts(c?.last_power_w ?? 0)}
                                {selectedMeter.quota_exhausted && !selectedMeter.tech_locked
                                  ? ' · Maintenu en mode limité'
                                  : ''}
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() => void toggleCircuit('lighting', !on)}
                            className={`px-4 py-1.5 rounded-full text-xs font-semibold border transition-colors cursor-pointer disabled:opacity-40 ${
                              on
                                ? 'bg-black text-white border-black'
                                : 'bg-white text-black border-neutral-300 hover:bg-neutral-50'
                            }`}
                          >
                            {busyCircuit === 'lighting' ? '...' : on ? 'ON' : 'OFF'}
                          </button>
                        </div>
                      );
                    })()}

                    {(() => {
                      const c = circuitMap.fan;
                      const on = Boolean(c?.relay_on);
                      const blockedByQuota = !on && selectedMeter.quota_exhausted;
                      const disabled = selectedMeter.tech_locked || blockedByQuota || busyCircuit === 'fan';
                      return (
                        <div className="p-4 flex items-center justify-between gap-3">
                          <div className="flex items-center gap-3">
                            <div
                              className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                                on ? 'bg-black text-white' : 'bg-neutral-100 text-neutral-500'
                              }`}
                            >
                              <FanIcon className="w-4 h-4" />
                            </div>
                            <div>
                              <p className="text-sm font-medium leading-tight">Brasseur</p>
                              <p className="text-xs text-neutral-500 tabular-nums mt-0.5">
                                {blockedByQuota ? 'Coupé (quota épuisé)' : formatWatts(c?.last_power_w ?? 0)}
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={disabled}
                            onClick={() => void toggleCircuit('fan', !on)}
                            className={`px-4 py-1.5 rounded-full text-xs font-semibold border transition-colors cursor-pointer disabled:opacity-40 ${
                              on
                                ? 'bg-black text-white border-black'
                                : 'bg-white text-black border-neutral-300 hover:bg-neutral-50'
                            }`}
                          >
                            {busyCircuit === 'fan' ? '...' : on ? 'ON' : 'OFF'}
                          </button>
                        </div>
                      );
                    })()}

                    {(() => {
                      const c = circuitMap.outlets;
                      const on = Boolean(c?.relay_on);
                      return (
                        <div className="p-4 flex items-center justify-between gap-3 bg-neutral-50/70 rounded-b-2xl">
                          <div className="flex items-center gap-3">
                            <div className="w-9 h-9 rounded-xl bg-white border border-neutral-200 text-neutral-600 flex items-center justify-center">
                              <PlugIcon className="w-4 h-4" />
                            </div>
                            <div>
                              <p className="text-sm font-medium leading-tight">Prises murales</p>
                              <p className="text-xs text-neutral-500 tabular-nums mt-0.5">
                                {on ? formatWatts(c?.last_power_w ?? 0) : 'Coupé'} · Piloté par service technique
                              </p>
                            </div>
                          </div>
                          <span className="text-[11px] font-medium text-neutral-500 border border-neutral-200 bg-white rounded-full px-2.5 py-1">
                            {on ? 'Actif' : 'Coupé'}
                          </span>
                        </div>
                      );
                    })()}
                  </div>
                </section>
              </div>
            )}

            {/* ONGLET 2 : ALERTES */}
            {activeTab === 'alerts' && (
              <section className="space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
                    Alertes ouvertes ({openAlerts.length})
                  </h2>
                  {notifPerm !== 'granted' && (
                    <button
                      type="button"
                      onClick={() => void enableNotifications()}
                      className="text-xs underline text-neutral-600 hover:text-black cursor-pointer"
                    >
                      Activer notifications téléphone
                    </button>
                  )}
                </div>

                {openAlerts.length === 0 ? (
                  <div className="border border-neutral-200 rounded-2xl p-5 text-center text-xs text-neutral-500">
                    Aucune alerte ouverte. Tout est calme dans votre chambre.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {openAlerts.map((a) => (
                      <div
                        key={a.id}
                        className={`border rounded-2xl p-4 space-y-2.5 ${
                          a.severity === 'critical'
                            ? 'border-red-200 bg-red-50/60'
                            : a.severity === 'warning'
                              ? 'border-amber-200 bg-amber-50/60'
                              : 'border-neutral-200 bg-white'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-sm font-semibold leading-snug">{a.title}</p>
                          <span className="text-[11px] text-neutral-500 shrink-0">
                            {formatRelativeTime(a.created_at, nowMs)}
                          </span>
                        </div>
                        <p className="text-xs text-neutral-700 leading-relaxed">{a.message}</p>

                        {a.alert_type === 'forgotten_load_absent' ? (
                          <div className="flex flex-wrap gap-2 pt-1">
                            <button
                              type="button"
                              disabled={busyAlertId === a.id}
                              onClick={() => void respondAlert(a.id, 'confirmed_absent', true)}
                              className="bg-black text-white rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
                            >
                              Absent — tout couper
                            </button>
                            <button
                              type="button"
                              disabled={busyAlertId === a.id}
                              onClick={() => void respondAlert(a.id, 'confirmed_absent', false)}
                              className="bg-white border border-neutral-300 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
                            >
                              Absent — laisser
                            </button>
                            <button
                              type="button"
                              disabled={busyAlertId === a.id}
                              onClick={() => void respondAlert(a.id, 'still_present', false)}
                              className="bg-white border border-neutral-300 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer disabled:opacity-50"
                            >
                              Je suis là
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busyAlertId === a.id}
                            onClick={() => void respondAlert(a.id, 'dismissed', false)}
                            className="bg-white border border-neutral-300 rounded-lg px-3 py-1 text-xs font-medium hover:bg-neutral-50 cursor-pointer"
                          >
                            Compris
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {resolvedAlerts.length > 0 && (
                  <div className="space-y-2 pt-2">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">
                      Historique récent ({resolvedAlerts.length})
                    </h3>
                    <div className="border border-neutral-200 rounded-2xl divide-y divide-neutral-100">
                      {resolvedAlerts.slice(0, 6).map((a) => (
                        <div key={a.id} className="px-4 py-3 text-xs space-y-0.5">
                          <div className="flex items-start justify-between gap-2">
                            <p className="font-medium text-neutral-800">{a.title}</p>
                            <span className="text-[10px] text-neutral-400 shrink-0">
                              {formatRelativeTime(a.created_at, nowMs)}
                            </span>
                          </div>
                          <p className="text-[11px] text-neutral-500">{a.message}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* ONGLET 3 : ACTIVITÉ (NILM + Profil 24 h) */}
            {activeTab === 'activity' && (
              <div className="space-y-4">
                <section className="space-y-2.5">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
                    Appareils détectés récemment
                  </h2>
                  {events.length === 0 ? (
                    <div className="border border-neutral-200 rounded-2xl p-4 text-xs text-neutral-500">
                      Aucun événement récent. Tournez le potentiomètre ou basculez un circuit dans Wokwi pour tester.
                    </div>
                  ) : (
                    <div className="border border-neutral-200 rounded-2xl divide-y divide-neutral-100">
                      {events.map((ev) => (
                        <div key={ev.id} className="px-4 py-3 flex items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <p className="font-medium text-black truncate">{ev.device_guess}</p>
                            <p className="text-[11px] text-neutral-500 mt-0.5">
                              {ev.event_type === 'on' ? 'Allumé' : 'Éteint'} ·{' '}
                              {formatRelativeTime(ev.detected_at, nowMs)}
                              {ev.power_factor !== null ? ` · cosφ ${ev.power_factor}` : ''}
                            </p>
                          </div>
                          <span
                            className={`font-semibold tabular-nums shrink-0 ${
                              ev.event_type === 'on' ? 'text-black' : 'text-neutral-400'
                            }`}
                          >
                            {ev.delta_power_w > 0 ? '+' : ''}
                            {Math.round(ev.delta_power_w)} W
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="border border-neutral-200 rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold">Profil d’habitudes (24 h)</h2>
                    <span className="text-[11px] text-neutral-500">Moyenne horaire</span>
                  </div>
                  {hourly.length === 0 ? (
                    <p className="text-xs text-neutral-500">
                      Apprentissage en cours : le profil se remplit automatiquement toutes les 5 minutes.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      <div className="h-28 flex items-end gap-[3px]">
                        {hourlyBars.items.map((b) => {
                          const hPct = Math.max(4, Math.round((b.avgW / hourlyBars.maxW) * 100));
                          return (
                            <div
                              key={b.hour}
                              title={`${b.hour}h : ${Math.round(b.avgW)} W · présence ${Math.round(b.prob * 100)}%`}
                              className="flex-1 bg-black rounded-t-sm transition-all"
                              style={{
                                height: `${hPct}%`,
                                opacity: Math.max(0.2, Math.min(1, b.prob || 0.25)),
                              }}
                            />
                          );
                        })}
                      </div>
                      <div className="flex justify-between text-[10px] text-neutral-400 tabular-nums">
                        <span>0h</span>
                        <span>6h</span>
                        <span>12h</span>
                        <span>18h</span>
                        <span>23h</span>
                      </div>
                    </div>
                  )}
                </section>
              </div>
            )}

            {/* ONGLET 4 : SUPPORT (Pannes / Dérogation quota) */}
            {activeTab === 'support' && (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-1.5 bg-neutral-100 p-1 rounded-xl">
                  <button
                    type="button"
                    onClick={() => setSupportTab('fault')}
                    className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold cursor-pointer transition-colors ${
                      supportTab === 'fault'
                        ? 'bg-white text-black shadow-xs'
                        : 'text-neutral-600 hover:text-black'
                    }`}
                  >
                    <span>Pannes</span>
                    {openFaultsCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full bg-neutral-900 text-white text-[10px] leading-none tabular-nums">
                        {openFaultsCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSupportTab('quota')}
                    className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold cursor-pointer transition-colors ${
                      supportTab === 'quota'
                        ? 'bg-white text-black shadow-xs'
                        : 'text-neutral-600 hover:text-black'
                    }`}
                  >
                    <span>Dérogation quota</span>
                    {pendingRequest && (
                      <span className="w-2 h-2 rounded-full bg-amber-500" aria-label="En cours" />
                    )}
                  </button>
                </div>

                {supportTab === 'fault' ? (
                  <section className="border border-neutral-200 rounded-2xl p-4 space-y-3">
                    <div>
                      <h2 className="text-sm font-semibold">Signaler une panne</h2>
                      <p className="text-xs text-neutral-500 mt-0.5">
                        Éclairage, brasseur, prise ou disjoncteur : votre ticket est transmis directement au
                        service technique.
                      </p>
                    </div>

                    {faultLoadError ? (
                      <p className="text-xs text-amber-800 border border-amber-200 bg-amber-50 rounded-xl px-3 py-2">
                        Module de signalement indisponible pour l’instant (migration SQL <code>fault_reports</code> requise).
                      </p>
                    ) : (
                      <>
                        <form onSubmit={submitFaultReport} className="space-y-2.5 text-xs">
                          <div className="grid grid-cols-2 gap-2">
                            <select
                              value={faultCategory}
                              onChange={(e) => setFaultCategory(e.target.value as FaultCategory)}
                              className="border border-neutral-300 rounded-xl px-2.5 py-2 bg-white text-black"
                            >
                              {(Object.keys(FAULT_CATEGORY_LABELS) as FaultCategory[]).map((cat) => (
                                <option key={cat} value={cat}>
                                  {FAULT_CATEGORY_LABELS[cat]}
                                </option>
                              ))}
                            </select>

                            <div className="grid grid-cols-2 gap-1.5">
                              {(['normale', 'urgente'] as const).map((p) => (
                                <button
                                  key={p}
                                  type="button"
                                  onClick={() => setFaultPriority(p)}
                                  className={`rounded-xl border font-medium cursor-pointer ${
                                    faultPriority === p
                                      ? p === 'urgente'
                                        ? 'bg-red-600 text-white border-red-600'
                                        : 'bg-black text-white border-black'
                                      : 'bg-white text-neutral-700 border-neutral-300'
                                  }`}
                                >
                                  {p === 'urgente' ? 'Urgente' : 'Normale'}
                                </button>
                              ))}
                            </div>
                          </div>

                          <textarea
                            required
                            minLength={5}
                            maxLength={1000}
                            rows={2}
                            value={faultDescription}
                            onChange={(e) => setFaultDescription(e.target.value)}
                            placeholder="Ex. Le brasseur grésille et ne tourne plus depuis hier soir..."
                            className="w-full border border-neutral-300 rounded-xl px-3 py-2 text-xs outline-none focus:border-black"
                          />

                          <button
                            type="submit"
                            disabled={faultBusy}
                            className="w-full bg-black text-white rounded-xl py-2 text-xs font-medium hover:bg-neutral-800 disabled:opacity-50 cursor-pointer"
                          >
                            {faultBusy ? 'Envoi...' : 'Signaler au service technique'}
                          </button>
                        </form>

                        {faultReports.length > 0 && (
                          <div className="pt-3 border-t border-neutral-100 space-y-2">
                            <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
                              Mes signalements ({faultReports.length})
                            </p>
                            <div className="space-y-2">
                              {faultReports.map((f) => (
                                <div
                                  key={f.id}
                                  className="border border-neutral-200 rounded-xl p-3 text-xs space-y-1 bg-neutral-50/50"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="font-semibold text-black">
                                        {FAULT_CATEGORY_LABELS[f.category] ?? f.category}
                                      </span>
                                      {f.priority === 'urgente' && (
                                        <span className="px-1.5 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200 text-[10px] font-medium">
                                          Urgente
                                        </span>
                                      )}
                                    </div>
                                    <span
                                      className={`px-2 py-0.5 rounded-full text-[10px] font-medium border shrink-0 ${
                                        f.status === 'resolu'
                                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                          : f.status === 'en_cours'
                                            ? 'bg-black text-white border-black'
                                            : f.status === 'rejete'
                                              ? 'bg-neutral-100 text-neutral-600 border-neutral-200'
                                              : 'bg-amber-50 text-amber-800 border-amber-200'
                                      }`}
                                    >
                                      {FAULT_STATUS_LABELS[f.status] ?? f.status}
                                    </span>
                                  </div>
                                  <p className="text-neutral-700">{f.description}</p>
                                  {f.admin_note && (
                                    <p className="text-[11px] text-neutral-800 bg-white border border-neutral-200 rounded-lg px-2.5 py-1.5 mt-1">
                                      <strong>Réponse technique :</strong> {f.admin_note}
                                    </p>
                                  )}
                                  <p className="text-[10px] text-neutral-400">
                                    {formatRelativeTime(f.updated_at || f.created_at, nowMs)}
                                  </p>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </section>
                ) : (
                  <section className="border border-neutral-200 rounded-2xl p-4 space-y-3">
                    <div>
                      <h2 className="text-sm font-semibold">Demander une dérogation au service technique</h2>
                      <p className="text-xs text-neutral-500 mt-0.5">
                        Si votre quota s’épuise avant la fin du mois, exposez votre besoin ci-dessous.
                      </p>
                    </div>

                    {pendingRequest ? (
                      <div className="border border-amber-200 bg-amber-50 rounded-xl p-3 text-xs space-y-1">
                        <p className="font-semibold text-amber-900">Demande en cours d’examen</p>
                        <p className="text-amber-800">{pendingRequest.reason}</p>
                        {pendingRequest.requested_kwh !== null && (
                          <p className="text-amber-700 tabular-nums">
                            Demandé : {formatKwh(pendingRequest.requested_kwh, 1)}
                          </p>
                        )}
                      </div>
                    ) : (
                      <form onSubmit={submitQuotaRequest} className="space-y-2.5">
                        <div className="flex items-center gap-2">
                          <label htmlFor="req-kwh" className="text-xs text-neutral-600 shrink-0">
                            Souhait (kWh)
                          </label>
                          <input
                            id="req-kwh"
                            type="number"
                            min="1"
                            max="100"
                            step="1"
                            value={reqKwh}
                            onChange={(e) => setReqKwh(e.target.value)}
                            className="w-24 border border-neutral-300 rounded-lg px-2.5 py-1.5 text-xs tabular-nums"
                          />
                        </div>
                        <textarea
                          required
                          rows={2}
                          value={reqReason}
                          onChange={(e) => setReqReason(e.target.value)}
                          placeholder="Ex. Révisions d’examens, besoin du brasseur en journée..."
                          className="w-full border border-neutral-300 rounded-xl px-3 py-2 text-xs outline-none focus:border-black"
                        />
                        <button
                          type="submit"
                          disabled={reqBusy}
                          className="w-full bg-black text-white rounded-xl py-2 text-xs font-medium hover:bg-neutral-800 disabled:opacity-50 cursor-pointer"
                        >
                          {reqBusy ? 'Envoi...' : 'Envoyer ma demande'}
                        </button>
                      </form>
                    )}

                    {requests.filter((r) => r.status !== 'pending').length > 0 && (
                      <div className="pt-2 border-t border-neutral-100 space-y-1.5">
                        {requests
                          .filter((r) => r.status !== 'pending')
                          .slice(0, 4)
                          .map((r) => (
                            <div key={r.id} className="flex items-center justify-between text-xs text-neutral-600">
                              <span className="truncate pr-2">
                                {r.status === 'approved'
                                  ? `Approuvée (+${formatKwh(r.granted_kwh ?? 0, 1)})`
                                  : 'Refusée'}
                                {r.admin_note ? ` — ${r.admin_note}` : ''}
                              </span>
                              <span className="text-[11px] text-neutral-400 shrink-0">
                                {formatRelativeTime(r.reviewed_at ?? r.created_at, nowMs)}
                              </span>
                            </div>
                          ))}
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}