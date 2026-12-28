import { requireAdmin, serviceFetch } from './_auth.js';

/**
 * Suivi des comptes de l'app (administrateurs et propriétaires, migration 26).
 * GET : tous les comptes avec leur activité. GET ?user=<uuid> : l'historique d'un compte.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request): Promise<Response> {
  const auth = await requireAdmin(request);
  if (!auth.ok) return auth.response;

  const user = new URL(request.url).searchParams.get('user');
  if (user !== null && !UUID.test(user)) return Response.json({ error: 'Compte inconnu.' }, { status: 400 });

  const rpc = user ? 'admin_app_user_timeline' : 'admin_app_users';
  try {
    const res = await serviceFetch(auth, `rest/v1/rpc/${rpc}`, {
      method: 'POST',
      body: JSON.stringify(user ? { p_user: user } : {}),
    });
    if (!res.ok) {
      const reason = (await res.text()).slice(0, 300);
      console.error('[api/app-users]', res.status, reason);
      // La migration 26 n'est pas encore passée sur cette base.
      if (res.status === 404 || /PGRST202|does not exist/.test(reason)) {
        return Response.json({ error: 'missing_migration' }, { status: 501 });
      }
      return Response.json({ error: 'Le suivi des comptes n’est pas disponible pour le moment.' }, { status: 502 });
    }
    return Response.json(await res.json(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('[api/app-users]', err);
    return Response.json({ error: 'Erreur serveur.' }, { status: 500 });
  }
}
