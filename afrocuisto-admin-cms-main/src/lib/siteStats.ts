import { AdminApiError } from './adminAccounts';
import { supabase } from './supabase';

export interface Totals { views: number; visitors: number; downloads: number; accounts: number }
export interface Day { day: string; views: number; visitors: number; downloads: number; lcp: number | null }
export interface DimRow { key: string | null; visitors: number; downloads: number }
export interface PageRow { key: string; views: number; visitors: number }
export type Metric = 'lcp' | 'inp' | 'cls' | 'fcp' | 'ttfb';
export interface SpeedRow { metric: Metric; device: string | null; p75: number; n: number; good: number; mid: number; bad: number }
export interface SlowPage { key: string; n: number; lcp: number | null; inp: number | null; cls: number | null }
export type Dim = 'sources' | 'countries' | 'devices' | 'browsers' | 'systems' | 'models' | 'cities';
/** Une personne sur une journée : son empreinte change chaque jour. */
export interface Visit {
    id: string;
    first_at: string;
    last_at: string;
    views: number;
    paths: string[];
    downloaded: boolean;
    source: string | null;
    country: string | null;
    region: string | null;
    city: string | null;
    device: string | null;
    os: string | null;
    os_version: string | null;
    model: string | null;
    browser: string | null;
    screen: string | null;
    lang: string | null;
}

export interface SiteStats {
    /** Première mesure reçue. */
    since: string | null;
    totals: { current: Totals; previous: Totals };
    daily: Day[];
    pages: PageRow[];
    dims: Partial<Record<Dim, DimRow[]>>;
    speed: SpeedRow[];
    slow_pages: SlowPage[];
    /** Absent tant que la migration 25 n’est pas appliquée. */
    visits?: Visit[];
}

/** Les N derniers jours, ou des dates choisies (AAAA-MM-JJ, bornes comprises). */
export type Period = number | { from: string; to: string };

const pad = (n: number) => String(n).padStart(2, '0');
/** Date dans le fuseau de l’appareil, au format AAAA-MM-JJ. */
export const isoDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
/** Nombre de jours de from à to, bornes comprises. */
export const spanOf = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

export async function fetchSiteStats(period: Period): Promise<SiteStats> {
    const { data: { session } } = await supabase.auth.getSession();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const range = typeof period === 'number' ? `days=${period}` : `from=${period.from}&to=${period.to}`;
    const res = await fetch(`/api/site-stats?${range}&tz=${encodeURIComponent(tz)}`, {
        headers: { 'x-admin-auth': `Bearer ${session?.access_token ?? ''}` },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new AdminApiError(res.status, data?.error || `Erreur du serveur (${res.status}).`);
    return data as SiteStats;
}

export interface AppVersion { build: number; publishedAt: string; downloads: number }

/** Fichiers récupérés sur GitHub : c’est de là que l’app se met à jour. Le total ne dépend pas de la période. */
export async function fetchAppVersions(): Promise<AppVersion[]> {
    const res = await fetch('https://api.github.com/repos/AndreKoutomi/kokot-mobile/releases?per_page=100');
    if (!res.ok) throw new Error('GitHub ne répond pas pour le moment. Réessayez dans une heure.');
    const releases = await res.json() as Array<{ tag_name: string; published_at: string; assets: Array<{ name: string; download_count: number }> }>;
    return releases
        .map(release => ({
            build: Number(release.tag_name.match(/^ota-production-.*-b(\d+)$/)?.[1]),
            publishedAt: release.published_at,
            downloads: release.assets.filter(asset => asset.name.endsWith('.apk')).reduce((sum, asset) => sum + asset.download_count, 0),
        }))
        .filter(version => version.build)
        .sort((a, b) => b.build - a.build);
}

export const METRICS: Record<Metric, { name: string; help: string; good: number; poor: number }> = {
    lcp: { name: 'Affichage du contenu', help: 'Temps avant de voir l’élément principal de la page (LCP).', good: 2500, poor: 4000 },
    inp: { name: 'Réaction au toucher', help: 'Temps de réponse le plus long après un appui (INP).', good: 200, poor: 500 },
    cls: { name: 'Stabilité', help: 'Ce qui bouge à l’écran pendant le chargement (CLS). Plus c’est bas, mieux c’est.', good: 0.1, poor: 0.25 },
    fcp: { name: 'Premier affichage', help: 'Temps avant de voir quelque chose à l’écran (FCP).', good: 1800, poor: 3000 },
    ttfb: { name: 'Réponse du serveur', help: 'Temps avant de recevoir le début de la page (TTFB).', good: 800, poor: 1800 },
};

export type Mark = 'good' | 'mid' | 'bad';
export const MARKS: Record<Mark, string> = { good: 'Bon', mid: 'À améliorer', bad: 'Mauvais' };
export const markOf = (metric: Metric, value: number): Mark =>
    value <= METRICS[metric].good ? 'good' : value <= METRICS[metric].poor ? 'mid' : 'bad';

export const fmt = (value: number) => value.toLocaleString('fr-FR');
export function formatMetric(metric: Metric, value: number) {
    if (metric === 'cls') return value.toLocaleString('fr-FR', { maximumFractionDigits: 3 });
    return value >= 1000 ? `${(value / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} s` : `${Math.round(value)} ms`;
}

const SOURCES: Record<string, string> = { google: 'Google', facebook: 'Facebook', instagram: 'Instagram', whatsapp: 'WhatsApp' };
export const DEVICES: Record<string, string> = { phone: 'Téléphone', tablet: 'Tablette', computer: 'Ordinateur' };
const countries = new Intl.DisplayNames(['fr'], { type: 'region' });

const countryLabel = (key: string | null) => (key && /^[A-Z]{2}$/.test(key) ? countries.of(key) ?? key : 'Pays inconnu');

/** Les codes des fabricants les plus courants, pour un nom plus parlant. */
const BRANDS: Array<[RegExp, string]> = [[/^SM-/, 'Samsung'], [/^CPH\d/, 'Oppo'], [/^RMX\d/, 'Realme'], [/^(M\d{4}|2\d{5})[A-Z0-9]*$/, 'Xiaomi'], [/^V2\d{3}/, 'vivo']];
export function modelLabel(model: string | null) {
    if (!model) return null;
    const brand = BRANDS.find(([pattern]) => pattern.test(model))?.[1];
    return brand ? `${brand} ${model}` : model;
}

export const systemLabel = (os: string | null, version?: string | null) => (os ? [os, version].filter(Boolean).join(' ') : null);

export const cityLabel = (city: string | null, country: string | null) =>
    [city, country ? countryLabel(country) : null].filter(Boolean).join(', ') || 'Lieu inconnu';

export const labels: Record<Dim, (key: string | null) => string> = {
    sources: key => (key ? SOURCES[key] ?? key : 'Accès direct ou inconnu'),
    countries: countryLabel,
    devices: key => DEVICES[key ?? ''] ?? 'Inconnu',
    browsers: key => key ?? 'Inconnu',
    systems: key => key ?? 'Inconnu',
    models: key => modelLabel(key) ?? 'Modèle inconnu',
    cities: key => {
        if (!key) return 'Ville inconnue';
        const [country, city] = key.split('|');
        return cityLabel(city, country || null);
    },
};

export function pageLabel(path: string) {
    if (path === '/') return 'Accueil';
    if (path === '/recettes/') return 'Toutes les recettes';
    if (path.startsWith('/legal')) return 'Mentions légales';
    const slug = path.match(/^\/recettes\/([a-z0-9-]+)\/$/)?.[1]?.replace(/-/g, ' ');
    return slug ? slug[0].toUpperCase() + slug.slice(1) : path;
}
