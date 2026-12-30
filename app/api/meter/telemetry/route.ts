import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import * as webpush from 'web-push';

const CIRCUIT_CODES = ['lighting', 'fan', 'outlets'] as const;
type CircuitCode = (typeof CIRCUIT_CODES)[number];

const LOG_INTERVAL_MS = Math.max(5000, Number(process.env.DB_LOG_INTERVAL_MS) || 60000);
const ABSENCE_MS = Math.max(30, Number(process.env.ABSENCE_ALERT_SEC) || 1800) * 1000;
const PROFILE_UPDATE_MS = 5 * 60 * 1000;

interface RuntimeState {
  last_logged_power_w: number | null;
  last_telemetry_log_at: string | null;
  buffered_delta_kwh: number;
  prev_outlets_w: number | null;
  prev_lighting_on: boolean | null;
  prev_fan_on: boolean | null;
  prev_outlets_on: boolean | null;
  prev_motion: boolean;
  last_profile_save_at: string | null;
  low_quota_alert_sent: boolean;
  alert_cooldowns: Record<string, number>;
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractDeviceToken(req: NextRequest): string {
  const headerToken = (req.headers.get('x-iconso-token') ?? '').trim();
  if (headerToken) return headerToken;
  const auth = req.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

function createAdminClient(): SupabaseClient {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '').trim();
  if (!url || !key) {
    throw new Error('Variables Supabase serveur manquantes.');
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function getPushConfig() {
  const publicKey = (
    process.env.VAPID_PUBLIC_KEY ||
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ||
    ''
  ).trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = (process.env.VAPID_SUBJECT || 'mailto:admin@iconso.campus').trim();
  return { enabled: Boolean(publicKey && privateKey), publicKey, privateKey, subject };
}

async function sendWebPushForMeter(
  supabase: SupabaseClient,
  meterId: string,
  title: string,
  body: string,
  tag: string
) {
  const pushCfg = getPushConfig();
  if (!pushCfg.enabled) return;

  try {
    webpush.setVapidDetails(pushCfg.subject, pushCfg.publicKey, pushCfg.privateKey);
    const { data: subs } = await supabase
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth, meter_id')
      .or(`meter_id.eq.${meterId},meter_id.is.null`);

    if (!subs || subs.length === 0) return;

    const payload = JSON.stringify({ title, body, tag: tag || 'iconso-alert' });
    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            payload
          );
        } catch (err: unknown) {
          const status =
            typeof err === 'object' && err !== null && 'statusCode' in err
              ? Number((err as { statusCode?: number }).statusCode)
              : 0;
          if (status === 404 || status === 410) {
            await supabase.from('push_subscriptions').delete().eq('id', sub.id);
          }
        }
      })
    );
  } catch (err) {
    console.error('[PUSH]', err instanceof Error ? err.message : err);
  }
}

function classifyOutletLoad(absDeltaW: number, pf: number) {
  if (absDeltaW <= 25) return { name: 'Chargeur téléphone', confidence: pf < 0.75 ? 0.72 : 0.55, fridgeLike: false };
  if (absDeltaW <= 90) return { name: 'PC portable', confidence: 0.78, fridgeLike: false };
  if (absDeltaW <= 180) return { name: 'Petit frigo', confidence: pf < 0.82 ? 0.86 : 0.65, fridgeLike: pf < 0.82 };
  if (absDeltaW <= 900) return { name: 'Charge moyenne (TV / équipement)', confidence: 0.62, fridgeLike: false };
  if (absDeltaW <= 1700) return { name: 'Bouilloire / fer à repasser', confidence: pf >= 0.93 ? 0.9 : 0.7, fridgeLike: false };
  return { name: 'Plaque chauffante', confidence: pf >= 0.93 ? 0.92 : 0.72, fridgeLike: false };
}

async function logDetectedEvent(
  supabase: SupabaseClient,
  meterId: string,
  circuitCode: CircuitCode,
  eventType: 'on' | 'off',
  deviceGuess: string,
  deltaPowerW: number,
  pf: number,
  confidence: number
) {
  const { error } = await supabase.from('detected_events').insert({
    meter_id: meterId,
    circuit_code: circuitCode,
    event_type: eventType,
    device_guess: deviceGuess,
    delta_power_w: Number(deltaPowerW.toFixed(2)),
    power_factor: Number.isFinite(pf) ? Number(pf.toFixed(2)) : null,
    confidence: Number(confidence.toFixed(3)),
  });
  if (error) console.error('[NILM DB]', error.message);
}

async function updateHourlyProfile(
  supabase: SupabaseClient,
  meterId: string,
  powerW: number,
  isPresent: boolean,
  now: Date
) {
  const dow = now.getUTCDay();
  const hour = now.getUTCHours();

  const { data: existing } = await supabase
    .from('room_hourly_profiles')
    .select('avg_power_w, presence_prob, samples')
    .eq('meter_id', meterId)
    .eq('day_of_week', dow)
    .eq('hour_of_day', hour)
    .maybeSingle();

  const samples = existing ? Number(existing.samples) : 0;
  const nextSamples = samples + 1;
  const alpha = samples < 20 ? 1 / nextSamples : 0.05;
  const nextAvgP = existing ? Number(existing.avg_power_w) * (1 - alpha) + powerW * alpha : powerW;
  const obsPres = isPresent ? 1 : 0;
  const nextProb = existing ? Number(existing.presence_prob) * (1 - alpha) + obsPres * alpha : obsPres;

  await supabase.from('room_hourly_profiles').upsert(
    {
      meter_id: meterId,
      day_of_week: dow,
      hour_of_day: hour,
      avg_power_w: Number(nextAvgP.toFixed(2)),
      presence_prob: Number(Math.max(0, Math.min(1, nextProb)).toFixed(3)),
      samples: nextSamples,
      updated_at: now.toISOString(),
    },
    { onConflict: 'meter_id,day_of_week,hour_of_day' }
  );
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export async function GET() {
  return NextResponse.json({ ok: true, service: 'iconso-telemetry' });
}

export async function POST(req: NextRequest) {
  try {
    const expectedToken = (process.env.METER_INGEST_TOKEN ?? '').trim();
    if (!expectedToken) {
      return NextResponse.json(
        { error: 'Variable serveur manquante : METER_INGEST_TOKEN.' },
        { status: 500 }
      );
    }

    const providedToken = extractDeviceToken(req);
    if (!tokensEqual(providedToken, expectedToken)) {
      return NextResponse.json({ error: 'Jeton compteur invalide.' }, { status: 401 });
    }

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return NextResponse.json({ error: 'JSON invalide.' }, { status: 400 });
    }

    const meterUid = String(body.meter_uid ?? '').trim();
    const powerW = Number(body.power_w);
    if (!meterUid || !Number.isFinite(powerW)) {
      return NextResponse.json({ error: 'meter_uid et power_w valides requis.' }, { status: 400 });
    }

    const voltageV = toFiniteNumber(body.voltage_v, 0);
    const currentA = toFiniteNumber(body.current_a, 0);
    const pf = toFiniteNumber(body.pf, 0);
    const deltaKwh = Math.max(0, toFiniteNumber(body.energy_delta_kwh, 0));
    const lightingW = toFiniteNumber(body.lighting_w, 0);
    const fanW = toFiniteNumber(body.fan_w, 0);
    const outletsW = toFiniteNumber(body.outlets_w, 0);
    const outletsPf = toFiniteNumber(body.outlets_pf, pf);
    const motion = Boolean(body.motion);
    const studyAutoOff = Boolean(body.study_auto_off);

    const changedSet = new Set<CircuitCode>();
    if (Array.isArray(body.changed_circuits)) {
      for (const item of body.changed_circuits) {
        const s = String(item);
        if (s === 'lighting' || s === 'fan' || s === 'outlets') {
          changedSet.add(s);
        }
      }
    }

    const supabase = createAdminClient();

    const { data: meter, error: meterErr } = await supabase
      .from('meters')
      .select(
        'id, device_uid, zone_type, tech_locked, balance_kwh, enforce_quota_cutoff, quota_exhausted, low_quota_warn_kwh, vacancy_timeout_sec, day_kwh, month_kwh, presence_state, last_seen_at, last_activity_at'
      )
      .eq('device_uid', meterUid)
      .maybeSingle();

    if (meterErr) {
      return NextResponse.json({ error: meterErr.message }, { status: 500 });
    }
    if (!meter) {
      return NextResponse.json({ error: `Compteur introuvable : ${meterUid}` }, { status: 404 });
    }

    const meterId = String(meter.id);
    const nowDate = new Date();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    const [{ data: circuitRows }, { data: rtRow }] = await Promise.all([
      supabase.from('meter_circuits').select('code, relay_on').eq('meter_id', meterId),
      supabase.from('meter_runtime_state').select('*').eq('meter_id', meterId).maybeSingle(),
    ]);

    const dbCircuits: Record<CircuitCode, boolean> = { lighting: true, fan: true, outlets: true };
    const existingCircuitCodes = new Set<CircuitCode>();
    for (const row of circuitRows ?? []) {
      const code = String(row.code);
      if (code === 'lighting' || code === 'fan' || code === 'outlets') {
        dbCircuits[code] = Boolean(row.relay_on);
        existingCircuitCodes.add(code);
      }
    }

    const reportedOn: Record<CircuitCode, boolean> = {
      lighting: body.lighting_on !== undefined ? Boolean(body.lighting_on) : dbCircuits.lighting,
      fan: body.fan_on !== undefined ? Boolean(body.fan_on) : dbCircuits.fan,
      outlets: body.outlets_on !== undefined ? Boolean(body.outlets_on) : dbCircuits.outlets,
    };

    const rawCooldowns =
      rtRow?.alert_cooldowns && typeof rtRow.alert_cooldowns === 'object'
        ? (rtRow.alert_cooldowns as Record<string, unknown>)
        : {};
    const cooldowns: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawCooldowns)) {
      const num = Number(v);
      if (Number.isFinite(num)) cooldowns[k] = num;
    }

    const rt: RuntimeState = {
      last_logged_power_w: rtRow?.last_logged_power_w != null ? Number(rtRow.last_logged_power_w) : null,
      last_telemetry_log_at: rtRow?.last_telemetry_log_at ? String(rtRow.last_telemetry_log_at) : null,
      buffered_delta_kwh: toFiniteNumber(rtRow?.buffered_delta_kwh, 0),
      prev_outlets_w: rtRow?.prev_outlets_w != null ? Number(rtRow.prev_outlets_w) : null,
      prev_lighting_on: rtRow?.prev_lighting_on != null ? Boolean(rtRow.prev_lighting_on) : null,
      prev_fan_on: rtRow?.prev_fan_on != null ? Boolean(rtRow.prev_fan_on) : null,
      prev_outlets_on: rtRow?.prev_outlets_on != null ? Boolean(rtRow.prev_outlets_on) : null,
      prev_motion: Boolean(rtRow?.prev_motion),
      last_profile_save_at: rtRow?.last_profile_save_at ? String(rtRow.last_profile_save_at) : null,
      low_quota_alert_sent: Boolean(rtRow?.low_quota_alert_sent),
      alert_cooldowns: cooldowns,
    };

    const createAlert = async (opts: {
      audience: 'student' | 'tech' | 'both';
      alertType: string;
      severity: 'info' | 'warning' | 'critical';
      title: string;
      message: string;
      circuitCode?: CircuitCode | null;
      cooldownKey?: string | null;
      cooldownMs?: number;
    }) => {
      if (opts.cooldownKey) {
        const prev = rt.alert_cooldowns[opts.cooldownKey] ?? 0;
        if (nowMs - prev < (opts.cooldownMs ?? 600000)) return;
        rt.alert_cooldowns[opts.cooldownKey] = nowMs;
      }
      const { error } = await supabase.from('alerts').insert({
        meter_id: meterId,
        audience: opts.audience,
        alert_type: opts.alertType,
        severity: opts.severity,
        title: opts.title,
        message: opts.message,
        circuit_code: opts.circuitCode ?? null,
      });
      if (error) {
        console.error('[ALERT DB]', error.message);
        return;
      }
      if (opts.audience === 'student' || opts.audience === 'both') {
        await sendWebPushForMeter(supabase, meterId, opts.title, opts.message, opts.alertType);
      }
    };

    // 1. Mise à jour atomique énergie / quota / last_seen_at
    const zoneType = meter.zone_type === 'study_room' ? 'study_room' : 'dorm_room';
    const techLocked = Boolean(meter.tech_locked);
    const enforceCutoff = Boolean(meter.enforce_quota_cutoff);
    const prevQuotaExhausted = Boolean(meter.quota_exhausted);
    const lowQuotaWarnKwh = toFiniteNumber(meter.low_quota_warn_kwh, 10);
    const vacancyTimeoutSec = toFiniteNumber(meter.vacancy_timeout_sec, 600);

    let nextBalance = toFiniteNumber(meter.balance_kwh, 0);
    let nextQuotaExhausted = zoneType === 'dorm_room' && enforceCutoff && nextBalance <= 0;

    const { data: energyData, error: energyErr } = await supabase.rpc('apply_meter_energy', {
      p_meter_id: meterId,
      p_delta_kwh: deltaKwh,
    });

    if (energyErr) {
      return NextResponse.json({ error: `[apply_meter_energy] ${energyErr.message}` }, { status: 500 });
    }

    const energyRow = Array.isArray(energyData) ? energyData[0] : energyData;
    if (energyRow) {
      nextBalance = toFiniteNumber(energyRow.balance_kwh, nextBalance);
      nextQuotaExhausted = Boolean(energyRow.quota_exhausted);
    }

    if (deltaKwh > 0) {
      rt.buffered_delta_kwh += deltaKwh;
    }

    // 2. Alertes quota
    if (zoneType === 'dorm_room') {
      if (!prevQuotaExhausted && nextQuotaExhausted) {
        await createAlert({
          audience: 'both',
          alertType: 'quota_exhausted',
          severity: 'critical',
          title: 'Quota épuisé — éclairage seul actif',
          message:
            "Brasseur et prises coupés automatiquement ; seul l'éclairage reste disponible. Attendez le 1er du mois ou envoyez une demande au service technique.",
          cooldownKey: 'quota_ex',
          cooldownMs: 60000,
        });
      }
      if (nextBalance > lowQuotaWarnKwh) {
        rt.low_quota_alert_sent = false;
      } else if (nextBalance > 0 && nextBalance <= lowQuotaWarnKwh && !rt.low_quota_alert_sent) {
        rt.low_quota_alert_sent = true;
        await createAlert({
          audience: 'student',
          alertType: 'quota_low',
          severity: 'warning',
          title: `Quota bientôt épuisé (${nextBalance.toFixed(2)} kWh)`,
          message: "Pensez à éteindre les équipements inutiles. À 0 kWh, seul l'éclairage restera alimenté.",
          cooldownKey: 'quota_low',
          cooldownMs: 30 * 60 * 1000,
        });
      }
    }

    // 3. Réconciliation des relais : DB prioritaire sauf changement local signalé par l'ESP32
    const effectiveRelay: Record<CircuitCode, boolean> = { ...dbCircuits };
    for (const code of CIRCUIT_CODES) {
      if (changedSet.has(code)) {
        effectiveRelay[code] = reportedOn[code];
      }
    }
    if (zoneType === 'study_room' && studyAutoOff && !techLocked) {
      effectiveRelay.lighting = false;
      effectiveRelay.fan = false;
      effectiveRelay.outlets = false;
    }
    if (zoneType === 'dorm_room' && nextQuotaExhausted) {
      effectiveRelay.fan = false;
      effectiveRelay.outlets = false;
    }

    const desired: Record<CircuitCode, boolean> = {
      lighting: techLocked ? false : effectiveRelay.lighting,
      fan: techLocked || nextQuotaExhausted ? false : effectiveRelay.fan,
      outlets: techLocked || nextQuotaExhausted ? false : effectiveRelay.outlets,
    };

    // 4. NILM & activité humaine
    let humanActivity = motion && !rt.prev_motion;
    if (rt.prev_lighting_on !== null && reportedOn.lighting !== rt.prev_lighting_on) {
      await logDetectedEvent(
        supabase,
        meterId,
        'lighting',
        reportedOn.lighting ? 'on' : 'off',
        'Ampoule LED (circuit Éclairage)',
        reportedOn.lighting ? Math.max(lightingW, 12) : -12,
        0.85,
        1.0
      );
      if (zoneType === 'dorm_room' && changedSet.has('lighting')) humanActivity = true;
    }
    if (rt.prev_fan_on !== null && reportedOn.fan !== rt.prev_fan_on) {
      await logDetectedEvent(
        supabase,
        meterId,
        'fan',
        reportedOn.fan ? 'on' : 'off',
        'Brasseur (circuit Brasseur)',
        reportedOn.fan ? Math.max(fanW, 65) : -65,
        0.78,
        1.0
      );
      if (zoneType === 'dorm_room' && changedSet.has('fan') && !nextQuotaExhausted) {
        humanActivity = true;
      }
    }
    if (rt.prev_outlets_w !== null) {
      const deltaOut = outletsW - rt.prev_outlets_w;
      if (Math.abs(deltaOut) >= 10) {
        const guess = classifyOutletLoad(Math.abs(deltaOut), outletsPf);
        await logDetectedEvent(
          supabase,
          meterId,
          'outlets',
          deltaOut > 0 ? 'on' : 'off',
          guess.name,
          deltaOut,
          outletsPf,
          guess.confidence
        );
        if (!guess.fridgeLike && zoneType === 'dorm_room' && !nextQuotaExhausted) {
          humanActivity = true;
        }
        if (deltaOut >= 1200) {
          await createAlert({
            audience: 'both',
            alertType: 'high_load_appliance',
            severity: 'warning',
            title: `Appareil énergivore détecté (${guess.name})`,
            message: `Saut de +${deltaOut.toFixed(0)} W sur le circuit Prises (cosφ=${outletsPf.toFixed(2)}).`,
            circuitCode: 'outlets',
            cooldownKey: 'high_load',
            cooldownMs: 10 * 60 * 1000,
          });
        }
      }
    }

    // 5. Alertes tension & relais bloqué
    if (voltageV > 0 && (voltageV < 190 || voltageV > 250)) {
      await createAlert({
        audience: 'tech',
        alertType: voltageV < 190 ? 'undervoltage' : 'overvoltage',
        severity: 'critical',
        title: `Anomalie tension (${voltageV.toFixed(0)} V)`,
        message: `Tension hors plage nominale 190–250 V relevée sur ${meterUid}.`,
        cooldownKey: 'voltage_fault',
        cooldownMs: 10 * 60 * 1000,
      });
    }

    const lastLogMs = rt.last_telemetry_log_at ? Date.parse(rt.last_telemetry_log_at) : 0;
    const circuitChecks: Array<{ code: CircuitCode; label: string; power: number }> = [
      { code: 'lighting', label: 'Éclairage', power: lightingW },
      { code: 'fan', label: 'Brasseur', power: fanW },
      { code: 'outlets', label: 'Prises', power: outletsW },
    ];

    for (const c of circuitChecks) {
      const faulty = !reportedOn[c.code] && c.power > 5;
      if (faulty) {
        await createAlert({
          audience: 'tech',
          alertType: 'relay_fault',
          severity: 'critical',
          title: `Relais bloqué (${c.label})`,
          message: `Le circuit ${c.label} est commandé OFF mais consomme encore ${c.power.toFixed(0)} W.`,
          circuitCode: c.code,
          cooldownKey: `relay_fault_${c.code}`,
          cooldownMs: 10 * 60 * 1000,
        });
      }

      const relayNeedsDbUpdate = effectiveRelay[c.code] !== dbCircuits[c.code];
      const reportedChanged =
        (c.code === 'lighting' && rt.prev_lighting_on !== reportedOn.lighting) ||
        (c.code === 'fan' && rt.prev_fan_on !== reportedOn.fan) ||
        (c.code === 'outlets' && rt.prev_outlets_on !== reportedOn.outlets);

      const isMissing = !existingCircuitCodes.has(c.code);
      if (isMissing) {
        const initRelay =
          techLocked || (c.code !== 'lighting' && nextQuotaExhausted) ? false : reportedOn[c.code];
        const { error: insCirErr } = await supabase.from('meter_circuits').insert({
          meter_id: meterId,
          code: c.code,
          label: c.code === 'outlets' ? 'Prises murales' : c.label,
          relay_on: initRelay,
          last_power_w: Number(c.power.toFixed(2)),
          fault_flag: faulty ? 'power_while_off' : null,
          last_changed_at: nowIso,
        });
        if (!insCirErr) existingCircuitCodes.add(c.code);
      } else if (relayNeedsDbUpdate || reportedChanged || faulty || nowMs - lastLogMs >= LOG_INTERVAL_MS) {
        await supabase
          .from('meter_circuits')
          .update({
            relay_on: effectiveRelay[c.code],
            last_power_w: Number(c.power.toFixed(2)),
            fault_flag: faulty ? 'power_while_off' : null,
            ...(relayNeedsDbUpdate ? { last_changed_at: nowIso } : {}),
          })
          .eq('meter_id', meterId)
          .eq('code', c.code);
      }
    }

    // 6. Présence / absence & alerte d'oubli
    let nextPresence = String(meter.presence_state || 'unknown');
    let presenceConf = 0.5;
    const meterUpdate: Record<string, unknown> = {
      current_power_w: Number(powerW.toFixed(2)),
    };

    const lastActMs = meter.last_activity_at ? Date.parse(String(meter.last_activity_at)) : nowMs;
    if (!meter.last_activity_at) {
      meterUpdate.last_activity_at = nowIso;
    }

    if (zoneType === 'study_room') {
      if (motion) {
        nextPresence = 'present';
        presenceConf = 0.98;
        meterUpdate.last_motion_at = nowIso;
        meterUpdate.last_activity_at = nowIso;
      } else if (studyAutoOff || (!reportedOn.lighting && !reportedOn.fan && !reportedOn.outlets)) {
        nextPresence = 'absent';
        presenceConf = 0.95;
        if (
          (studyAutoOff || rt.prev_lighting_on || rt.prev_fan_on || rt.prev_outlets_on) &&
          !techLocked
        ) {
          await createAlert({
            audience: 'tech',
            alertType: 'study_room_auto_off',
            severity: 'info',
            title: "Salle d'étude coupée (absence)",
            message: `${meterUid} : coupure automatique après inactivité détectée par le capteur de présence.`,
            cooldownKey: 'study_auto_off',
            cooldownMs: 5 * 60 * 1000,
          });
        }
      }
    } else if (motion || humanActivity) {
      nextPresence = 'present';
      presenceConf = motion ? 0.95 : 0.8;
      meterUpdate.last_activity_at = nowIso;
      if (motion) meterUpdate.last_motion_at = nowIso;
    } else if (nowMs - lastActMs >= ABSENCE_MS) {
      nextPresence = 'absent';
      presenceConf = 0.78;
      const openLoads: string[] = [];
      if (desired.lighting) openLoads.push('Éclairage');
      if (desired.fan) openLoads.push('Brasseur');
      if (openLoads.length > 0 && !techLocked) {
        await createAlert({
          audience: 'student',
          alertType: 'forgotten_load_absent',
          severity: 'warning',
          title: `${openLoads.join(' et ')} encore actif${openLoads.length > 1 ? 's' : ''}`,
          message: `Aucune activité récente détectée dans votre chambre. Êtes-vous absent ? Vous pouvez couper ${openLoads.join(' et ')} à distance.`,
          circuitCode: desired.fan ? 'fan' : 'lighting',
          cooldownKey: 'forgotten_absent',
          cooldownMs: ABSENCE_MS,
        });
      }
    }

    meterUpdate.presence_state = nextPresence;
    meterUpdate.presence_confidence = presenceConf;

    // 7. Historique telemetry_readings
    const circuitStateChanged =
      (rt.prev_lighting_on !== null && reportedOn.lighting !== rt.prev_lighting_on) ||
      (rt.prev_fan_on !== null && reportedOn.fan !== rt.prev_fan_on) ||
      (rt.prev_outlets_on !== null && reportedOn.outlets !== rt.prev_outlets_on);
    const powerJumped =
      rt.last_logged_power_w === null || Math.abs(powerW - rt.last_logged_power_w) >= 100;
    const shouldInsertReading =
      nowMs - lastLogMs >= LOG_INTERVAL_MS ||
      circuitStateChanged ||
      (powerJumped && nowMs - lastLogMs >= 5000);

    if (shouldInsertReading) {
      const deltaToSave = Number(rt.buffered_delta_kwh.toFixed(5));
      const { error: telErr } = await supabase.from('telemetry_readings').insert({
        meter_id: meterId,
        outlet_id: null,
        voltage_v: voltageV,
        current_a: currentA,
        power_w: powerW,
        power_factor: pf,
        energy_delta_kwh: deltaToSave,
      });
      if (!telErr) {
        rt.buffered_delta_kwh = Math.max(0, rt.buffered_delta_kwh - deltaToSave);
        rt.last_telemetry_log_at = nowIso;
        rt.last_logged_power_w = powerW;
      } else {
        console.error('[DB] Erreur insertion mesure :', telErr.message);
      }
    }

    // 8. Profil horaire toutes les 5 min
    const lastProfMs = rt.last_profile_save_at ? Date.parse(rt.last_profile_save_at) : 0;
    if (nowMs - lastProfMs >= PROFILE_UPDATE_MS) {
      rt.last_profile_save_at = nowIso;
      await updateHourlyProfile(supabase, meterId, powerW, nextPresence === 'present', nowDate);
    }

    // 9. Sauvegarde meters + état runtime
    await Promise.all([
      supabase.from('meters').update(meterUpdate).eq('id', meterId),
      supabase.from('meter_runtime_state').upsert(
        {
          meter_id: meterId,
          last_logged_power_w: rt.last_logged_power_w,
          last_telemetry_log_at: rt.last_telemetry_log_at,
          buffered_delta_kwh: Number(rt.buffered_delta_kwh.toFixed(6)),
          prev_outlets_w: outletsW,
          prev_lighting_on: reportedOn.lighting,
          prev_fan_on: reportedOn.fan,
          prev_outlets_on: reportedOn.outlets,
          prev_motion: motion,
          last_profile_save_at: rt.last_profile_save_at,
          low_quota_alert_sent: rt.low_quota_alert_sent,
          alert_cooldowns: rt.alert_cooldowns,
          updated_at: nowIso,
        },
        { onConflict: 'meter_id' }
      ),
    ]);

    return NextResponse.json({
      ok: true,
      meter_uid: meterUid,
      zone_type: zoneType,
      tech_locked: techLocked,
      enforce_quota_cutoff: enforceCutoff,
      quota_exhausted: nextQuotaExhausted,
      balance_kwh: Number(nextBalance.toFixed(3)),
      vacancy_timeout_sec: vacancyTimeoutSec,
      lighting_on: desired.lighting,
      fan_on: desired.fan,
      outlets_on: desired.outlets,
      presence_state: nextPresence,
      server_time: nowIso,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erreur serveur.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
