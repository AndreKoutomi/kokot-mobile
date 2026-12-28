import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useModalFocus } from '../useModalFocus';
import {
    Activity, Bug, ChefHat, Edit2, Heart, History, Info, LogIn, LogOut, MessageSquare,
    ShieldAlert, ShieldCheck, ShoppingBasket, Smartphone, Sparkles, Star, Trash2, UserPlus, Users, X,
} from '../SolarIcons';
import {
    actionLabels, ago, countLabels, deviceLine, duration, fetchUserTimeline, fullDate, MissingActivity,
    providerLabel, statusLabels, themeLabel,
    type AppUserActivity, type CountKey, type EventKind, type Status, type TimelineEvent,
} from '../../lib/appUsers';

export interface DetailUser {
    id: string;
    name: string;
    email?: string;
    avatar?: string;
    joined: string;
    banned: boolean;
    lastSignIn?: string | null;
    status: Status;
    seen: number;
    activity: AppUserActivity | null;
}

interface Props {
    user: DetailUser;
    now: number;
    /** Le suivi a répondu : un compte absent n'a simplement rien d'enregistré. */
    activityReady: boolean;
    processing: boolean;
    avatar: ReactNode;
    onClose: () => void;
    onRename: (name: string) => Promise<boolean>;
    onToggleBan: () => void;
    onDelete: () => void;
}

type Tab = 'info' | 'usage' | 'history';

export function UserDetail({ user, now, activityReady, processing, avatar, onClose, onRename, onToggleBan, onDelete }: Props) {
    const dialogRef = useModalFocus(onClose);
    const [tab, setTab] = useState<Tab>('info');
    const [renaming, setRenaming] = useState(false);
    const [name, setName] = useState(user.name);
    const [events, setEvents] = useState<TimelineEvent[] | null>(null);
    const [eventsError, setEventsError] = useState<string | null>(null);
    const a = user.activity;

    useEffect(() => {
        let live = true;
        fetchUserTimeline(user.id)
            .then(list => { if (live) setEvents(list); })
            .catch(err => {
                if (!live) return;
                setEventsError(err instanceof MissingActivity
                    ? 'L’historique sera disponible une fois la migration 26 appliquée.'
                    : err.message || 'Historique indisponible.');
            });
        return () => { live = false; };
    }, [user.id]);

    const rename = async (e: FormEvent) => {
        e.preventDefault();
        if (await onRename(name.trim())) setRenaming(false);
    };

    const tabs: { id: Tab; label: string; icon: ReactNode }[] = [
        { id: 'info', label: 'Profil et accès', icon: <Users size={16} /> },
        { id: 'usage', label: 'Utilisation', icon: <Activity size={16} /> },
        { id: 'history', label: 'Historique', icon: <History size={16} /> },
    ];

    return (
        <div className="us-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
            <div className="us-modal" role="dialog" aria-modal="true" aria-labelledby="us-detail-title" ref={dialogRef} tabIndex={-1}>
                <div className="us-modal-head">
                    <div className="us-who">
                        {avatar}
                        <div style={{ minWidth: 0 }}>
                            <h3 id="us-detail-title">{user.name}</h3>
                            <p>{user.email || 'Sans adresse e-mail'}</p>
                            <p style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 }}>
                                <span className="us-status" data-status={user.status} title={statusLabels[user.status].hint}>{statusLabels[user.status].label}</span>
                                {user.seen > 0 && user.status !== 'online' && <span style={{ fontSize: 12 }}>Vu {ago(user.seen, now)}</span>}
                            </p>
                        </div>
                    </div>
                    <button type="button" className="us-close" onClick={onClose} aria-label="Fermer"><X size={20} /></button>
                </div>

                <div className="us-tabs" role="tablist">
                    {tabs.map(t => (
                        <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className="us-tab" onClick={() => setTab(t.id)}>
                            {t.icon} {t.label}
                        </button>
                    ))}
                </div>

                <div className="us-modal-body">
                    {tab === 'info' && (
                        <>
                            <section className="us-section">
                                <h4>Compte</h4>
                                <dl className="us-facts">
                                    <Fact label="Inscrit le">{fullDate(user.joined)}</Fact>
                                    <Fact label="Connexion par">{providerLabel(a?.provider)}</Fact>
                                    <Fact label="Dernière connexion">{user.lastSignIn ? fullDate(user.lastSignIn) : 'Jamais'}</Fact>
                                    <Fact label="Connexions (30 j)">{a ? a.sign_ins_30 : '—'}</Fact>
                                    <Fact label="Adresse confirmée">{a ? (a.confirmed ? 'Oui' : 'Non') : '—'}</Fact>
                                    <Fact label="Accès">{user.banned ? 'Désactivé' : 'Autorisé'}</Fact>
                                    <Fact label="Identifiant"><code>{user.id.slice(0, 8)}</code></Fact>
                                </dl>
                            </section>

                            <section className="us-section">
                                <h4>Session en cours</h4>
                                {a?.session ? (
                                    <dl className="us-facts">
                                        <Fact label="Ouverte sur">{a.session.app ? (a.session.device || 'L’app') : 'Un navigateur'}</Fact>
                                        <Fact label="Version de l’app">{a.session.version ? `v${a.session.version}` : '—'}</Fact>
                                        <Fact label="Depuis le">{fullDate(a.session.since)}</Fact>
                                        <Fact label="Dernier échange">{ago(a.session.seen_at, now)}</Fact>
                                    </dl>
                                ) : <p className="us-sub">{a ? 'Aucune session ouverte : la personne est déconnectée.' : '—'}</p>}
                            </section>

                            <section className="us-section">
                                <h4>Profil</h4>
                                <dl className="us-facts">
                                    <Fact label="Terroir préféré">{a?.terroir || '—'}</Fact>
                                    <Fact label="Thème">{themeLabel(a?.theme)}</Fact>
                                    <Fact label="Titre">{a?.role_title || '—'}</Fact>
                                    <Fact label="Réglages synchronisés">{ago(a?.synced_at, now)}</Fact>
                                </dl>
                            </section>

                            <section className="us-section">
                                <h4>Actions</h4>
                                {renaming ? (
                                    <form onSubmit={rename} style={{ display: 'flex', gap: 10 }}>
                                        <input className="form-control" autoFocus required maxLength={60} value={name} onChange={e => setName(e.target.value)} aria-label="Nom affiché" style={{ flex: 1 }} />
                                        <button type="button" className="btn btn-secondary" onClick={() => { setRenaming(false); setName(user.name); }}>Annuler</button>
                                        <button type="submit" className="btn btn-primary" disabled={processing || !name.trim()}>Enregistrer</button>
                                    </form>
                                ) : (
                                    <div className="us-actions">
                                        <button type="button" className="us-action" onClick={() => setRenaming(true)}><Edit2 size={16} /> Modifier le nom</button>
                                        <button type="button" className={`us-action ${user.banned ? 'is-success' : 'is-danger'}`} disabled={processing} onClick={onToggleBan}>
                                            {user.banned ? <ShieldCheck size={16} /> : <ShieldAlert size={16} />}
                                            {user.banned ? 'Réactiver' : 'Désactiver'}
                                        </button>
                                        <button type="button" className="us-action is-wide" disabled={processing} onClick={onDelete}>
                                            <Trash2 size={16} /> Supprimer définitivement
                                        </button>
                                    </div>
                                )}
                            </section>
                        </>
                    )}

                    {tab === 'usage' && (
                        a ? <Usage a={a} now={now} /> : <p className="us-empty">{activityReady ? 'Aucune utilisation enregistrée pour ce compte.' : 'Le détail de l’utilisation n’est pas disponible pour le moment.'}</p>
                    )}

                    {tab === 'history' && (
                        eventsError ? <p className="us-empty">{eventsError}</p>
                            : !events ? <p className="us-empty">Chargement de l’historique…</p>
                                : events.length === 0 ? <p className="us-empty">Rien à montrer pour l’instant.</p>
                                    : <Timeline events={events} />
                    )}
                </div>
            </div>
        </div>
    );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
    return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function Metric({ label, value }: { label: string; value: ReactNode }) {
    const empty = value === 0 || value === '—';
    return <div className={`us-metric${empty ? ' is-empty' : ''}`}><span>{label}</span><strong>{value}</strong></div>;
}

function Usage({ a, now }: { a: AppUserActivity; now: number }) {
    const app = a.app;
    const device = a.latest?.device || a.session?.device;
    const version = a.latest?.version || a.session?.version;
    return (
        <>
            <section className="us-section">
                <h4>Dans l’app, sur 30 jours</h4>
                {app ? (
                    <div className="us-metrics">
                        <Metric label="Jours actifs (7 j)" value={app.days_7} />
                        <Metric label="Jours actifs (30 j)" value={app.days_30} />
                        <Metric label="Ouvertures" value={app.opens_30} />
                        <Metric label="Temps passé" value={duration(app.seconds_30)} />
                    </div>
                ) : (
                    <p className="us-note"><Info size={16} />Les jours actifs, ouvertures et temps passé arrivent avec la version de l’app qui les envoie. Cette personne ne l’a pas encore ouverte.</p>
                )}
            </section>

            <section className="us-section">
                <h4>Appareil</h4>
                <dl className="us-facts">
                    <div><dt>Téléphone</dt><dd>{device || '—'}</dd></div>
                    <div><dt>Version de l’app</dt><dd>{version ? `v${version}` : '—'}</dd></div>
                    <div><dt>Android</dt><dd>{a.latest?.os || '—'}</dd></div>
                    <div><dt>Dernier écran</dt><dd>{a.latest?.screen || '—'}</dd></div>
                    <div><dt>Première venue suivie</dt><dd>{app ? fullDate(app.first_seen_at) : '—'}</dd></div>
                    <div><dt>Dernière venue</dt><dd>{app ? ago(app.last_seen_at, now) : '—'}</dd></div>
                </dl>
            </section>

            <section className="us-section">
                <h4>Ce que la personne a fait</h4>
                <div className="us-metrics">
                    {(Object.keys(countLabels) as CountKey[]).map(key => (
                        <Metric key={key} label={countLabels[key]} value={a.counts[key] ?? 0} />
                    ))}
                </div>
                <p className="us-sub" style={{ marginTop: 10, whiteSpace: 'normal' }}>
                    Dernière action : {a.last_action ? `${actionLabels[a.last_action.kind]}, ${ago(a.last_action.at, now)}` : 'aucune pour l’instant'}.
                </p>
            </section>
        </>
    );
}

const eventIcons: Record<EventKind, ReactNode> = {
    signup: <UserPlus size={15} />,
    sign_in: <LogIn size={15} />,
    replaced: <LogOut size={15} />,
    app_day: <Smartphone size={15} />,
    favorite: <Heart size={15} />,
    shopping: <ShoppingBasket size={15} />,
    review: <Star size={15} />,
    post: <MessageSquare size={15} />,
    comment: <MessageSquare size={15} />,
    reaction: <Sparkles size={15} />,
    ai: <Sparkles size={15} />,
    bug: <Bug size={15} />,
    suggestion: <ChefHat size={15} />,
};

const clock = (value?: string | number | null) =>
    value ? new Date(value).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '';

const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? 's' : ''}`;

function describe(e: TimelineEvent): { title: string; detail?: string; when: string } {
    const d = e.data ?? {};
    const num = (key: string) => Number(d[key] ?? 0);
    switch (e.kind) {
        case 'signup':
            return { title: 'Création du compte', detail: e.title === 'google' ? 'Avec Google' : 'Par e-mail', when: clock(e.at) };
        case 'sign_in':
            return {
                title: 'Connexion',
                detail: d.client === 'app' ? `Sur l’app${e.title || d.version ? ` · ${deviceLine(e.title, d.version as string | null)}` : ''}` : 'Sur un navigateur',
                when: clock(e.at),
            };
        case 'replaced':
            return { title: 'Session fermée par une connexion sur un autre appareil', detail: e.title || undefined, when: clock(e.at) };
        case 'app_day': {
            const parts = [plural(num('opens'), 'ouverture'), duration(num('seconds')) !== '—' && duration(num('seconds')), d.screen && `dernier écran : ${d.screen}`];
            return {
                title: 'Utilisation de l’app',
                detail: [parts.filter(Boolean).join(' · '), deviceLine(e.title, d.version as string | null, d.os as string | null)].filter(Boolean).join('\n'),
                when: d.first_at ? `${clock(d.first_at as string)} – ${clock(e.at)}` : clock(e.at),
            };
        }
        case 'shopping':
            return { title: 'Liste de courses', detail: `${plural(num('count'), 'article')} ajouté${num('count') > 1 ? 's' : ''}`, when: clock(e.at) };
        case 'review':
            return { title: 'Note d’une recette', detail: `${e.title ?? ''} · ${'★'.repeat(num('rating'))}${'☆'.repeat(Math.max(0, 5 - num('rating')))}`, when: clock(e.at) };
        case 'ai':
            return { title: 'Chef IA', detail: [e.title, d.messages ? plural(num('messages'), 'message') : null].filter(Boolean).join(' · '), when: clock(e.at) };
        case 'bug':
        case 'suggestion':
            return { title: actionLabels[e.kind], detail: [e.title, d.status].filter(Boolean).join(' · '), when: clock(e.at) };
        default:
            return { title: actionLabels[e.kind] ?? e.kind, detail: e.title || undefined, when: clock(e.at) };
    }
}

function Timeline({ events }: { events: TimelineEvent[] }) {
    const dayOf = (value: string) => new Date(value).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const days = events.map(e => dayOf(e.at));
    return (
        <ol className="us-timeline">
            {events.map((e, i) => {
                // Le jour s'écrit une fois, au-dessus de son premier événement.
                const header = i === 0 || days[i] !== days[i - 1] ? days[i] : null;
                const { title, detail, when } = describe(e);
                return (
                    <li key={`${e.kind}-${e.at}-${i}`}>
                        {header && <p className="us-day">{header.charAt(0).toUpperCase() + header.slice(1)}</p>}
                        <div className="us-event" data-kind={e.kind}>
                            <span className="us-event-icon" aria-hidden="true">{eventIcons[e.kind] ?? <Activity size={15} />}</span>
                            <div>
                                <p>{title}</p>
                                {detail && <small style={{ whiteSpace: 'pre-line' }}>{detail}</small>}
                            </div>
                            <time dateTime={e.at}>{when}</time>
                        </div>
                    </li>
                );
            })}
        </ol>
    );
}
