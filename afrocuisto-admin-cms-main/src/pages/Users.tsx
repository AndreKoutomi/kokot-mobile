/**
 * Utilisateurs de l'app : qui est inscrit, qui revient, qui ne vient plus.
 *
 * Deux sources se complètent :
 * - les comptes (Supabase Auth et profils), pour les gérer : créer, renommer, désactiver, supprimer ;
 * - le suivi de l'activité (/api/app-users, migration 26) : connexions, utilisation de l'app,
 *   dernière action et historique. Sans lui, la page montre les comptes comme avant.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { confirmAction, notify } from '../lib/dialogs';
import { supabaseAdmin } from '../lib/supabase';
import { useMe } from '../lib/adminAccounts';
import { AdminSelect } from '../components/AdminSelect';
import { DeletedAccounts, type DeletedAccount } from '../components/DeletedAccounts';
import { UserDetail, type DetailUser } from '../components/users/UserDetail';
import {
    actionLabels, ago, deviceLine, fetchUsersActivity, lastSeen, MissingActivity, statusLabels, statusOf,
    type AppUserActivity, type Status,
} from '../lib/appUsers';
import { Activity, Info, MoreHorizontal, RefreshCw, Search, UserPlus, Users, X } from '../components/SolarIcons';
import './users.css';

interface Account {
    id: string;
    name: string;
    email?: string;
    avatar?: string;
    joined: string;
    banned: boolean;
    lastSignIn?: string | null;
}

type Row = DetailUser;
type SortKey = 'seen' | 'joined' | 'name' | 'engagement';
type Filter = 'all' | Status;

/** Le suivi se rafraîchit seul pour que « En ligne » reste juste. */
const REFRESH_MS = 60_000;

export function UsersPage() {
    const { me } = useMe();
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [activity, setActivity] = useState<Map<string, AppUserActivity> | null>(null);
    const [activityNote, setActivityNote] = useState<string | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const [deleted, setDeleted] = useState<DeletedAccount[]>([]);
    const [deletedError, setDeletedError] = useState<string | null>(null);
    const [view, setView] = useState<'active' | 'deleted'>('active');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [search, setSearch] = useState('');
    const [sortBy, setSortBy] = useState<SortKey>('seen');
    const [filter, setFilter] = useState<Filter>('all');
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [isCreateOpen, setIsCreateOpen] = useState(false);
    const [formData, setFormData] = useState({ name: '', email: '', password: '' });
    const [processing, setProcessing] = useState(false);

    const loadActivity = useCallback(async () => {
        try {
            const list = await fetchUsersActivity();
            setActivity(new Map(list.map(a => [a.id, a])));
            setActivityNote(null);
        } catch (err) {
            setActivityNote(err instanceof MissingActivity
                ? 'Le suivi de l’activité (statut, dernière action, historique) s’affichera une fois la migration 26 appliquée sur la base.'
                : `Le suivi de l’activité n’a pas pu être chargé : ${(err as Error).message}`);
        } finally {
            setNow(Date.now());
        }
    }, []);

    const fetchUsers = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            // Le suivi se charge à côté : il ne retarde pas la liste et son absence ne la casse pas.
            void loadActivity();
            const [{ data: traces, error: tracesError }, { data: profiles, error: profilesError }, { data: authData, error: authError }] = await Promise.all([
                supabaseAdmin.from('deleted_accounts').select('*').order('deleted_at', { ascending: false }),
                supabaseAdmin.from('profiles').select('id, display_name, avatar_url, created_at, is_banned'),
                supabaseAdmin.auth.admin.listUsers({ perPage: 1000 }),
            ]);
            setDeleted(traces || []);
            setDeletedError(tracesError ? 'Les comptes supprimés ne sont pas lisibles. Vérifiez que la migration 17 est appliquée.' : null);
            if (profilesError) console.warn('Erreur profiles:', profilesError.message);
            if (authError) throw authError;

            const profileOf = new Map<string, Record<string, unknown>>((profiles || []).map((p: Record<string, unknown>) => [p.id as string, p]));
            // Tous les comptes Auth, avec leur profil quand il existe. Ceux de l'admin se gèrent ailleurs.
            const list: Account[] = (authData?.users || [])
                .filter(au => !me.adminIds.includes(au.id))
                .map(au => {
                    const p = profileOf.get(au.id) || {};
                    const meta = au.user_metadata || {};
                    return {
                        id: au.id,
                        email: au.email,
                        name: (p.display_name as string) || meta.display_name || meta.full_name || 'Sans nom',
                        avatar: (p.avatar_url as string) || meta.avatar_url,
                        joined: (p.created_at as string) || au.created_at,
                        banned: Boolean(p.is_banned) || Boolean((au as { banned_until?: string }).banned_until) || meta.banned === true,
                        lastSignIn: au.last_sign_in_at,
                    };
                });
            setAccounts(list);
        } catch (err) {
            console.error('Erreur chargement utilisateurs:', err);
            setError((err as Error).message || 'Erreur lors du chargement des utilisateurs.');
        } finally {
            setLoading(false);
        }
    }, [me.adminIds, loadActivity]);

    useEffect(() => { fetchUsers(); }, [fetchUsers]);

    useEffect(() => {
        const tick = () => { if (document.visibilityState === 'visible') loadActivity(); };
        const id = window.setInterval(tick, REFRESH_MS);
        document.addEventListener('visibilitychange', tick);
        return () => { window.clearInterval(id); document.removeEventListener('visibilitychange', tick); };
    }, [loadActivity]);

    const rows: Row[] = useMemo(() => accounts.map(acc => {
        const a = activity?.get(acc.id) ?? null;
        return {
            ...acc,
            activity: a,
            status: statusOf(a, acc.banned, acc.lastSignIn, now),
            seen: lastSeen(a, acc.lastSignIn),
        };
    }), [accounts, activity, now]);

    const counts = useMemo(() => {
        const by = (s: Status) => rows.filter(r => r.status === s).length;
        return { online: by('online'), active: by('active'), idle: by('idle'), dormant: by('dormant'), never: by('never'), banned: by('banned') };
    }, [rows]);

    const engagement = (r: Row) => r.activity ? Object.values(r.activity.counts).reduce((s, n) => s + n, 0) : 0;

    const filtered = rows
        .filter(r => {
            const q = search.trim().toLowerCase();
            if (q && !r.name.toLowerCase().includes(q) && !r.email?.toLowerCase().includes(q)) return false;
            if (filter === 'active') return r.status === 'online' || r.status === 'active';
            if (filter === 'dormant') return r.status === 'dormant' || r.status === 'never';
            return filter === 'all' || r.status === filter;
        })
        .sort((a, b) => {
            if (sortBy === 'name') return a.name.localeCompare(b.name, 'fr');
            if (sortBy === 'joined') return Date.parse(b.joined) - Date.parse(a.joined);
            if (sortBy === 'engagement') return engagement(b) - engagement(a) || b.seen - a.seen;
            return b.seen - a.seen;
        });

    const selected = rows.find(r => r.id === selectedId) ?? null;
    const noAppData = activity && [...activity.values()].every(a => !a.app);

    // ── Actions ────────────────────────────────────────────────────────────────

    const createUser = async (e: React.FormEvent) => {
        e.preventDefault();
        setProcessing(true);
        try {
            const { data, error: authError } = await supabaseAdmin.auth.admin.createUser({
                email: formData.email,
                password: formData.password,
                email_confirm: true,
                user_metadata: { full_name: formData.name },
            });
            if (authError) throw authError;
            if (data?.user) {
                await supabaseAdmin.from('profiles').upsert([{ id: data.user.id, display_name: formData.name, email: formData.email }]);
            }
            setIsCreateOpen(false);
            setFormData({ name: '', email: '', password: '' });
            fetchUsers();
            notify('Utilisateur créé.');
        } catch (err) {
            notify('Création impossible : ' + (err as Error).message, 'error');
        } finally {
            setProcessing(false);
        }
    };

    const deleteUser = async (id: string) => {
        if (!await confirmAction({ title: 'Supprimer ce compte ?', message: 'Le compte et ses données sont effacés, c’est définitif. Une trace reste dans « Supprimés », et la personne pourra se réinscrire avec la même adresse.', confirmLabel: 'Supprimer', danger: true })) return;
        setProcessing(true);
        try {
            const { error: delError } = await supabaseAdmin.auth.admin.deleteUser(id);
            if (delError) throw delError;
            // Les photos de profil sont des fichiers publics : elles ne partent pas avec le compte.
            const avatars = supabaseAdmin.storage.from('profile-avatars');
            const { data: photos } = await avatars.list(id);
            if (photos?.length) await avatars.remove(photos.map(photo => `${id}/${photo.name}`));
            setSelectedId(null);
            fetchUsers();
            notify('Compte supprimé.');
        } catch (err) {
            notify('Suppression impossible : ' + (err as Error).message, 'error');
        } finally {
            setProcessing(false);
        }
    };

    const toggleBan = async (user: Row) => {
        const banned = !user.banned;
        setProcessing(true);
        try {
            const { error: banError } = await supabaseAdmin.auth.admin.updateUserById(user.id, { user_metadata: { banned } });
            if (banError) throw banError;
            await supabaseAdmin.from('profiles').update({ is_banned: banned }).eq('id', user.id);
            setAccounts(list => list.map(acc => acc.id === user.id ? { ...acc, banned } : acc));
            notify(banned ? 'Utilisateur désactivé.' : 'Utilisateur réactivé.');
        } catch (err) {
            notify('Changement impossible : ' + (err as Error).message, 'error');
        } finally {
            setProcessing(false);
        }
    };

    const rename = async (user: Row, name: string) => {
        if (!name) return false;
        setProcessing(true);
        try {
            const { error: upError } = await supabaseAdmin.from('profiles').upsert({ id: user.id, display_name: name, updated_at: new Date().toISOString() });
            if (upError) throw upError;
            setAccounts(list => list.map(acc => acc.id === user.id ? { ...acc, name } : acc));
            notify('Nom mis à jour.');
            return true;
        } catch (err) {
            notify('Mise à jour impossible : ' + (err as Error).message, 'error');
            return false;
        } finally {
            setProcessing(false);
        }
    };

    // ── Affichage ──────────────────────────────────────────────────────────────

    const avatarOf = (user: Row, large = false) => {
        const className = `us-avatar${large ? ' is-large' : ''}`;
        if (user.avatar) return <img className={className} src={user.avatar} alt="" referrerPolicy="no-referrer" />;
        const tones = ['#7a6f66', '#5f6b66', '#7c5f55', '#66615b', '#6b0103'];
        const tone = tones[(user.id.charCodeAt(user.id.length - 1) || 0) % tones.length];
        const initials = (user.name.trim() || user.email || '??').slice(0, 2).toUpperCase();
        return <span className={className} style={{ background: tone }} aria-hidden="true">{initials}</span>;
    };

    const tiles = [
        { label: 'Comptes', value: rows.length, suffix: 'inscrits', icon: <Users size={15} /> },
        { label: 'En ligne', value: activity ? counts.online : '—', suffix: 'en ce moment', icon: <Activity size={15} /> },
        { label: 'Actifs', value: activity ? counts.online + counts.active : '—', suffix: 'sur 7 jours', icon: <Activity size={15} /> },
        { label: 'Inactifs', value: activity ? counts.dormant + counts.never : '—', suffix: 'depuis 30 jours ou plus', icon: <Users size={15} /> },
    ];

    return (
        <div style={{ width: '100%', boxSizing: 'border-box' }}>
            <div className="page-head">
                <p className="page-lede">Les comptes de l’app : qui est en ligne, qui revient, et ce que chacun y fait.</p>
                <button className="btn btn-primary" onClick={() => { setFormData({ name: '', email: '', password: '' }); setIsCreateOpen(true); }}>
                    <UserPlus size={16} /> Nouvel utilisateur
                </button>
            </div>

            <div className="stat-row" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
                {tiles.map(s => (
                    <div key={s.label} className="stat-tile">
                        <span className="stat-tile-label">{s.icon}{s.label}</span>
                        <span style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' }}>
                            <span className="stat-tile-value">{s.value}</span>
                            <span style={{ fontSize: '13px', color: 'var(--text-muted)' }}>{s.suffix}</span>
                        </span>
                    </div>
                ))}
            </div>

            {activityNote && <p className="us-note" role="status"><Info size={16} />{activityNote}</p>}
            {!activityNote && noAppData && (
                <p className="us-note"><Info size={16} />
                    L’état « En ligne », les jours actifs et le temps passé arrivent avec la prochaine version de l’app. En attendant, l’activité vient des connexions, des sessions et des actions enregistrées.
                </p>
            )}

            <div className="segmented" role="group" aria-label="Comptes affichés" style={{ marginBottom: '14px' }}>
                {([['active', `Comptes (${rows.length})`], ['deleted', `Supprimés (${deleted.length})`]] as const).map(([id, label]) => (
                    <button key={id} type="button" aria-pressed={view === id} className={`segmented-item${view === id ? ' is-active' : ''}`} onClick={() => setView(id)}>
                        {label}
                    </button>
                ))}
            </div>

            <div className="toolbar">
                <label className="search-field" style={{ flex: 1 }}>
                    <Search size={15} />
                    <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Rechercher par nom ou e-mail" aria-label="Rechercher un utilisateur" />
                </label>
                <div className="toolbar-end">
                    {view === 'active' && activity && <AdminSelect
                        ariaLabel="Filtrer par activité"
                        value={filter}
                        onChange={value => setFilter(value as Filter)}
                        options={[
                            { value: 'all', label: 'Tous les comptes' },
                            { value: 'online', label: `En ligne (${counts.online})` },
                            { value: 'active', label: `Actifs (${counts.online + counts.active})` },
                            { value: 'idle', label: `Peu actifs (${counts.idle})` },
                            { value: 'dormant', label: `Inactifs (${counts.dormant + counts.never})` },
                            { value: 'banned', label: `Désactivés (${counts.banned})` },
                        ]}
                        style={{ flex: '0 0 auto' }}
                        triggerStyle={{ height: '36px', minWidth: '170px', borderRadius: '999px' }}
                    />}
                    {view === 'active' && <AdminSelect
                        ariaLabel="Trier les utilisateurs"
                        value={sortBy}
                        onChange={value => setSortBy(value as SortKey)}
                        options={[
                            { value: 'seen', label: 'Activité récente' },
                            { value: 'joined', label: 'Inscription récente' },
                            { value: 'engagement', label: 'Les plus engagés' },
                            { value: 'name', label: 'Par nom' },
                        ]}
                        style={{ flex: '0 0 auto' }}
                        triggerStyle={{ height: '36px', minWidth: '170px', borderRadius: '999px' }}
                    />}
                    <button onClick={fetchUsers} className="row-action" title="Actualiser" aria-label="Actualiser">
                        <RefreshCw size={16} className={loading ? 'spinning' : ''} />
                    </button>
                </div>
            </div>

            {loading && !accounts.length ? (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '80px', gap: '16px', color: 'var(--text-faint)' }}>
                    <div style={{ width: 40, height: 40, borderRadius: '50%', border: '3px solid var(--border)', borderTopColor: 'var(--primary)', animation: 'spin 0.8s linear infinite' }} />
                    <p style={{ fontWeight: 600, margin: 0 }}>Chargement des utilisateurs…</p>
                </div>
            ) : view === 'deleted' ? (
                <DeletedAccounts accounts={deleted} search={search} error={deletedError} activeEmails={new Set(accounts.map(user => user.email?.toLowerCase() || ''))} />
            ) : error ? (
                <p className="us-empty">{error}</p>
            ) : filtered.length === 0 ? (
                <p className="us-empty">{search ? `Aucun utilisateur ne correspond à « ${search} ».` : 'Aucun compte dans cette catégorie.'}</p>
            ) : (
                <div className="us-table">
                    <div className="us-row us-head" aria-hidden="true">
                        <span>Utilisateur</span><span>Statut</span><span>Dernière activité</span><span>Dernière connexion</span><span>Appareil</span><span>Inscription</span><span />
                    </div>
                    {filtered.map(user => {
                        const a = user.activity;
                        const device = a?.latest?.device || a?.session?.device;
                        const version = a?.latest?.version || a?.session?.version;
                        return (
                            <div
                                key={user.id}
                                className="us-row us-body-row"
                                role="button"
                                tabIndex={0}
                                aria-label={`Voir le compte de ${user.name}`}
                                onClick={() => setSelectedId(user.id)}
                                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedId(user.id); } }}
                            >
                                <div className="us-who">
                                    {avatarOf(user)}
                                    <div style={{ minWidth: 0 }}>
                                        <p className="us-name">{user.name}</p>
                                        <p className="us-sub">{user.email || '—'}</p>
                                    </div>
                                </div>
                                <div className="us-cell">
                                    <span className="us-status" data-status={user.status} title={statusLabels[user.status].hint}>{statusLabels[user.status].label}</span>
                                </div>
                                <div className="us-cell" data-label="Dernière activité">
                                    <strong>{user.seen ? ago(user.seen, now) : '—'}</strong>
                                    {a?.last_action && <small>{actionLabels[a.last_action.kind]} · {ago(a.last_action.at, now)}</small>}
                                </div>
                                <div className="us-cell" data-label="Dernière connexion">
                                    <strong>{user.lastSignIn ? ago(user.lastSignIn, now) : 'Jamais'}</strong>
                                    {a && a.sign_ins_30 > 0 && <small>{a.sign_ins_30} sur 30 jours</small>}
                                </div>
                                <div className="us-cell" data-label="Appareil">
                                    <strong>{device || (a?.session && !a.session.app ? 'Navigateur' : '—')}</strong>
                                    {(version || a?.latest?.os) && <small>{deviceLine(null, version, a?.latest?.os)}</small>}
                                </div>
                                <div className="us-cell" data-label="Inscription">
                                    <strong>{new Date(user.joined).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: '2-digit' })}</strong>
                                </div>
                                <div>
                                    <span className="us-more" aria-hidden="true"><MoreHorizontal size={18} /></span>
                                </div>
                            </div>
                        );
                    })}
                    <div className="us-foot">
                        {filtered.length} utilisateur{filtered.length !== 1 ? 's' : ''} affiché{filtered.length !== 1 ? 's' : ''}
                        {activity && ` · mis à jour ${ago(now, Date.now())}`}
                    </div>
                </div>
            )}

            {isCreateOpen && (
                <div className="us-modal-backdrop">
                    <div style={{ background: 'var(--surface)', borderRadius: 'var(--radius-lg)', width: '100%', maxWidth: '450px', padding: '36px', position: 'relative' }}>
                        <button onClick={() => setIsCreateOpen(false)} className="us-close" style={{ position: 'absolute', top: 20, right: 20 }} aria-label="Fermer"><X size={20} /></button>
                        <h3 style={{ fontSize: '22px', fontWeight: 600, margin: '0 0 22px' }}>Nouvel utilisateur</h3>
                        <form onSubmit={createUser} style={{ display: 'grid', gap: 18 }}>
                            <label className="form-label">Nom complet
                                <input className="form-control" required value={formData.name} onChange={e => setFormData({ ...formData, name: e.target.value })} placeholder="Ex : Jean Dupont" />
                            </label>
                            <label className="form-label">E-mail
                                <input className="form-control" type="email" required value={formData.email} onChange={e => setFormData({ ...formData, email: e.target.value })} placeholder="email@exemple.com" />
                            </label>
                            <label className="form-label">Mot de passe initial
                                <input className="form-control" type="password" required minLength={6} value={formData.password} onChange={e => setFormData({ ...formData, password: e.target.value })} placeholder="6 caractères au moins" />
                            </label>
                            <button type="submit" className="btn btn-primary" disabled={processing}>{processing ? 'Création…' : 'Créer le compte'}</button>
                        </form>
                    </div>
                </div>
            )}

            {selected && (
                <UserDetail
                    key={selected.id}
                    user={selected}
                    now={now}
                    activityReady={activity !== null}
                    processing={processing}
                    avatar={avatarOf(selected, true)}
                    onClose={() => setSelectedId(null)}
                    onRename={name => rename(selected, name)}
                    onToggleBan={() => toggleBan(selected)}
                    onDelete={() => deleteUser(selected.id)}
                />
            )}
        </div>
    );
}
