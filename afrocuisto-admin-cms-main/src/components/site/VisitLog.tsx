import { useState } from 'react';
import { Empty } from './StatsParts';
import { DEVICES, cityLabel, fmt, labels, modelLabel, pageLabel, systemLabel, type Visit } from '../../lib/siteStats';

const STEP = 25;

const time = (value: string) => new Date(value).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const day = (value: string) => new Date(value).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });

/** Une ligne par personne et par jour : appareil, lieu, pages lues et téléchargement. */
export function VisitLog({ visits, empty, showDownload = true }: { visits?: Visit[]; empty: string; showDownload?: boolean }) {
    const [shown, setShown] = useState(STEP);
    if (!visits) return <Empty>Le détail des visites s’affichera quand la base de données sera mise à jour (migration 25).</Empty>;
    if (!visits.length) return <Empty>{empty}</Empty>;

    return (
        <>
            <div className="table-wrapper">
                <table className="table st-log">
                    <thead>
                        <tr><th>Quand</th><th>Lieu</th><th>Appareil</th><th>Visite</th>{showDownload && <th><span className="sr-only">Téléchargement</span></th>}</tr>
                    </thead>
                    <tbody>
                        {visits.slice(0, shown).map(visit => {
                            const device = DEVICES[visit.device ?? ''] ?? 'Appareil inconnu';
                            const model = modelLabel(visit.model);
                            const details = [model ? device : null, systemLabel(visit.os, visit.os_version), visit.browser, visit.screen?.replace('x', ' × '), visit.lang].filter(Boolean);
                            const pages = [...new Set(visit.paths)];
                            return (
                                <tr key={`${visit.id}-${visit.first_at}`}>
                                    <td className="st-log-when">
                                        <strong>{day(visit.last_at)}</strong>
                                        <small>{time(visit.first_at) === time(visit.last_at) ? time(visit.last_at) : `${time(visit.first_at)} – ${time(visit.last_at)}`}</small>
                                    </td>
                                    <td><strong>{cityLabel(visit.city, visit.country)}</strong></td>
                                    <td>
                                        <strong>{model ?? device}</strong>
                                        {details.length > 0 && <small>{details.join(' · ')}</small>}
                                    </td>
                                    <td>
                                        {pages.length ? (
                                            <details className="st-log-pages">
                                                <summary>{visit.views > 1 ? `${fmt(visit.views)} pages vues` : '1 page vue'}</summary>
                                                <ol>{pages.map(path => <li key={path}>{pageLabel(path)}</li>)}</ol>
                                            </details>
                                        ) : <strong>Aucune page vue</strong>}
                                        <small>{labels.sources(visit.source)}</small>
                                    </td>
                                    {showDownload && <td>{visit.downloaded && <span className="badge badge-success">A téléchargé</span>}</td>}
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            <div className="st-log-foot">
                <span>{visits.length > shown ? `${fmt(shown)} sur ${fmt(visits.length)}` : plural(visits.length)}{visits.length >= 300 && ', les plus récentes'}</span>
                {visits.length > shown && <button type="button" className="btn btn-secondary" onClick={() => setShown(count => count + STEP * 2)}>Afficher plus</button>}
            </div>
        </>
    );
}

const plural = (count: number) => (count > 1 ? `${fmt(count)} lignes` : '1 ligne');
