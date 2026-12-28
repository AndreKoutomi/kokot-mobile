import { requireAdmin, serviceFetch } from './_auth.js';

/**
 * Statistiques du site (administrateurs et propriétaires).
 * GET ?days=7|30|90&tz=Africa/Porto-Novo, ou ?from=2026-12-01&to=2026-12-15&tz=… pour des dates choisies (bornes comprises).
 */
const PERIODS = [7, 30, 90];
/** Les mesures sont gardées 13 mois. */
const MAX_DAYS = 400;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const dayNumber = (value: string) => {
  if (!DATE.test(value)) return NaN;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value ? NaN : time / 86_400_000;
};

export async function GET(request: Request): Promise<Response> {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  const params = new URL(request.url).searchParams;
  let tz = params.get('tz') || 'UTC';
  try { new Intl.DateTimeFormat('fr', { timeZone: tz }); } catch { tz = 'UTC'; }

  let rpc: string;
  let body: Record<string, unknown>;
  if (params.has('from') || params.has('to')) {
    const from = params.get('from') ?? '';
    const to = params.get('to') ?? '';
    const start = dayNumber(from);
    const end = dayNumber(to);
    if (Number.isNaN(start) || Number.isNaN(end)) return Response.json({ error: 'Date invalide.' }, { status: 400 });
    if (start > end) return Response.json({ error: 'La date de début doit précéder la date de fin.' }, { status: 400 });
    if (end - start + 1 > MAX_DAYS) return Response.json({ error: `Choisissez au plus ${MAX_DAYS} jours.` }, { status: 400 });
    rpc = 'site_stats_range';
    body = { p_from: from, p_to: to, p_tz: tz };
  } else {
    const days = Number(params.get('days'));
    if (!PERIODS.includes(days)) return Response.json({ error: 'Période inconnue.' }, { status: 400 });
    rpc = 'site_stats';
    body = { p_days: days, p_tz: tz };
  }

  try {
    const res = await serviceFetch(auth, `rest/v1/rpc/${rpc}`, { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok) {
      console.error('[api/site-stats]', res.status, (await res.text()).slice(0, 300));
      return Response.json({ error: 'Les statistiques ne sont pas disponibles pour le moment.' }, { status: 502 });
    }
    return Response.json(await res.json(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[api/site-stats]', err);
    return Response.json({ error: 'Erreur serveur.' }, { status: 500 });
  }
}
