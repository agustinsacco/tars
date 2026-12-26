import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
    resource,
    useConnection,
    useSnapshot,
    useWrite,
    type Item,
    type Memory,
    type Version
} from './api';
import { Markdown } from './Markdown';
import { IconButton, Loading, Problem, Row, Select } from './ui';

export function isOpen(item: Item) {
    return !['approved', 'declined', 'dismissed', 'done', 'resolved', 'expired', 'sent'].includes(
        item.state.toLowerCase()
    );
}
export function Inbox({
    review,
    pulse,
    activity
}: {
    review: (item: Item) => void;
    pulse: () => void;
    activity: () => void;
}) {
    const inbox = useSnapshot('inbox', 15000),
        items = inbox.data?.items || [];
    return (
        <div className="scroll stack">
            <div className="between">
                <h1>Inbox</h1>
                <button className="chip" onClick={pulse}>
                    Automations
                </button>
            </div>
            <p className="sub">Only you can approve external actions.</p>
            <Loading query={inbox} />
            {inbox.data && !items.length && <div className="ghost">You’re all caught up.</div>}
            {[true, false].map((open) => {
                const rows = items.filter((i) => isOpen(i) === open);
                return (
                    rows.length > 0 && (
                        <section className="stack" key={String(open)}>
                            <div className="eyebrow label">
                                {rows.length} · {open ? 'Review' : 'History'}
                            </div>
                            <div className="cell">
                                {rows.map((i) => (
                                    <Row
                                        key={i.id}
                                        icon="inbox"
                                        signal={open}
                                        title={i.title}
                                        detail={`${i.state.replace(/[-_]/g, ' ')} · ${new Date(i.at).toLocaleString()}`}
                                        onClick={() => review(i)}
                                    />
                                ))}
                            </div>
                        </section>
                    )
                );
            })}
            <div className="cell">
                <Row
                    icon="terminal"
                    title="Activity"
                    detail="Conversation and inbox records"
                    onClick={activity}
                />
            </div>
        </div>
    );
}
export function Review({ item, close }: { item: Item; close: () => void }) {
    const { api, online } = useConnection(),
        cache = useQueryClient();
    const [confirm, setConfirm] = useState(false);
    const act = useMutation({
        mutationFn: async (action: 'approve' | 'decline' | 'dismiss') => {
            if (!online || !navigator.onLine) throw Error('Reconnect before responding.');
            const { items } = await api.request<{ items: Item[] }>('inbox');
            const current = items.find((i) => i.id === item.id);
            if (
                !current ||
                current.kind !== item.kind ||
                current.state !== item.state ||
                current.detail !== item.detail ||
                current.title !== item.title ||
                current.at !== item.at
            )
                throw Error('This item changed. Close and review the latest version.');
            await api.request(resource('inbox', item.id), 'POST', { action });
        },
        onSettled: () => cache.invalidateQueries({ queryKey: ['inbox'] }),
        onSuccess: close
    });
    const disabled = !online || act.isPending;
    return (
        <>
            <div className="eyebrow">
                {item.kind} · {item.state.replace(/[-_]/g, ' ')} ·{' '}
                {new Date(item.at).toLocaleString()}
            </div>
            {/* An approval shows its exact words. An alert is written to be read. */}
            {item.kind === 'approval' ? (
                <div className="card pre">{item.detail}</div>
            ) : (
                item.detail && (
                    <div className="card">
                        <Markdown text={item.detail} />
                    </div>
                )
            )}
            <Problem error={act.error} />
            {isOpen(item) &&
                (item.kind !== 'approval' ? (
                    <button
                        className="soft"
                        disabled={disabled}
                        onClick={() => act.mutate('dismiss')}
                    >
                        Dismiss
                    </button>
                ) : !confirm ? (
                    <>
                        <button
                            className="solid"
                            disabled={disabled}
                            onClick={() => setConfirm(true)}
                        >
                            Review & approve once
                        </button>
                        <div className="flex">
                            <button
                                className="danger grow"
                                disabled={disabled}
                                onClick={() => act.mutate('decline')}
                            >
                                Decline
                            </button>
                        </div>
                    </>
                ) : (
                    <>
                        <p>
                            Approve only the action described above. The host will check whether it
                            is still available.
                        </p>
                        <button
                            className="solid"
                            disabled={disabled}
                            onClick={() => act.mutate('approve')}
                        >
                            Confirm approval
                        </button>
                        <button
                            className="soft"
                            disabled={disabled}
                            onClick={() => setConfirm(false)}
                        >
                            Go back
                        </button>
                    </>
                ))}
        </>
    );
}
function MemoryDetail({ item, back }: { item?: Memory; back: () => void }) {
    const { api, online } = useConnection();
    const [value, setValue] = useState(item?.value || ''),
        [kind, setKind] = useState('fact'),
        [forget, setForget] = useState(false);
    const save = useWrite('memory', back);
    const versions = useQuery({
        queryKey: ['memory', item?.id],
        enabled: !!item && online,
        queryFn: ({ signal }) =>
            api.request<{ versions: Version[] }>(
                resource('memory', item!.id),
                'GET',
                undefined,
                signal
            )
    });
    return (
        <form
            className="stack"
            onSubmit={(e) => {
                e.preventDefault();
                save.mutate(
                    item
                        ? {
                              method: forget ? 'DELETE' : 'PATCH',
                              id: item.id,
                              body: forget
                                  ? { revision: item.revision }
                                  : { value: value.trim(), revision: item.revision }
                          }
                        : { body: { value: value.trim(), kind, scope: 'personal' } }
                );
            }}
        >
            {item ? (
                <>
                    <div className="eyebrow">
                        {item.scope} · {item.kind} / r{item.revision}
                    </div>
                    <div className="card tint stack">
                        <b className="pre">{item.value}</b>
                        <small>Source · {item.source}</small>
                    </div>
                </>
            ) : (
                <Select
                    label="Personal memory"
                    options={['fact', 'preference']}
                    value={kind}
                    onChange={setKind}
                />
            )}
            {forget ? (
                <p>Forget this memory? Historical sources and backup expiry are separate.</p>
            ) : (
                <label className="field">
                    {item ? 'New wording' : 'What to remember'}
                    <textarea required value={value} onChange={(e) => setValue(e.target.value)} />
                </label>
            )}
            <Problem error={save.error} />
            <button
                className={forget ? 'danger' : 'solid'}
                disabled={
                    save.isPending ||
                    !online ||
                    (!forget && (!value.trim() || value.trim() === item?.value))
                }
            >
                {forget ? 'Confirm forgetting' : item ? 'Save correction' : 'Save memory'}
            </button>
            {item && !forget && (
                <>
                    <button className="danger" type="button" onClick={() => setForget(true)}>
                        Forget
                    </button>
                    <div className="eyebrow label">Revision history</div>
                    <Loading query={versions} />
                    {versions.data?.versions.map((v) => (
                        <div className="card stack" key={v.revision}>
                            <small>
                                r{v.revision} · {v.source}
                            </small>
                            <span className="pre">{v.value}</span>
                            {v.revision !== item.revision && (
                                <button
                                    type="button"
                                    className="chip"
                                    onClick={() => setValue(v.value)}
                                >
                                    Use this wording
                                </button>
                            )}
                        </div>
                    ))}
                </>
            )}
            <button type="button" className="soft" onClick={back}>
                Back to memories
            </button>
        </form>
    );
}
export function Memories() {
    const query = useSnapshot('memory');
    const [search, setSearch] = useState(''),
        [scope, setScope] = useState('All scopes'),
        [selected, setSelected] = useState<Memory | 'add'>();
    const memories = query.data?.memories || [];
    const rows = memories.filter(
        (m) =>
            (scope === 'All scopes' || m.scope === scope) &&
            `${m.kind} ${m.value} ${m.source}`.toLowerCase().includes(search.trim().toLowerCase())
    );
    if (selected)
        return (
            <MemoryDetail
                item={selected === 'add' ? undefined : selected}
                back={() => setSelected(undefined)}
            />
        );
    return (
        <>
            <div className="flex">
                <label className="field grow">
                    Search memories
                    <input
                        type="search"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                    />
                </label>
                <IconButton
                    name="plus"
                    label="Add memory"
                    className="primary"
                    onClick={() => setSelected('add')}
                />
            </div>
            <Select
                label="Filter"
                options={['All scopes', ...memories.map((m) => m.scope)]}
                value={scope}
                onChange={setScope}
            />
            <Loading query={query} />
            {!!rows.length && (
                <div className="cell">
                    {rows.map((m) => (
                        <Row
                            key={m.id}
                            icon="memory"
                            title={m.value}
                            detail={`${m.scope} · ${m.kind} · r${m.revision}`}
                            onClick={() => setSelected(m)}
                        />
                    ))}
                </div>
            )}
            {query.data && !rows.length && <div className="ghost">No matching memories.</div>}
        </>
    );
}
