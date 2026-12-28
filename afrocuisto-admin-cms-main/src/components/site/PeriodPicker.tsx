import { useEffect, useId, useRef, useState } from 'react';
import { CalendarDays } from '../SolarIcons';
import { isoDay, spanOf, type Period } from '../../lib/siteStats';

const PRESETS = [7, 30, 90];
/** Les mesures sont gardées 13 mois. */
const MAX_DAYS = 400;

const parse = (day: string) => new Date(`${day}T12:00:00`);
const shift = (day: string, by: number) => { const date = parse(day); date.setDate(date.getDate() + by); return isoDay(date); };

function rangeLabel(from: string, to: string) {
    const sameYear = from.slice(0, 4) === to.slice(0, 4) && to.slice(0, 4) === String(new Date().getFullYear());
    const format = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
    return from === to ? format.format(parse(from)) : format.formatRange(parse(from), parse(to));
}

interface Props {
    value: Period;
    onChange: (period: Period) => void;
    /** Premier jour mesuré, pour borner le calendrier. */
    since?: string | null;
}

export function PeriodPicker({ value, onChange, since }: Props) {
    const today = isoDay(new Date());
    const custom = typeof value === 'number' ? null : value;
    const [open, setOpen] = useState(false);
    const [single, setSingle] = useState(true);
    const [from, setFrom] = useState(today);
    const [to, setTo] = useState(today);
    const [error, setError] = useState<string | null>(null);
    const root = useRef<HTMLDivElement>(null);
    const first = useRef<HTMLInputElement>(null);
    const id = useId();
    const min = since && since < today ? since : undefined;

    const show = () => {
        const start = custom?.from ?? today;
        const end = custom?.to ?? today;
        setFrom(start);
        setTo(end);
        setSingle(start === end);
        setError(null);
        setOpen(true);
    };

    useEffect(() => {
        if (!open) return;
        first.current?.focus();
        const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('pointerdown', outside);
        document.addEventListener('keydown', escape);
        return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
    }, [open]);

    const apply = (start: string, end: string) => {
        if (!start || !end) return setError('Choisissez une date.');
        if (start > end) [start, end] = [end, start];
        if (end > today) return setError('Les jours à venir n’ont pas encore de mesure.');
        if (spanOf(start, end) > MAX_DAYS) return setError(`Choisissez au plus ${MAX_DAYS} jours : les mesures plus anciennes sont effacées.`);
        onChange({ from: start, to: end });
        setOpen(false);
    };

    const firstOfMonth = `${today.slice(0, 8)}01`;
    const lastMonthEnd = shift(firstOfMonth, -1);
    const shortcuts: Array<[string, string, string]> = [
        ['Aujourd’hui', today, today],
        ['Hier', shift(today, -1), shift(today, -1)],
        ['Ce mois-ci', firstOfMonth, today],
        ['Le mois dernier', `${lastMonthEnd.slice(0, 8)}01`, lastMonthEnd],
    ];

    return (
        <div className="st-period" ref={root}>
            <div className="segmented" role="group" aria-label="Période">
                {PRESETS.map(days => (
                    <button key={days} type="button" className={`segmented-item${days === value ? ' is-active' : ''}`} aria-pressed={days === value} onClick={() => { setOpen(false); onChange(days); }}>{days} jours</button>
                ))}
                <button
                    type="button"
                    className={`segmented-item st-period-toggle${custom ? ' is-active' : ''}`}
                    aria-pressed={!!custom}
                    aria-expanded={open}
                    aria-controls={id}
                    onClick={() => (open ? setOpen(false) : show())}
                >
                    <CalendarDays size={15} />
                    {custom ? rangeLabel(custom.from, custom.to) : 'Dates'}
                </button>
            </div>
            {open && (
                <form id={id} className="st-period-pop" role="dialog" aria-label="Choisir des dates" onSubmit={event => { event.preventDefault(); apply(from, single ? from : to); }}>
                    <div className="segmented st-period-mode" role="group" aria-label="Type de période">
                        <button type="button" className={`segmented-item${single ? ' is-active' : ''}`} aria-pressed={single} onClick={() => { setSingle(true); setError(null); }}>Un jour</button>
                        <button type="button" className={`segmented-item${!single ? ' is-active' : ''}`} aria-pressed={!single} onClick={() => { setSingle(false); setError(null); }}>Plusieurs jours</button>
                    </div>
                    <div className="st-period-fields">
                        <label className="form-label">
                            {single ? 'Jour' : 'Du'}
                            <input ref={first} type="date" className="form-control" value={from} min={min} max={today} required onChange={event => { setFrom(event.target.value); setError(null); }} />
                        </label>
                        {!single && (
                            <label className="form-label">
                                Au
                                <input type="date" className="form-control" value={to} min={from || min} max={today} required onChange={event => { setTo(event.target.value); setError(null); }} />
                            </label>
                        )}
                    </div>
                    <div className="st-period-shortcuts">
                        {shortcuts.map(([label, start, end]) => (
                            <button key={label} type="button" onClick={() => apply(start, end)}>{label}</button>
                        ))}
                    </div>
                    {error && <p className="st-period-error" role="alert">{error}</p>}
                    <div className="st-period-actions">
                        <button type="button" className="btn btn-secondary" onClick={() => setOpen(false)}>Annuler</button>
                        <button type="submit" className="btn btn-primary">Afficher</button>
                    </div>
                </form>
            )}
        </div>
    );
}
