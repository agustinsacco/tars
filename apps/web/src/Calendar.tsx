import { useState } from 'react';
import { useConnection, useSnapshot, useWrite, type CalendarSnapshot, type Task } from './api';
import { dayAt, daysFor, eventTimes, instantFor, wallTime } from './dates';
import { Icon, IconButton, Loading, Problem, Row, Select, Sheet } from './ui';

const dateLabel = (day: string, options: Intl.DateTimeFormatOptions) =>
    new Date(day).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' });
const repeats = ['Once', 'Daily', 'Weekdays', 'Weekly', 'Custom cron'];
const modes = ['notify', 'on-failure', 'on-change', 'action-required', 'digest', 'silent'];
function taskTime(task: Task, zone: string) {
    const next = Date.parse(task.nextRun) || Date.parse(task.schedule);
    return Number.isFinite(next) ? wallTime(new Date(next), zone) : '';
}
function Editor({
    task,
    zone,
    day,
    close,
    select
}: {
    task?: Task;
    zone: string;
    day: string;
    close: () => void;
    select: (date: string) => void;
}) {
    const initial = task ? taskTime(task, zone) : '';
    const suggested = wallTime(new Date(Date.now() + 30 * 60000), zone);
    const [local, setLocal] = useState(
            initial || (day <= suggested.slice(0, 10) ? suggested : `${day}T09:30`)
        ),
        [cron, setCron] = useState(task?.schedule || '');
    const [kind, setKind] = useState<string>(task ? task.kind || 'agent' : 'reminder'),
        [repeat, setRepeat] = useState(
            task && !/^\d{4}-\d\d-\d\dT/.test(task.schedule) ? 'Custom cron' : 'Once'
        );
    const [mode, setMode] = useState(task?.mode || 'notify'),
        [title, setTitle] = useState(task?.title || ''),
        [prompt, setPrompt] = useState(task?.prompt || '');
    const { online } = useConnection();
    const save = useWrite('calendar', () => {
        if (repeat === 'Once') select(local.slice(0, 10));
        close();
    });
    const [hour, minute] = (local.slice(11) || '00:00').split(':').map(Number);
    const schedule =
        repeat === 'Custom cron'
            ? cron.trim()
            : repeat === 'Once'
              ? instantFor(local, zone)
              : `${minute} ${hour} * * ${repeat === 'Daily' ? '*' : repeat === 'Weekdays' ? '1-5' : new Date(local.slice(0, 10)).getUTCDay()}`;
    const inPast = repeat === 'Once' && !!schedule && Date.parse(schedule) <= Date.now();
    const delivery = kind === 'reminder' ? 'notify' : mode;
    return (
        <form
            className="stack"
            onSubmit={(e) => {
                e.preventDefault();
                save.mutate({
                    method: task ? 'PATCH' : 'POST',
                    id: task?.id,
                    body: {
                        kind,
                        title: title.trim(),
                        prompt: prompt.trim() || title.trim(),
                        schedule,
                        mode: delivery
                    }
                });
            }}
        >
            <label className="field">
                Title
                <input required value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <Select label="Kind" options={['reminder', 'agent']} value={kind} onChange={setKind} />
            <p>
                {kind === 'reminder'
                    ? 'Direct notification · No model required.'
                    : 'Runs a scheduled instruction with the host’s assistant.'}
            </p>
            <label className="field">
                {kind === 'reminder' ? 'Reminder text (defaults to title)' : 'Agent instruction'}
                <textarea
                    required={kind === 'agent'}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                />
            </label>
            <Select label="Repeat" options={repeats} value={repeat} onChange={setRepeat} />
            {repeat === 'Custom cron' ? (
                <label className="field">
                    Cron · {zone}
                    <input required value={cron} onChange={(e) => setCron(e.target.value)} />
                </label>
            ) : (
                <label className="field">
                    {repeat === 'Once'
                        ? 'Date & time'
                        : repeat === 'Weekly'
                          ? 'Choose weekday and time'
                          : 'Time'}{' '}
                    · {zone}
                    <input
                        required
                        type={
                            repeat === 'Daily' || repeat === 'Weekdays' ? 'time' : 'datetime-local'
                        }
                        value={
                            repeat === 'Daily' || repeat === 'Weekdays' ? local.slice(11) : local
                        }
                        onChange={(e) =>
                            setLocal(
                                e.target.type === 'time'
                                    ? local.slice(0, 11) + e.target.value
                                    : e.target.value
                            )
                        }
                    />
                </label>
            )}
            {kind === 'agent' && (
                <Select label="Delivery" options={modes} value={mode} onChange={setMode} />
            )}
            <div className="card tint">
                <span className="eyebrow">Preview · {delivery}</span>
                <div className="mono">
                    {inPast
                        ? 'Choose a future time.'
                        : schedule || 'This time does not exist. Choose another.'}
                </div>
            </div>
            <Problem error={save.error} />
            <button
                className="solid"
                disabled={
                    !online ||
                    save.isPending ||
                    !title.trim() ||
                    (!prompt.trim() && kind === 'agent') ||
                    !schedule ||
                    inPast
                }
            >
                Save schedule
            </button>
        </form>
    );
}
function providerRange(data: CalendarSnapshot | undefined, zone: string) {
    if (!data?.from || !data.to) return;
    return {
        first: wallTime(new Date(data.from), zone).slice(0, 10),
        last: wallTime(new Date(Date.parse(data.to) - 1), zone).slice(0, 10)
    };
}

function Sources({ data, zone, day }: { data: CalendarSnapshot; zone: string; day: string }) {
    const calendars = data.sources.filter((source) => source.operations.includes('calendar'));
    const incomplete = calendars.filter((source) => !source.complete || source.status !== 'ready');
    const range = providerRange(data, zone);
    return (
        <>
            {!!incomplete.length && (
                <div className="notice" role="status">
                    Incomplete results ·{' '}
                    {incomplete
                        .map((s) => `${s.name} (${s.status === 'ready' ? 'partial' : s.status})`)
                        .join(', ')}
                </div>
            )}
            {!!calendars.length && range && (day < range.first || day > range.last) && (
                <div className="notice">
                    Outside the connected calendar window · Local tasks only.
                </div>
            )}
            <details className="sub">
                <summary>
                    {calendars.length
                        ? 'Connected calendars · Read only'
                        : 'No calendars connected'}
                </summary>
                {range && (
                    <p>
                        {range.first} – {range.last} · {zone}
                    </p>
                )}
                {data.sources.map((source) => (
                    <div className="row" key={source.provider}>
                        <div>
                            <b>
                                {source.name} {source.accountLabel}
                            </b>{' '}
                            · {source.status}
                            {source.operations.includes('calendar')
                                ? source.complete
                                    ? ' · Complete'
                                    : ' · Incomplete'
                                : ' · No calendar access'}
                            {source.detail && <p>{source.detail}</p>}
                            {source.lastReadAt && (
                                <p>
                                    Last read ·{' '}
                                    {wallTime(new Date(source.lastReadAt), zone).replace('T', ' ')}
                                </p>
                            )}
                        </div>
                    </div>
                ))}
            </details>
        </>
    );
}

export function Calendar({
    zone,
    initialDay,
    pulse
}: {
    zone: string;
    initialDay?: string;
    pulse: () => void;
}) {
    const { online } = useConnection(),
        calendar = useSnapshot('calendar');
    const today = wallTime(new Date(), zone).slice(0, 10);
    const [day, setDay] = useState(initialDay || today),
        [month, setMonth] = useState(false),
        [filter, setFilter] = useState('Agenda');
    const [eventKey, setEventKey] = useState<string>(),
        [selected, setSelected] = useState<Task>(),
        [edit, setEdit] = useState(false);
    const close = () => {
        setSelected(undefined);
        setEventKey(undefined);
        setEdit(false);
    };
    const toggle = useWrite('calendar', close);
    const days = daysFor(day, month);
    const tasks = (calendar.data?.tasks || []).map((task) => ({ task, at: taskTime(task, zone) }));
    const range = providerRange(calendar.data, zone);
    const events = (calendar.data?.events || []).map((event) => {
        const times = eventTimes(event, zone);
        const source = calendar.data?.sources.find(
            (s) => s.accountId === event.accountId && s.provider === event.provider
        );
        return {
            event,
            ...times,
            source,
            covers: (date: string) =>
                (!range || (range.first <= date && date <= range.last)) &&
                times.firstDay <= date &&
                date <= times.lastDay,
            key: `${event.provider}:${event.accountId}:${event.id}`,
            at: event.allDay ? day : times.firstDay < day ? `${day}T00:00` : times.start
        };
    });
    const detail = events.find((e) => e.key === eventKey);
    const visible = [
        ...tasks.filter(
            ({ task, at }) =>
                filter === 'All tasks' ||
                (at.startsWith(day) &&
                    (filter === 'Agenda' || (task.kind || 'agent') === filter.toLowerCase()))
        ),
        ...events.filter((e) => filter === 'Agenda' && e.covers(day))
    ].sort((a, b) => a.at.localeCompare(b.at));
    function move(n: number) {
        if (!month) return setDay(dayAt(day, n * 7));
        const next = new Date(`${day.slice(0, 7)}-01`);
        next.setUTCMonth(next.getUTCMonth() + n);
        setDay(next.toISOString().slice(0, 10));
    }
    return (
        <div className="scroll stack">
            <div className="between">
                <h1>{dateLabel(day, { month: 'long', year: 'numeric' })}</h1>
                <IconButton
                    name="plus"
                    label="Add event"
                    className="primary"
                    onClick={() => setEdit(true)}
                />
            </div>
            <div className="between">
                <IconButton name="back" label="Previous period" onClick={() => move(-1)} />
                <button className="chip" onClick={() => setDay(today)}>
                    Today · {dateLabel(today, { weekday: 'short', day: 'numeric' })}
                </button>
                <button className="chip" onClick={() => setMonth(!month)}>
                    {month ? 'Week' : 'Month'}
                </button>
                <IconButton name="go" label="Next period" onClick={() => move(1)} />
            </div>
            <div className="days">
                {days.map((d, i) => (
                    <button
                        key={d}
                        className={`day ${d === day ? 'selected' : ''}`}
                        aria-label={d}
                        aria-pressed={d === day}
                        onClick={() => setDay(d)}
                    >
                        {i < 7 && <small>{dateLabel(d, { weekday: 'narrow' })}</small>}
                        <b>{Number(d.slice(-2))}</b>
                        {(tasks.some((t) => t.at.startsWith(d)) ||
                            events.some((e) => e.covers(d))) && <i />}
                    </button>
                ))}
            </div>
            <div className="seg">
                {['Agenda', 'Reminder', 'Agent', 'All tasks'].map((f) => (
                    <button
                        key={f}
                        onClick={() => setFilter(f)}
                        className={f === filter ? 'sel' : ''}
                    >
                        {f}
                    </button>
                ))}
            </div>
            <div className="between">
                <span className="eyebrow">
                    {filter === 'Agenda' ? 'Agenda' : 'Next runs'} · {zone}
                </span>
                <button className="signal sub" onClick={pulse}>
                    Pulse settings
                </button>
            </div>
            <Loading query={calendar} />
            {calendar.data && filter === 'Agenda' && (
                <Sources data={calendar.data} zone={zone} day={day} />
            )}
            <div>
                {visible.map((entry) => {
                    if ('event' in entry) {
                        const { event, key, firstDay, start, source } = entry;
                        return (
                            <button key={key} className="event" onClick={() => setEventKey(key)}>
                                <time className="time">
                                    {event.allDay
                                        ? 'All day'
                                        : firstDay < day
                                          ? 'Ongoing'
                                          : start.slice(11)}
                                </time>
                                <span className="grow ext">
                                    <h3>{event.title}</h3>
                                    <span className="sub">
                                        {source?.name || event.provider} · Read only
                                    </span>
                                </span>
                                <Icon name="go" />
                            </button>
                        );
                    }
                    const { task, at } = entry;
                    return (
                        <button
                            key={task.id}
                            className="event"
                            onClick={() => {
                                toggle.reset();
                                setSelected(task);
                            }}
                        >
                            <time className="time">{at.slice(11) || '—'}</time>
                            <span className={`grow ${task.kind === 'reminder' ? '' : 'auto'}`}>
                                <h3>{task.title}</h3>
                                <span className="sub">
                                    {filter === 'All tasks' && at ? `${at.slice(0, 10)} · ` : ''}
                                    {!task.enabled ? 'Paused · ' : ''}
                                    {task.kind || 'agent'} · {task.mode}
                                </span>
                            </span>
                            <Icon name="go" />
                        </button>
                    );
                })}
                {calendar.data && !visible.length && (
                    <div className="ghost">No entries returned for this view.</div>
                )}
            </div>
            <div className="cell">
                <Row
                    icon="plus"
                    title="Add to calendar"
                    detail="Reminder or scheduled agent work"
                    onClick={() => setEdit(true)}
                />
            </div>
            {detail && (
                <Sheet title={detail.event.title} close={close}>
                    <div className="card stack">
                        <span className="eyebrow">
                            {detail.source?.name || detail.event.provider} · Read only
                        </span>
                        <h2>
                            {detail.start.replace('T', ' ')}
                            {detail.start !== detail.end && ` – ${detail.end.replace('T', ' ')}`}
                        </h2>
                        <span className="mono">
                            {detail.event.allDay && 'All day · '}
                            {detail.event.start.length === 10 ? 'Calendar dates' : zone}
                        </span>
                        {detail.event.sourceTimeZone && (
                            <p>Source zone · {detail.event.sourceTimeZone}</p>
                        )}
                        {detail.source?.accountLabel && <p>{detail.source.accountLabel}</p>}
                    </div>
                    <p>Make changes on the original calendar.</p>
                </Sheet>
            )}
            {(selected || edit) && (
                <Sheet
                    title={
                        edit ? (selected ? 'Edit schedule' : 'Add to calendar') : selected!.title
                    }
                    close={close}
                >
                    {edit ? (
                        <Editor
                            task={selected}
                            day={day}
                            zone={zone}
                            select={setDay}
                            close={close}
                        />
                    ) : (
                        selected && (
                            <>
                                <div className="card stack">
                                    <span className="eyebrow">
                                        {selected.kind || 'agent'} · {selected.mode}
                                    </span>
                                    <h2>
                                        {selected.enabled
                                            ? taskTime(selected, zone).replace('T', ' · ') ||
                                              'No next run'
                                            : 'Paused'}
                                    </h2>
                                    <span className="mono">
                                        {zone} · {selected.schedule}
                                    </span>
                                    <p className="pre">{selected.prompt}</p>
                                </div>
                                <Problem error={toggle.error} />
                                <button className="solid" onClick={() => setEdit(true)}>
                                    Edit schedule
                                </button>
                                <button
                                    className="soft"
                                    disabled={!online || toggle.isPending}
                                    onClick={() =>
                                        toggle.mutate({
                                            id: selected.id,
                                            method: 'PATCH',
                                            body: { enabled: !selected.enabled }
                                        })
                                    }
                                >
                                    {selected.enabled ? 'Pause' : 'Resume'}
                                </button>
                            </>
                        )
                    )}
                </Sheet>
            )}
        </div>
    );
}
