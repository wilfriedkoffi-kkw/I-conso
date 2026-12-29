'use client';

import React, { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import {
  formatKwh,
  formatRelativeTime,
  formatWatts,
  getSupabase,
  isMeterOnline,
  presenceLabel,
  type AlertItem,
  type CircuitCode,
  type DetectedEvent,
  type Meter,
  type MeterCircuit,
  type Profile,
  type QuotaAdjustment,
  type QuotaRequest,
} from '../../lib/iconsoClient';
import { AuthGate } from './AuthGate';
import {
  AlertIcon,
  BoltIcon,
  BookIcon,
  CheckIcon,
  ChevronDownIcon,
  LockIcon,
  LogOutIcon,
  RefreshIcon,
  ShieldIcon,
  UnlockIcon,
  XIcon,
} from './Icons';

type TabKey = 'campus' | 'quotas' | 'requests' | 'alerts';

export function AdminDashboard() {
  const [authReady, setAuthReady] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [tab, setTab] = useState<TabKey>('campus');

  const [meters, setMeters] = useState<Meter[]>([]);
  const [circuits, setCircuits] = useState<MeterCircuit[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [events, setEvents] = useState<DetectedEvent[]>([]);
  const [requests, setRequests] = useState<QuotaRequest[]>([]);
  const [adjustments, setAdjustments] = useState<QuotaAdjustment[]>([]);

  const [zoneFilter, setZoneFilter] = useState<'all' | 'dorm_room' | 'study_room'>('all');
  const [buildingFilter, setBuildingFilter] = useState<string>('all');
  const [alertFilter, setAlertFilter] = useState<'open' | 'critical' | 'tech' | 'all'>('open');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // Formulaire ajustement quota
  const [scope, setScope] = useState<'campus' | 'building' | 'room'>('campus');
  const [mode, setMode] = useState<'set' | 'add' | 'sub'>('add');
  const [amount, setAmount] = useState('10');
  const [targetBuilding, setTargetBuilding] = useState('');
  const [targetMeterId, setTargetMeterId] = useState('');
  const [reason, setReason] = useState('');
  const [syncMonthlyRef, setSyncMonthlyRef] = useState(false);
  const [quotaBusy, setQuotaBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  // Formulaire demandes étudiantes
  const [grantInputs, setGrantInputs] = useState<Record<string, string>>({});
  const [noteInputs, setNoteInputs] = useState<Record<string, string>>({});
  const [reviewBusyId, setReviewBusyId] = useState<string | null>(null);
  const [relayBusyKey, setRelayBusyKey] = useState<string | null>(null);

  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [nowMs, setNowMs] = useState(0);

  const showNotice = useCallback((type: 'ok' | 'err', text: string) => {
    setFeedback({ type, text });
    window.setTimeout(() => {
      setFeedback((prev) => (prev?.text === text ? null : prev));
    }, 5000);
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
    void checkSession();
    const sb = getSupabase();
    if (!sb) return () => window.clearInterval(timer);
    const { data: sub } = sb.auth.onAuthStateChange((_ev, session) => {
      setUserId(session?.user.id ?? null);
      setAuthReady(true);
    });
    return () => {
      window.clearInterval(timer);
      sub.subscription.unsubscribe();
    };
  }, [checkSession]);

  const loadAll = useCallback(async (uid: string) => {
    const sb = getSupabase();
    if (!sb) return;
    const { data: profData } = await sb
      .from('profiles')
      .select('id, role, full_name, building, room_label, phone')
      .eq('id', uid)
      .maybeSingle();

    const prof = (profData as Profile | null) ?? null;
    setProfile(prof);
    if (prof?.role !== 'tech_admin') return;

    const [mRes, cRes, aRes, eRes, reqRes, adjRes] = await Promise.all([
      sb.from('meters').select('*').order('month_kwh', { ascending: false }),
      sb.from('meter_circuits').select('*').order('code', { ascending: true }),
      sb.from('alerts').select('*').order('created_at', { ascending: false }).limit(50),
      sb.from('detected_events').select('*').order('detected_at', { ascending: false }).limit(20),
      sb.from('quota_requests').select('*').order('created_at', { ascending: false }).limit(30),
      sb.from('quota_adjustments').select('*').order('created_at', { ascending: false }).limit(15),
    ]);

    const mRows = (mRes.data as Meter[] | null) ?? [];
    setMeters(mRows);
    setCircuits((cRes.data as MeterCircuit[] | null) ?? []);
    setAlerts((aRes.data as AlertItem[] | null) ?? []);
    setEvents((eRes.data as DetectedEvent[] | null) ?? []);
    const reqRows = (reqRes.data as QuotaRequest[] | null) ?? [];
    setRequests(reqRows);
    setAdjustments((adjRes.data as QuotaAdjustment[] | null) ?? []);

    const dorms = mRows.filter((m) => m.zone_type === 'dorm_room');
    const bList = Array.from(new Set(dorms.map((m) => m.building))).sort();
    setTargetBuilding((prev) => (prev && bList.includes(prev) ? prev : bList[0] ?? ''));
    setTargetMeterId((prev) => (prev && dorms.some((d) => d.id === prev) ? prev : dorms[0]?.id ?? ''));
    setGrantInputs((prev) => {
      const next = { ...prev };
      for (const r of reqRows) {
        if (!(r.id in next)) {
          next[r.id] = String(r.requested_kwh ?? 15);
        }
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!userId) return;
    void loadAll(userId);
    const sb = getSupabase();
    if (!sb) return;

    const ch = sb
      .channel('iconso-admin-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'meters' }, (payload) => {
        const row = payload.new as Meter;
        if (!row?.id) return;
        setMeters((prev) => {
          const exists = prev.some((m) => m.id === row.id);
          const next = exists ? prev.map((m) => (m.id === row.id ? { ...m, ...row } : m)) : [...prev, row];
          return next.sort((a, b) => Number(b.month_kwh) - Number(a.month_kwh));
        });
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'meter_circuits' }, (payload) => {
        const row = payload.new as MeterCircuit;
        if (!row?.id) return;
        setCircuits((prev) => {
          const exists = prev.some((c) => c.id === row.id);
          return exists ? prev.map((c) => (c.id === row.id ? row : c)) : [...prev, row];
        });
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'alerts' }, (payload) => {
        const row = payload.new as AlertItem;
        if (!row?.id) return;
        setAlerts((prev) => [row, ...prev.filter((a) => a.id !== row.id)].slice(0, 50));
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'quota_requests' }, () => {
        void loadAll(userId);
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'quota_adjustments' }, (payload) => {
        const row = payload.new as QuotaAdjustment;
        if (!row?.id) return;
        setAdjustments((prev) => [row, ...prev.filter((a) => a.id !== row.id)].slice(0, 15));
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'detected_events' }, (payload) => {
        const row = payload.new as DetectedEvent;
        if (!row?.id) return;
        setEvents((prev) => [row, ...prev].slice(0, 20));
      })
      .subscribe();

    return () => {
      void sb.removeChannel(ch);
    };
  }, [userId, loadAll]);

  const meterById = useMemo(() => {
    const map = new Map<string, Meter>();
    for (const m of meters) map.set(m.id, m);
    return map;
  }, [meters]);

  const dormMeters = useMemo(() => meters.filter((m) => m.zone_type === 'dorm_room'), [meters]);
  const studyMeters = useMemo(() => meters.filter((m) => m.zone_type === 'study_room'), [meters]);
  const buildings = useMemo(
    () => Array.from(new Set(meters.map((m) => m.building))).sort(),
    [meters]
  );
  const dormBuildings = useMemo(
    () => Array.from(new Set(dormMeters.map((m) => m.building))).sort(),
    [dormMeters]
  );

  const totalPowerW = useMemo(
    () => meters.reduce((acc, m) => acc + Number(m.current_power_w || 0), 0),
    [meters]
  );
  const dormMonthKwh = useMemo(
    () => dormMeters.reduce((acc, m) => acc + Number(m.month_kwh || 0), 0),
    [dormMeters]
  );
  const studyMonthKwh = useMemo(
    () => studyMeters.reduce((acc, m) => acc + Number(m.month_kwh || 0), 0),
    [studyMeters]
  );
  const maxMonthKwh = useMemo(
    () => Math.max(1, ...meters.map((m) => Number(m.month_kwh || 0))),
    [meters]
  );
  const pendingRequests = useMemo(
    () => requests.filter((r) => r.status === 'pending'),
    [requests]
  );
  const openAlerts = useMemo(
    () => alerts.filter((a) => a.status === 'open'),
    [alerts]
  );

  const filteredMeters = useMemo(
    () =>
      meters.filter((m) => {
        if (zoneFilter !== 'all' && m.zone_type !== zoneFilter) return false;
        if (buildingFilter !== 'all' && m.building !== buildingFilter) return false;
        return true;
      }),
    [meters, zoneFilter, buildingFilter]
  );

  const filteredAlerts = useMemo(
    () =>
      alerts.filter((a) => {
        if (alertFilter === 'open') return a.status === 'open';
        if (alertFilter === 'critical') return a.severity === 'critical';
        if (alertFilter === 'tech') return a.audience === 'tech' || a.audience === 'both';
        return true;
      }),
    [alerts, alertFilter]
  );

  const targetCountPreview = useMemo(() => {
    if (scope === 'campus') return dormMeters.length;
    if (scope === 'building') return dormMeters.filter((m) => m.building === targetBuilding).length;
    return targetMeterId ? 1 : 0;
  }, [scope, dormMeters, targetBuilding, targetMeterId]);

  async function handleSetRelay(meterId: string, relayOn: boolean, circuitCode: CircuitCode | null) {
    const sb = getSupabase();
    if (!sb || !userId) return;
    const key = `${meterId}:${circuitCode ?? 'main'}`;
    setRelayBusyKey(key);
    const { error } = await sb.rpc('admin_set_relay', {
      p_meter_id: meterId,
      p_relay_on: relayOn,
      p_circuit_code: circuitCode,
      p_reason: relayOn ? 'Rétablissement depuis /admin' : 'Coupure depuis /admin',
    });
    setRelayBusyKey(null);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    showNotice('ok', relayOn ? 'Alimentation rétablie.' : 'Alimentation coupée.');
    void loadAll(userId);
  }

  async function handleAdjustQuota(e: FormEvent) {
    e.preventDefault();
    const sb = getSupabase();
    if (!sb || !userId) return;
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt < 0) {
      showNotice('err', 'Montant en kWh invalide.');
      return;
    }
    setQuotaBusy(true);
    const { data, error } = await sb.rpc('admin_adjust_quota', {
      p_scope: scope,
      p_mode: mode,
      p_amount_kwh: amt,
      p_meter_id: scope === 'room' ? targetMeterId : null,
      p_building: scope === 'building' ? targetBuilding : null,
      p_reason: reason.trim() || 'Ajustement service technique',
      p_sync_monthly_ref: mode === 'set' ? syncMonthlyRef : false,
      p_enforce_cutoff: null,
    });
    setQuotaBusy(false);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    const res = data as { affected_count?: number } | null;
    showNotice('ok', `Quota appliqué sur ${res?.affected_count ?? targetCountPreview} chambre(s).`);
    setReason('');
    void loadAll(userId);
  }

  async function handleMonthlyReset() {
    const sb = getSupabase();
    if (!sb || !userId) return;
    setQuotaBusy(true);
    const { data, error } = await sb.rpc('reset_monthly_quotas');
    setQuotaBusy(false);
    setConfirmReset(false);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    const res = data as { reset_count?: number } | null;
    showNotice('ok', `Renouvellement mensuel effectué (${res?.reset_count ?? 0} chambres).`);
    void loadAll(userId);
  }

  async function handleReviewRequest(reqId: string, approve: boolean) {
    const sb = getSupabase();
    if (!sb || !userId) return;
    const grantVal = Number(grantInputs[reqId] ?? '0');
    if (approve && (!Number.isFinite(grantVal) || grantVal <= 0)) {
      showNotice('err', 'Indique un montant > 0 kWh pour approuver.');
      return;
    }
    setReviewBusyId(reqId);
    const { error } = await sb.rpc('admin_review_quota_request', {
      p_request_id: reqId,
      p_approve: approve,
      p_granted_kwh: approve ? grantVal : null,
      p_admin_note: (noteInputs[reqId] ?? '').trim() || null,
    });
    setReviewBusyId(null);
    if (error) {
      showNotice('err', error.message);
      return;
    }
    showNotice('ok', approve ? `Demande approuvée (+${grantVal} kWh).` : 'Demande refusée.');
    void loadAll(userId);
  }

  async function handleResolveAlert(alertId: string, nextStatus: 'acknowledged' | 'resolved') {
    const sb = getSupabase();
    if (!sb) return;
    const { error } = await sb.rpc('admin_resolve_alert', {
      p_alert_id: alertId,
      p_status: nextStatus,
    });
    if (error) {
      showNotice('err', error.message);
      return;
    }
    setAlerts((prev) =>
      prev.map((a) =>
        a.id === alertId
          ? { ...a, status: nextStatus, resolved_at: nextStatus === 'resolved' ? new Date().toISOString() : a.resolved_at }
          : a
      )
    );
    showNotice('ok', nextStatus === 'resolved' ? 'Alerte résolue.' : 'Alerte acquittée.');
  }

  async function signOut() {
    const sb = getSupabase();
    if (!sb) return;
    await sb.auth.signOut();
    setUserId(null);
    setProfile(null);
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
        title="Services techniques"
        subtitle="Pilotage énergétique campus"
        onAuthenticated={() => void checkSession()}
      />
    );
  }

  if (profile && profile.role !== 'tech_admin') {
    return (
      <div className="min-h-screen bg-white text-black flex items-center justify-center p-6">
        <div className="max-w-sm w-full border border-neutral-200 rounded-2xl p-6 space-y-3 text-center">
          <ShieldIcon className="w-8 h-8 mx-auto text-neutral-400" />
          <h1 className="text-base font-semibold">Accès réservé au service technique</h1>
          <p className="text-xs text-neutral-500">
            Ce compte n’a pas le rôle <code>tech_admin</code>.
          </p>
          <div className="flex justify-center gap-2 pt-2">
            <Link href="/app" className="bg-black text-white rounded-xl px-4 py-2 text-xs font-medium">
              Aller à l’espace étudiant
            </Link>
            <button
              type="button"
              onClick={() => void signOut()}
              className="border border-neutral-300 rounded-xl px-4 py-2 text-xs font-medium cursor-pointer"
            >
              Déconnexion
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white text-black">
      <div className="max-w-6xl mx-auto px-4 md:px-6 pb-16 pt-5 space-y-6">
        {/* En-tête */}
        <header className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-neutral-200">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-black text-white flex items-center justify-center">
              <BoltIcon className="w-4 h-4" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight leading-none">
                I-CONSO · Services techniques
              </h1>
              <p className="text-xs text-neutral-500 mt-1">
                Supervision campus, quotas collectifs, salles d’étude et maintenance
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Link
              href="/app"
              className="border border-neutral-200 rounded-xl px-3 py-1.5 text-xs font-medium hover:bg-neutral-50"
            >
              Vue étudiant (/app)
            </Link>
            <button
              type="button"
              onClick={() => userId && void loadAll(userId)}
              className="border border-neutral-200 rounded-xl p-2 hover:bg-neutral-50 cursor-pointer"
              title="Actualiser"
            >
              <RefreshIcon className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => void signOut()}
              className="border border-neutral-200 rounded-xl p-2 hover:bg-neutral-50 cursor-pointer"
              title="Déconnexion"
            >
              <LogOutIcon className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Feedback */}
        {feedback && (
          <div
            className={`text-xs rounded-xl px-4 py-2.5 border ${
              feedback.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-red-200 bg-red-50 text-red-700'
            }`}
          >
            {feedback.text}
          </div>
        )}

        {/* KPI Campus */}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="border border-neutral-200 rounded-2xl p-4">
            <p className="text-xs text-neutral-500">Puissance appelée</p>
            <p className="text-2xl font-bold tabular-nums mt-1">{formatWatts(totalPowerW)}</p>
            <p className="text-[11px] text-neutral-400 mt-1">{meters.length} zones suivies</p>
          </div>
          <div className="border border-neutral-200 rounded-2xl p-4">
            <p className="text-xs text-neutral-500">Consommation du mois</p>
            <p className="text-2xl font-bold tabular-nums mt-1">
              {formatKwh(dormMonthKwh + studyMonthKwh, 1)}
            </p>
            <p className="text-[11px] text-neutral-400 mt-1">
              Chambres {dormMonthKwh.toFixed(1)} · Étude {studyMonthKwh.toFixed(1)}
            </p>
          </div>
          <div className="border border-neutral-200 rounded-2xl p-4">
            <p className="text-xs text-neutral-500">Limitées / Verrouillées</p>
            <p className="text-2xl font-bold tabular-nums mt-1">
              {dormMeters.filter((m) => m.quota_exhausted).length} /{' '}
              {meters.filter((m) => m.tech_locked).length}
            </p>
            <p className="text-[11px] text-neutral-400 mt-1">Éclairage seul / Coupées tech</p>
          </div>
          <div className="border border-neutral-200 rounded-2xl p-4">
            <p className="text-xs text-neutral-500">À traiter</p>
            <p className="text-2xl font-bold tabular-nums mt-1">
              {pendingRequests.length} · {openAlerts.length}
            </p>
            <p className="text-[11px] text-neutral-400 mt-1">Demandes · Alertes ouvertes</p>
          </div>
        </section>

        {/* Navigation par onglets */}
        <nav className="flex flex-wrap gap-2 border-b border-neutral-200 pb-3">
          {(
            [
              ['campus', `Classement & Zones (${meters.length})`],
              ['quotas', 'Quotas campus'],
              ['requests', `Demandes (${pendingRequests.length})`],
              ['alerts', `Alertes & Pannes (${openAlerts.length})`],
            ] as [TabKey, string][]
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setTab(k)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-medium border cursor-pointer transition-colors ${
                tab === k
                  ? 'bg-black text-white border-black'
                  : 'bg-white text-neutral-700 border-neutral-200 hover:bg-neutral-50'
              }`}
            >
              {label}
            </button>
          ))}
        </nav>

        {/* Onglet 1 : Classement campus & contrôle par zone */}
        {tab === 'campus' && (
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ['all', 'Toutes zones'],
                    ['dorm_room', 'Chambres'],
                    ['study_room', 'Salles d’étude'],
                  ] as const
                ).map(([v, label]) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setZoneFilter(v)}
                    className={`px-3 py-1 rounded-lg text-xs border cursor-pointer ${
                      zoneFilter === v
                        ? 'border-black bg-neutral-100 font-semibold'
                        : 'border-neutral-200 text-neutral-600'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <select
                value={buildingFilter}
                onChange={(e) => setBuildingFilter(e.target.value)}
                className="border border-neutral-200 rounded-lg px-2.5 py-1.5 text-xs bg-white"
              >
                <option value="all">Tous bâtiments</option>
                {buildings.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>

            <div className="border border-neutral-200 rounded-2xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-neutral-50 border-b border-neutral-200 text-neutral-500">
                      <th className="py-3 px-4 font-medium">Zone</th>
                      <th className="py-3 px-3 font-medium">Statut</th>
                      <th className="py-3 px-3 font-medium">Mois</th>
                      <th className="py-3 px-3 font-medium">Solde</th>
                      <th className="py-3 px-3 font-medium">Puissance</th>
                      <th className="py-3 px-3 font-medium">Présence</th>
                      <th className="py-3 px-4 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100">
                    {filteredMeters.map((m) => {
                      const online = isMeterOnline(m.last_seen_at, nowMs);
                      const isExpanded = expandedId === m.id;
                      const mCircuits = circuits.filter((c) => c.meter_id === m.id);
                      const mEvents = events.filter((e) => e.meter_id === m.id).slice(0, 4);
                      const barPct = Math.max(3, Math.round((Number(m.month_kwh) / maxMonthKwh) * 100));

                      return (
                        <React.Fragment key={m.id}>
                          <tr className="hover:bg-neutral-50/70">
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-2">
                                {m.zone_type === 'study_room' ? (
                                  <BookIcon className="w-4 h-4 text-neutral-500 shrink-0" />
                                ) : (
                                  <BoltIcon className="w-4 h-4 text-neutral-500 shrink-0" />
                                )}
                                <div>
                                  <p className="font-semibold text-black">
                                    {m.building} · {m.room_label}
                                  </p>
                                  <p className="text-[11px] text-neutral-400">
                                    {m.device_uid} {m.is_simulated ? '· simulé' : '· Wokwi réel'}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="py-3 px-3">
                              <div className="flex flex-wrap items-center gap-1">
                                <span
                                  className={`w-2 h-2 rounded-full ${
                                    online ? 'bg-emerald-500' : 'bg-neutral-300'
                                  }`}
                                  title={online ? 'En ligne' : 'Hors ligne'}
                                />
                                {m.tech_locked ? (
                                  <span className="px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200 text-[10px] font-medium">
                                    Verrouillé
                                  </span>
                                ) : m.zone_type === 'study_room' ? (
                                  <span className="px-2 py-0.5 rounded-full bg-neutral-100 text-neutral-700 border border-neutral-200 text-[10px] font-medium">
                                    PIR auto
                                  </span>
                                ) : m.quota_exhausted ? (
                                  <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-medium">
                                    Éclairage seul
                                  </span>
                                ) : (
                                  <span className="text-neutral-600">{online ? 'Actif' : 'Hors ligne'}</span>
                                )}
                              </div>
                            </td>
                            <td className="py-3 px-3 min-w-[130px]">
                              <p className="font-semibold tabular-nums">{formatKwh(m.month_kwh, 1)}</p>
                              <div className="h-1.5 w-24 bg-neutral-100 rounded-full overflow-hidden mt-1">
                                <div className="h-full bg-black rounded-full" style={{ width: `${barPct}%` }} />
                              </div>
                            </td>
                            <td className="py-3 px-3 tabular-nums">
                              {m.zone_type === 'study_room' ? (
                                <span className="text-neutral-400">Hors quota</span>
                              ) : (
                                <span
                                  className={
                                    m.quota_exhausted
                                      ? 'text-red-600 font-semibold'
                                      : Number(m.balance_kwh) <= Number(m.low_quota_warn_kwh)
                                        ? 'text-amber-700 font-medium'
                                        : ''
                                  }
                                >
                                  {formatKwh(m.balance_kwh, 2)}
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-3 font-medium tabular-nums">
                              {formatWatts(m.current_power_w)}
                            </td>
                            <td className="py-3 px-3 text-neutral-600">
                              {presenceLabel(m.presence_state)}
                            </td>
                            <td className="py-3 px-4 text-right">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={relayBusyKey === `${m.id}:main`}
                                  onClick={() => void handleSetRelay(m.id, m.tech_locked, null)}
                                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer disabled:opacity-50 ${
                                    m.tech_locked
                                      ? 'border-black bg-black text-white'
                                      : 'border-neutral-300 bg-white text-black hover:bg-neutral-50'
                                  }`}
                                >
                                  {m.tech_locked ? (
                                    <>
                                      <UnlockIcon className="w-3 h-3" /> Rétablir
                                    </>
                                  ) : (
                                    <>
                                      <LockIcon className="w-3 h-3" /> Couper
                                    </>
                                  )}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setExpandedId(isExpanded ? null : m.id)}
                                  className="p-1.5 border border-neutral-200 rounded-lg hover:bg-neutral-100 cursor-pointer"
                                  title="Détails circuits"
                                >
                                  <ChevronDownIcon
                                    className={`w-3.5 h-3.5 transition-transform ${
                                      isExpanded ? 'rotate-180' : ''
                                    }`}
                                  />
                                </button>
                              </div>
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="bg-neutral-50/70">
                              <td colSpan={7} className="p-4">
                                <div className="grid md:grid-cols-2 gap-4">
                                  <div className="space-y-2">
                                    <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
                                      Circuits individuels
                                    </p>
                                    <div className="border border-neutral-200 bg-white rounded-xl divide-y divide-neutral-100">
                                      {mCircuits.map((c) => {
                                        const busyKey = `${m.id}:${c.code}`;
                                        return (
                                          <div
                                            key={c.id}
                                            className="px-3 py-2 flex items-center justify-between gap-2"
                                          >
                                            <div>
                                              <p className="font-medium text-black">{c.label}</p>
                                              <p className="text-[11px] text-neutral-500 tabular-nums">
                                                {formatWatts(c.last_power_w)}
                                                {c.fault_flag ? ` · Défaut: ${c.fault_flag}` : ''}
                                              </p>
                                            </div>
                                            <button
                                              type="button"
                                              disabled={relayBusyKey === busyKey || m.tech_locked}
                                              onClick={() => void handleSetRelay(m.id, !c.relay_on, c.code)}
                                              className={`px-3 py-1 rounded-full text-[11px] font-semibold border cursor-pointer disabled:opacity-40 ${
                                                c.relay_on
                                                  ? 'bg-black text-white border-black'
                                                  : 'bg-white text-black border-neutral-300'
                                              }`}
                                            >
                                              {c.relay_on ? 'ON' : 'OFF'}
                                            </button>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>

                                  <div className="space-y-2">
                                    <p className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
                                      Derniers appareils détectés (NILM)
                                    </p>
                                    <div className="border border-neutral-200 bg-white rounded-xl divide-y divide-neutral-100">
                                      {mEvents.length === 0 ? (
                                        <p className="p-3 text-neutral-500">Aucun événement récent.</p>
                                      ) : (
                                        mEvents.map((ev) => (
                                          <div
                                            key={ev.id}
                                            className="px-3 py-2 flex items-center justify-between gap-2"
                                          >
                                            <span className="truncate">{ev.device_guess}</span>
                                            <span className="tabular-nums font-medium shrink-0">
                                              {ev.delta_power_w > 0 ? '+' : ''}
                                              {Math.round(ev.delta_power_w)} W
                                            </span>
                                          </div>
                                        ))
                                      )}
                                    </div>
                                    {m.zone_type === 'dorm_room' && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setScope('room');
                                          setTargetMeterId(m.id);
                                          setTab('quotas');
                                        }}
                                        className="text-xs underline text-neutral-700 hover:text-black cursor-pointer"
                                      >
                                        Ajuster le quota de cette chambre →
                                      </button>
                                    )}
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {/* Onglet 2 : Gestion des quotas (chambre, bâtiment ou tout le campus) */}
        {tab === 'quotas' && (
          <section className="grid lg:grid-cols-2 gap-6">
            <div className="border border-neutral-200 rounded-2xl p-5 space-y-4">
              <div>
                <h2 className="text-sm font-semibold">Attribuer, augmenter ou baisser un solde</h2>
                <p className="text-xs text-neutral-500 mt-0.5">
                  Les salles d’étude ({studyMeters.length}) sont automatiquement exclues des quotas. Les
                  chambres verrouillées restent coupées.
                </p>
              </div>

              <form onSubmit={handleAdjustQuota} className="space-y-3.5 text-xs">
                <div className="space-y-1">
                  <label className="font-medium text-neutral-600">Portée</label>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        ['campus', 'Tout le campus'],
                        ['building', 'Bâtiment'],
                        ['room', '1 chambre'],
                      ] as const
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setScope(v)}
                        className={`py-2 px-2 rounded-xl border font-medium cursor-pointer ${
                          scope === v ? 'bg-black text-white border-black' : 'border-neutral-200'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {scope === 'building' && (
                  <div className="space-y-1">
                    <label htmlFor="adj-bld" className="font-medium text-neutral-600">
                      Bâtiment cible
                    </label>
                    <select
                      id="adj-bld"
                      value={targetBuilding}
                      onChange={(e) => setTargetBuilding(e.target.value)}
                      className="w-full border border-neutral-300 rounded-xl px-3 py-2 bg-white"
                    >
                      {dormBuildings.map((b) => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {scope === 'room' && (
                  <div className="space-y-1">
                    <label htmlFor="adj-room" className="font-medium text-neutral-600">
                      Chambre cible
                    </label>
                    <select
                      id="adj-room"
                      value={targetMeterId}
                      onChange={(e) => setTargetMeterId(e.target.value)}
                      className="w-full border border-neutral-300 rounded-xl px-3 py-2 bg-white"
                    >
                      {dormMeters.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.building} · {m.room_label} (solde : {formatKwh(m.balance_kwh, 2)})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="space-y-1">
                  <label className="font-medium text-neutral-600">Action</label>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        ['add', 'Augmenter (+)'],
                        ['sub', 'Baisser (−)'],
                        ['set', 'Fixer (=)'],
                      ] as const
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setMode(v)}
                        className={`py-2 px-2 rounded-xl border font-medium cursor-pointer ${
                          mode === v ? 'bg-black text-white border-black' : 'border-neutral-200'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="space-y-1">
                    <label htmlFor="adj-amt" className="font-medium text-neutral-600">
                      Montant (kWh)
                    </label>
                    <input
                      id="adj-amt"
                      type="number"
                      min="0"
                      step="0.5"
                      required
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      className="w-full border border-neutral-300 rounded-xl px-3 py-2 tabular-nums"
                    />
                  </div>
                  <div className="col-span-2 space-y-1">
                    <label htmlFor="adj-reason" className="font-medium text-neutral-600">
                      Motif (visible par l’étudiant)
                    </label>
                    <input
                      id="adj-reason"
                      type="text"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="Ex. Bonus période d’examens"
                      className="w-full border border-neutral-300 rounded-xl px-3 py-2"
                    />
                  </div>
                </div>

                {mode === 'set' && (
                  <label className="flex items-center gap-2 text-neutral-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={syncMonthlyRef}
                      onChange={(e) => setSyncMonthlyRef(e.target.checked)}
                    />
                    Mettre aussi à jour le quota mensuel de référence
                  </label>
                )}

                <div className="pt-1 flex items-center justify-between text-[11px] text-neutral-500">
                  <span>{targetCountPreview} chambre(s) concernée(s)</span>
                </div>

                <button
                  type="submit"
                  disabled={quotaBusy || targetCountPreview === 0}
                  className="w-full bg-black text-white rounded-xl py-2.5 text-xs font-semibold hover:bg-neutral-800 disabled:opacity-50 cursor-pointer"
                >
                  {quotaBusy ? 'Application...' : 'Appliquer l’ajustement'}
                </button>
              </form>

              <div className="pt-4 border-t border-neutral-200 flex items-center justify-between gap-3">
                <div className="text-xs">
                  <p className="font-semibold">Renouvellement mensuel</p>
                  <p className="text-neutral-500">
                    Réinitialise les {dormMeters.length} chambres à leur quota de référence.
                  </p>
                </div>
                {confirmReset ? (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={quotaBusy}
                      onClick={() => void handleMonthlyReset()}
                      className="bg-red-600 text-white rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer"
                    >
                      Confirmer
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmReset(false)}
                      className="border border-neutral-300 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer"
                    >
                      Annuler
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmReset(true)}
                    className="border border-neutral-300 rounded-xl px-3 py-1.5 text-xs font-medium hover:bg-neutral-50 shrink-0 cursor-pointer"
                  >
                    Lancer le reset
                  </button>
                )}
              </div>
            </div>

            <div className="border border-neutral-200 rounded-2xl p-5 space-y-3">
              <h2 className="text-sm font-semibold">Journal des ajustements récents</h2>
              {adjustments.length === 0 ? (
                <p className="text-xs text-neutral-500">Aucun ajustement enregistré pour le moment.</p>
              ) : (
                <div className="divide-y divide-neutral-100 text-xs">
                  {adjustments.map((adj) => {
                    const m = adj.target_meter_id ? meterById.get(adj.target_meter_id) : undefined;
                    const scopeTxt =
                      adj.scope === 'campus'
                        ? 'Tout le campus'
                        : adj.scope === 'building'
                          ? adj.target_building ?? 'Bâtiment'
                          : m
                            ? `${m.building} · ${m.room_label}`
                            : 'Chambre';
                    const op = adj.mode === 'add' ? '+' : adj.mode === 'sub' ? '−' : '=';
                    return (
                      <div key={adj.id} className="py-3 flex items-start justify-between gap-3">
                        <div>
                          <p className="font-medium text-black">
                            {scopeTxt} ·{' '}
                            <span className="tabular-nums">
                              {op}
                              {formatKwh(adj.amount_kwh, 2)}
                            </span>
                          </p>
                          <p className="text-neutral-500 mt-0.5">{adj.reason}</p>
                        </div>
                        <div className="text-right text-[11px] text-neutral-400 shrink-0">
                          <p>{adj.affected_count} ch.</p>
                          <p>{formatRelativeTime(adj.created_at, nowMs)}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        )}

        {/* Onglet 3 : Demandes de dérogation (plaidoyers) */}
        {tab === 'requests' && (
          <section className="space-y-4">
            <h2 className="text-sm font-semibold">
              Demandes en attente ({pendingRequests.length})
            </h2>
            {pendingRequests.length === 0 ? (
              <div className="border border-neutral-200 rounded-2xl p-6 text-xs text-neutral-500">
                Aucune demande étudiante en attente.
              </div>
            ) : (
              <div className="grid md:grid-cols-2 gap-4">
                {pendingRequests.map((r) => {
                  const m = meterById.get(r.meter_id);
                  return (
                    <div
                      key={r.id}
                      className="border border-amber-200 bg-amber-50/40 rounded-2xl p-4 space-y-3 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="font-semibold text-sm text-black">
                            {m ? `${m.building} · ${m.room_label}` : 'Chambre'}
                          </p>
                          <p className="text-neutral-500 mt-0.5">
                            Solde actuel : {m ? formatKwh(m.balance_kwh, 2) : '—'} · Mois :{' '}
                            {m ? formatKwh(m.month_kwh, 1) : '—'}
                          </p>
                        </div>
                        <span className="text-[11px] text-neutral-500">
                          {formatRelativeTime(r.created_at, nowMs)}
                        </span>
                      </div>

                      <p className="bg-white border border-neutral-200 rounded-xl p-3 text-neutral-800">
                        {r.reason}
                      </p>

                      <div className="grid grid-cols-3 gap-2">
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={grantInputs[r.id] ?? ''}
                          onChange={(e) =>
                            setGrantInputs((prev) => ({ ...prev, [r.id]: e.target.value }))
                          }
                          placeholder="kWh"
                          className="border border-neutral-300 bg-white rounded-lg px-2.5 py-1.5 tabular-nums"
                        />
                        <input
                          type="text"
                          value={noteInputs[r.id] ?? ''}
                          onChange={(e) =>
                            setNoteInputs((prev) => ({ ...prev, [r.id]: e.target.value }))
                          }
                          placeholder="Note pour l’étudiant"
                          className="col-span-2 border border-neutral-300 bg-white rounded-lg px-2.5 py-1.5"
                        />
                      </div>

                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={reviewBusyId === r.id}
                          onClick={() => void handleReviewRequest(r.id, true)}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 bg-black text-white rounded-xl py-2 font-medium cursor-pointer disabled:opacity-50"
                        >
                          <CheckIcon className="w-3.5 h-3.5" /> Approuver
                        </button>
                        <button
                          type="button"
                          disabled={reviewBusyId === r.id}
                          onClick={() => void handleReviewRequest(r.id, false)}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 bg-white border border-neutral-300 rounded-xl py-2 font-medium cursor-pointer disabled:opacity-50"
                        >
                          <XIcon className="w-3.5 h-3.5" /> Refuser
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {requests.filter((r) => r.status !== 'pending').length > 0 && (
              <div className="border border-neutral-200 rounded-2xl p-4 space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
                  Historique
                </h3>
                <div className="divide-y divide-neutral-100 text-xs">
                  {requests
                    .filter((r) => r.status !== 'pending')
                    .map((r) => {
                      const m = meterById.get(r.meter_id);
                      return (
                        <div key={r.id} className="py-2.5 flex items-center justify-between gap-2">
                          <div>
                            <span className="font-medium">
                              {m ? `${m.building} · ${m.room_label}` : 'Chambre'}
                            </span>{' '}
                            — {r.status === 'approved' ? `Approuvée (+${formatKwh(r.granted_kwh ?? 0, 1)})` : 'Refusée'}
                            {r.admin_note ? ` · ${r.admin_note}` : ''}
                          </div>
                          <span className="text-[11px] text-neutral-400 shrink-0">
                            {formatRelativeTime(r.reviewed_at ?? r.created_at, nowMs)}
                          </span>
                        </div>
                      );
                    })}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Onglet 4 : Journal des alertes & pannes + NILM */}
        {tab === 'alerts' && (
          <section className="grid lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 space-y-3">
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ['open', 'Ouvertes'],
                    ['critical', 'Critiques'],
                    ['tech', 'Techniques'],
                    ['all', 'Toutes'],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setAlertFilter(k)}
                    className={`px-3 py-1 rounded-lg text-xs border cursor-pointer ${
                      alertFilter === k
                        ? 'border-black bg-neutral-100 font-semibold'
                        : 'border-neutral-200 text-neutral-600'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="space-y-2.5">
                {filteredAlerts.length === 0 ? (
                  <div className="border border-neutral-200 rounded-2xl p-6 text-xs text-neutral-500">
                    Aucune alerte dans ce filtre.
                  </div>
                ) : (
                  filteredAlerts.map((a) => {
                    const m = meterById.get(a.meter_id);
                    return (
                      <div
                        key={a.id}
                        className={`border rounded-2xl p-4 text-xs space-y-1.5 ${
                          a.severity === 'critical'
                            ? 'border-red-200 bg-red-50/50'
                            : a.severity === 'warning'
                              ? 'border-amber-200 bg-amber-50/50'
                              : 'border-neutral-200 bg-white'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-1.5 font-semibold text-black">
                            {a.severity !== 'info' && <AlertIcon className="w-3.5 h-3.5 shrink-0" />}
                            <span>{a.title}</span>
                          </div>
                          <span className="text-[11px] text-neutral-500 shrink-0">
                            {formatRelativeTime(a.created_at, nowMs)}
                          </span>
                        </div>
                        <p className="text-neutral-700">{a.message}</p>
                        {a.status !== 'resolved' && (
                          <div className="flex items-center gap-2 pt-1.5">
                            {a.status === 'open' && (
                              <button
                                type="button"
                                onClick={() => void handleResolveAlert(a.id, 'acknowledged')}
                                className="bg-white border border-neutral-300 rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-neutral-50 cursor-pointer"
                              >
                                Acquitter
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleResolveAlert(a.id, 'resolved')}
                              className="bg-black text-white rounded-lg px-2.5 py-1 text-[11px] font-medium hover:bg-neutral-800 cursor-pointer"
                            >
                              Marquer résolue
                            </button>
                          </div>
                        )}
                        <p className="text-[11px] text-neutral-500">
                          {m ? `${m.building} · ${m.room_label}` : 'Zone'} · {a.status} · audience {a.audience}
                        </p>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
                Appareils détectés campus
              </h3>
              <div className="border border-neutral-200 rounded-2xl divide-y divide-neutral-100 text-xs">
                {events.length === 0 ? (
                  <p className="p-4 text-neutral-500">Aucun événement.</p>
                ) : (
                  events.slice(0, 12).map((ev) => {
                    const m = meterById.get(ev.meter_id);
                    return (
                      <div key={ev.id} className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-medium truncate">{ev.device_guess}</p>
                          <p className="text-[11px] text-neutral-400">
                            {m ? `${m.building} · ${m.room_label}` : 'Zone'} ·{' '}
                            {formatRelativeTime(ev.detected_at, nowMs)}
                          </p>
                        </div>
                        <span className="tabular-nums font-medium shrink-0">
                          {ev.delta_power_w > 0 ? '+' : ''}
                          {Math.round(ev.delta_power_w)} W
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
