import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function getPublicEnv() {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim();
  const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '').trim();
  if (!url || !anonKey) {
    throw new Error(
      'Variables publiques manquantes : NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY.'
    );
  }
  return { url, anonKey };
}

function describeKeyKind(key: string): string {
  if (!key) return 'absente';
  if (key.startsWith('sb_secret_')) return 'sb_secret';
  if (key.startsWith('sb_publishable_')) return 'ERREUR: cle publishable au lieu de secret';
  if (key.startsWith('eyJ')) return 'legacy_jwt';
  return 'format_inconnu';
}

function formatAdminErr(step: string, message: string, keyKind: string): string {
  return `[${step}] ${message} (clé serveur: ${keyKind})`;
}

function createUserClient(token: string) {
  const { url, anonKey } = getPublicEnv();
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

function createAdminClient() {
  const { url } = getPublicEnv();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
  if (!serviceKey) {
    throw new Error('Variable serveur manquante : SUPABASE_SERVICE_ROLE_KEY.');
  }
  const client = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return { client, keyKind: describeKeyKind(serviceKey) };
}

async function requireTechAdmin(req: NextRequest) {
  const authHeader = req.headers.get('authorization') ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return { error: 'Authentification requise (en-tête Bearer absent).', status: 401 as const };
  }

  const userClient = createUserClient(token);
  const { data: userData, error: userErr } = await userClient.auth.getUser(token);
  if (userErr || !userData.user) {
    return {
      error: `Session invalide ou expirée (${userErr?.message ?? 'utilisateur introuvable'}).`,
      status: 401 as const,
    };
  }

  const { data: prof, error: profErr } = await userClient
    .from('profiles')
    .select('role')
    .eq('id', userData.user.id)
    .maybeSingle();

  if (profErr) {
    return { error: `Lecture profil impossible (${profErr.message}).`, status: 500 as const };
  }
  if (prof?.role !== 'tech_admin') {
    return { error: 'Accès réservé au rôle tech_admin.', status: 403 as const };
  }

  return { user: userData.user };
}

async function findUserByEmail(
  supabaseAdmin: SupabaseClient,
  keyKind: string,
  email: string
) {
  const target = email.toLowerCase();
  for (let page = 1; page <= 10; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({
      page,
      perPage: 1000,
    });
    if (error) {
      throw new Error(formatAdminErr('listUsers', error.message, keyKind));
    }
    const found = data.users.find((u) => u.email?.toLowerCase() === target);
    if (found) return found;
    if (data.users.length < 1000) break;
  }
  return null;
}

async function ensureStudentAccount(
  supabaseAdmin: SupabaseClient,
  keyKind: string,
  params: {
    email: string;
    password?: string;
    fullName?: string;
    building: string;
    roomLabel: string;
    phone?: string;
  }
) {
  const email = params.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    throw new Error('Adresse email étudiante invalide.');
  }

  let user = await findUserByEmail(supabaseAdmin, keyKind, email);
  let invited = false;

  const password = params.password?.trim();
  if (!user) {
    if (password && password.length > 0) {
      if (password.length < 6) {
        throw new Error('Le mot de passe initial doit contenir au moins 6 caractères.');
      }
      const { data, error } = await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: params.fullName ? { full_name: params.fullName } : undefined,
      });
      if (error || !data.user) {
        throw new Error(
          formatAdminErr('createUser', error?.message || 'Impossible de créer le compte.', keyKind)
        );
      }
      user = data.user;
    } else {
      const { data, error } = await supabaseAdmin.auth.admin.inviteUserByEmail(email, {
        data: params.fullName ? { full_name: params.fullName } : undefined,
      });
      if (error || !data.user) {
        throw new Error(
          formatAdminErr(
            'inviteUserByEmail',
            error?.message || 'Impossible d’inviter cet email (essaie avec un mot de passe initial).',
            keyKind
          )
        );
      }
      user = data.user;
      invited = true;
    }
  } else if (password && password.length > 0) {
    if (password.length < 6) {
      throw new Error('Le mot de passe doit contenir au moins 6 caractères.');
    }
    const { data, error } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
      password,
      email_confirm: true,
    });
    if (error || !data.user) {
      throw new Error(
        formatAdminErr('updateUserById', error?.message || 'Impossible de définir le mot de passe.', keyKind)
      );
    }
    user = data.user;
  }

  const { data: existingProf } = await supabaseAdmin
    .from('profiles')
    .select('role, full_name, phone')
    .eq('id', user.id)
    .maybeSingle();

  const roleToKeep = existingProf?.role === 'tech_admin' ? 'tech_admin' : 'student';

  const { error: profErr } = await supabaseAdmin.from('profiles').upsert(
    {
      id: user.id,
      role: roleToKeep,
      full_name: params.fullName?.trim() || existingProf?.full_name || email.split('@')[0],
      building: params.building,
      room_label: params.roomLabel,
      phone: params.phone?.trim() || existingProf?.phone || null,
    },
    { onConflict: 'id' }
  );

  if (profErr) {
    throw new Error(formatAdminErr('profiles.upsert', profErr.message, keyKind));
  }

  return { userId: user.id, email, invited };
}

export async function GET(req: NextRequest) {
  try {
    const auth = await requireTechAdmin(req);
    if ('error' in auth) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { client: supabaseAdmin, keyKind } = createAdminClient();
    const { data, error } = await supabaseAdmin
      .from('meters')
      .select(
        'id, owner_id, assigned_email, label, device_uid, building, room_label, monthly_quota_kwh, balance_kwh, day_kwh, month_kwh, current_power_w, phone_sms, zone_type, is_simulated, tech_locked, last_seen_at'
      )
      .order('building', { ascending: true })
      .order('room_label', { ascending: true });

    if (error) {
      return NextResponse.json(
        { error: formatAdminErr('meters.select', error.message, keyKind) },
        { status: 500 }
      );
    }

    return NextResponse.json({ rooms: data ?? [] });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erreur serveur.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireTechAdmin(req);
    if ('error' in auth) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { client: supabaseAdmin, keyKind } = createAdminClient();
    const body = await req.json();
    const building = String(body.building ?? '').trim();
    const roomLabel = String(body.room_label ?? '').trim();
    const email = String(body.email ?? '').trim().toLowerCase();
    const password = body.password ? String(body.password) : undefined;
    const fullName = body.full_name ? String(body.full_name).trim() : undefined;
    const phone = body.phone ? String(body.phone).trim() : undefined;
    const quotaRaw = Number(body.monthly_quota_kwh ?? 60);

    if (!building || !roomLabel || !email) {
      return NextResponse.json(
        { error: 'Bâtiment, chambre et email étudiant sont obligatoires.' },
        { status: 400 }
      );
    }
    if (!Number.isFinite(quotaRaw) || quotaRaw <= 0) {
      return NextResponse.json(
        { error: 'Le quota mensuel (kWh) doit être un nombre positif.' },
        { status: 400 }
      );
    }

    const defaultUid = `ESP-${building}-${roomLabel}`
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '');
    const deviceUid = String(body.device_uid ?? '').trim() || defaultUid;
    const label = String(body.label ?? '').trim() || `${building} · ${roomLabel}`;

    const account = await ensureStudentAccount(supabaseAdmin, keyKind, {
      email,
      password,
      fullName,
      building,
      roomLabel,
      phone,
    });

    const insertPayload: Record<string, unknown> = {
      owner_id: account.userId,
      assigned_email: account.email,
      building,
      room_label: roomLabel,
      label,
      device_uid: deviceUid,
      monthly_quota_kwh: quotaRaw,
      balance_kwh: quotaRaw,
      phone_sms: phone || '',
      is_simulated: Boolean(body.is_simulated ?? false),
    };
    if (body.zone_type) {
      insertPayload.zone_type = String(body.zone_type);
    }

    const { data, error } = await supabaseAdmin
      .from('meters')
      .insert(insertPayload)
      .select('id, owner_id, assigned_email, label, device_uid, building, room_label, monthly_quota_kwh, balance_kwh')
      .single();

    if (error) {
      return NextResponse.json(
        { error: formatAdminErr('meters.insert', error.message, keyKind) },
        { status: 400 }
      );
    }

    const { data: existingCir } = await supabaseAdmin
      .from('meter_circuits')
      .select('code')
      .eq('meter_id', data.id);
    const existingCodes = new Set((existingCir ?? []).map((c) => String(c.code)));
    const defaultCircuits = [
      { meter_id: data.id, code: 'lighting', label: 'Éclairage', relay_on: true, last_power_w: 0 },
      { meter_id: data.id, code: 'fan', label: 'Brasseur', relay_on: true, last_power_w: 0 },
      { meter_id: data.id, code: 'outlets', label: 'Prises murales', relay_on: true, last_power_w: 0 },
    ].filter((c) => !existingCodes.has(c.code));
    if (defaultCircuits.length > 0) {
      const { error: cirErr } = await supabaseAdmin.from('meter_circuits').insert(defaultCircuits);
      if (cirErr) {
        console.error('[POST /api/admin/rooms] meter_circuits.insert:', cirErr.message);
      }
    }

    return NextResponse.json({ room: data, invited: account.invited }, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erreur serveur.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const auth = await requireTechAdmin(req);
    if ('error' in auth) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { client: supabaseAdmin, keyKind } = createAdminClient();
    const body = await req.json();
    const meterId = String(body.meter_id ?? '').trim();
    if (!meterId) {
      return NextResponse.json({ error: 'meter_id manquant.' }, { status: 400 });
    }

    const { data: current, error: fetchErr } = await supabaseAdmin
      .from('meters')
      .select('id, building, room_label, label, device_uid, monthly_quota_kwh, phone_sms')
      .eq('id', meterId)
      .single();

    if (fetchErr || !current) {
      return NextResponse.json(
        { error: formatAdminErr('meters.fetch', fetchErr?.message || 'Chambre introuvable.', keyKind) },
        { status: 404 }
      );
    }

    const building = body.building !== undefined ? String(body.building).trim() : current.building;
    const roomLabel = body.room_label !== undefined ? String(body.room_label).trim() : current.room_label;
    const updates: Record<string, unknown> = {};

    if (body.building !== undefined) updates.building = building;
    if (body.room_label !== undefined) updates.room_label = roomLabel;
    if (body.device_uid !== undefined) {
      const nextUid = String(body.device_uid).trim();
      if (!nextUid) {
        return NextResponse.json(
          { error: 'L’ID ESP32 ne peut pas être vide.' },
          { status: 400 }
        );
      }
      updates.device_uid = nextUid;
    }
    if (body.label !== undefined) updates.label = String(body.label).trim();
    if (body.phone !== undefined) updates.phone_sms = String(body.phone).trim();

    if (body.monthly_quota_kwh !== undefined) {
      const q = Number(body.monthly_quota_kwh);
      if (!Number.isFinite(q) || q <= 0) {
        return NextResponse.json({ error: 'Quota mensuel invalide.' }, { status: 400 });
      }
      updates.monthly_quota_kwh = q;
    }

    let invited = false;
    if (body.email !== undefined && String(body.email).trim() !== '') {
      const account = await ensureStudentAccount(supabaseAdmin, keyKind, {
        email: String(body.email),
        password: body.password ? String(body.password) : undefined,
        fullName: body.full_name ? String(body.full_name) : undefined,
        building: building || '',
        roomLabel: roomLabel || '',
        phone: body.phone ? String(body.phone) : undefined,
      });
      updates.owner_id = account.userId;
      updates.assigned_email = account.email;
      invited = account.invited;
    }

    const { data, error } = await supabaseAdmin
      .from('meters')
      .update(updates)
      .eq('id', meterId)
      .select('id, owner_id, assigned_email, label, device_uid, building, room_label, monthly_quota_kwh, balance_kwh')
      .single();

    if (error) {
      if (error.code === '23505') {
        return NextResponse.json(
          { error: 'Cet ID ESP32 est déjà utilisé par une autre chambre ou salle.' },
          { status: 409 }
        );
      }
      return NextResponse.json(
        { error: formatAdminErr('meters.update', error.message, keyKind) },
        { status: 400 }
      );
    }

    return NextResponse.json({ room: data, invited });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erreur serveur.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const auth = await requireTechAdmin(req);
    if ('error' in auth) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const meterId = (
      req.nextUrl.searchParams.get('id') ??
      req.nextUrl.searchParams.get('meter_id') ??
      ''
    ).trim();

    if (!meterId) {
      return NextResponse.json({ error: 'Paramètre id manquant.' }, { status: 400 });
    }

    const { client: supabaseAdmin, keyKind } = createAdminClient();
    const { data, error } = await supabaseAdmin
      .from('meters')
      .delete()
      .eq('id', meterId)
      .select('id, building, room_label, device_uid')
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: formatAdminErr('meters.delete', error.message, keyKind) },
        { status: error.code === '23503' ? 409 : 400 }
      );
    }

    if (!data) {
      return NextResponse.json(
        { error: 'Chambre ou salle introuvable.' },
        { status: 404 }
      );
    }

    return NextResponse.json({ ok: true, deleted: data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erreur serveur.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}