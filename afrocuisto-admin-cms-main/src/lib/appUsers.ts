import { supabase } from './supabase';
import { AdminApiError } from './adminAccounts';

/** Ce que la base sait de l'usage d'un compte (migration 26, fonction admin_app_users). */
export interface AppUserActivity {
    id: string;
    email: string | null;
    name: string | null;
    avatar: string | null;
    created_at: string;
    provider: string;
    confirmed: boolean;
    banned: boolean;
    last_sign_in_at: string | null;
    terroir: string | null;
    role_title: string | null;
    theme: string | null;
    synced_at: string | null;
    /** Relevé de l'app, à partir de la version qui l'envoie. */
    app: {
        first_seen_at: string;
        last_seen_at: string;
        days_7: number;
        days_30: number;
        opens_30: number;
        seconds_30: number;
    } | null;
    latest: { version: string | null; device: string | null; os: string | null; screen: string | null } | null;
    /** Session ouverte : celle de l'app d'abord. seen_at bouge quand l'app renouvelle sa connexion (environ chaque heure). */
    session: { since: string; seen_at: string | null; app: boolean; version: string | null; device: string | null } | null;
    sign_ins_30: number;
    counts: Record<CountKey, number>;
    last_action: { at: string; kind: ActionKind } | null;
}

export type CountKey = 'favorites' | 'cooked' | 'shopping' | 'reviews' | 'posts' | 'comments' | 'reactions' | 'ai' | 'bugs' | 'suggestions';
export type ActionKind = 'favorite' | 'shopping' | 'review' | 'post' | 'comment' | 'reaction' | 'ai' | 'bug' | 'suggestion';
export type EventKind = ActionKind | 'signup' | 'sign_in' | 'replaced' | 'app_day';

export interface TimelineEvent {
    at: string;
    kind: EventKind;
    title: string | null;
    data: Record<string, string | number | null> | null;
}

/** Rien à lire tant que la migration 26 n'est pas appliquée : la page garde ce qu'elle sait déjà. */
export class MissingActivity extends Error {}

async function adminGet<T>(query: string): Promise<T> {
    const { data: { session } } = await supabase.auth.getSession();
    const res = await fetch(`/api/app-users${query}`, {
        headers: { 'x-admin-auth': `Bearer ${session?.access_token ?? ''}` },
    });
    const data = await res.json().catch(() => null);
    if (res.status === 501) throw new MissingActivity('Migration 26 absente.');
    if (!res.ok || !data) throw new AdminApiError(res.status, data?.error || `Erreur du serveur (${res.status}).`);
    return data as T;
}

export const fetchUsersActivity = () => adminGet<AppUserActivity[]>('');
export const fetchUserTimeline = (id: string) => adminGet<TimelineEvent[]>(`?user=${encodeURIComponent(id)}`);

// ── Statut ─────────────────────────────────────────────────────────────────────

export type Status = 'online' | 'active' | 'idle' | 'dormant' | 'never' | 'banned';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** L'app se signale toutes les 5 minutes tant qu'elle est à l'écran. */
const ONLINE = 10 * MINUTE;

const time = (value?: string | null) => (value ? Date.parse(value) || 0 : 0);

/** Le dernier signe de vie du compte, d'où qu'il vienne. */
export function lastSeen(a?: AppUserActivity | null, lastSignIn?: string | null): number {
    if (!a) return time(lastSignIn);
    return Math.max(
        time(a.app?.last_seen_at), time(a.session?.seen_at), time(a.last_action?.at),
        time(a.last_sign_in_at), time(lastSignIn),
    );
}

export function statusOf(a: AppUserActivity | null | undefined, banned: boolean, lastSignIn?: string | null, now = Date.now()): Status {
    if (banned) return 'banned';
    if (a?.app && now - time(a.app.last_seen_at) < ONLINE) return 'online';
    const seen = lastSeen(a, lastSignIn);
    if (!seen) return 'never';
    if (now - seen <= 7 * DAY) return 'active';
    if (now - seen <= 30 * DAY) return 'idle';
    return 'dormant';
}

export const statusLabels: Record<Status, { label: string; hint: string }> = {
    online: { label: 'En ligne', hint: 'L’app est ouverte en ce moment.' },
    active: { label: 'Actif', hint: 'Venu dans les 7 derniers jours.' },
    idle: { label: 'Peu actif', hint: 'Dernière venue il y a 7 à 30 jours.' },
    dormant: { label: 'Inactif', hint: 'Pas venu depuis plus de 30 jours.' },
    never: { label: 'Jamais connecté', hint: 'Compte créé, jamais utilisé.' },
    banned: { label: 'Désactivé', hint: 'Le compte ne peut plus se connecter.' },
};

// ── Libellés ───────────────────────────────────────────────────────────────────

export const actionLabels: Record<ActionKind, string> = {
    favorite: 'Ajout aux favoris',
    shopping: 'Liste de courses',
    review: 'Note d’une recette',
    post: 'Publication',
    comment: 'Commentaire',
    reaction: 'Réaction',
    ai: 'Chef IA',
    bug: 'Signalement de bug',
    suggestion: 'Suggestion de plat',
};

export const countLabels: Record<CountKey, string> = {
    favorites: 'Favoris',
    cooked: 'Plats cuisinés',
    shopping: 'Articles de courses',
    reviews: 'Notes',
    posts: 'Publications',
    comments: 'Commentaires',
    reactions: 'Réactions',
    ai: 'Échanges avec le Chef IA',
    bugs: 'Bugs signalés',
    suggestions: 'Plats suggérés',
};

export const providerLabel = (provider?: string | null) =>
    provider === 'google' ? 'Google' : provider === 'email' ? 'E-mail et mot de passe' : provider || '—';

export const themeLabel = (theme?: string | null) =>
    theme === 'dark' ? 'Sombre' : theme === 'light' ? 'Clair' : theme === 'system' ? 'Comme le téléphone' : '—';

/** « Samsung SM-A546B · v1.2.0 · Android 14 » */
export function deviceLine(device?: string | null, version?: string | null, os?: string | null): string {
    return [device, version && `v${version}`, os && `Android ${os}`].filter(Boolean).join(' · ');
}

const relative = new Intl.RelativeTimeFormat('fr', { numeric: 'auto' });

/** « à l’instant », « il y a 3 h », « hier », « il y a 12 jours », puis la date. */
export function ago(value?: string | number | null, now = Date.now()): string {
    const at = typeof value === 'number' ? value : time(value);
    if (!at) return '—';
    const diff = now - at;
    if (diff < MINUTE) return 'à l’instant';
    if (diff < 60 * MINUTE) return relative.format(-Math.round(diff / MINUTE), 'minute');
    if (diff < DAY) return relative.format(-Math.round(diff / (60 * MINUTE)), 'hour');
    if (diff < 30 * DAY) return relative.format(-Math.round(diff / DAY), 'day');
    return new Date(at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const fullDate = (value?: string | number | null) =>
    value ? new Date(value).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }) : '—';

/** « 1 h 20 », « 12 min », « moins d’une minute » */
export function duration(seconds: number): string {
    if (seconds < 60) return seconds > 0 ? 'moins d’une minute' : '—';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours} h ${String(rest).padStart(2, '0')}` : `${hours} h`;
}
