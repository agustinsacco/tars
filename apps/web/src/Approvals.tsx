import { useMutation } from '@tanstack/react-query';
import { resource, useConnection } from './api';
import type { Approval, LiveTurn } from './turnFeed';
import { Icon, Problem } from './ui';
import './Approvals.css';

/** Prepared changes that wait for the owner, from any turn on any surface. */
export function Approvals({ turns }: { turns: LiveTurn[] }) {
    const { api, online } = useConnection();
    const decide = useMutation({
        mutationFn: ({ id, decision }: { id: string; decision: 'approve' | 'decline' }) =>
            api.request(resource('approvals', id), 'POST', { decision })
    });
    const waiting = turns.flatMap(({ approvals = [] }) =>
        approvals.filter(({ state }) => state === 'pending')
    );
    if (!waiting.length) return null;
    // An answer is final. The card leaves when the host confirms what happened to it.
    const settling = (id: string) =>
        decide.variables?.id === id && (decide.isPending || decide.isSuccess);
    return (
        <section className="approvals" aria-label="Needs your OK">
            {waiting.map(({ id, label, detail }) => (
                <article key={id} className="approval" aria-busy={settling(id)}>
                    <header className="flex">
                        <Icon name="shield" />
                        <b className="grow truncate">Needs your OK · {label}</b>
                    </header>
                    <pre tabIndex={0} aria-label={`Exact action for ${label}`} dir="auto">
                        {detail}
                    </pre>
                    <div className="flex">
                        <button
                            className="chip grow"
                            disabled={!online || settling(id)}
                            onClick={() => decide.mutate({ id, decision: 'decline' })}
                        >
                            Decline
                        </button>
                        <button
                            className="chip grow approve"
                            disabled={!online || settling(id)}
                            onClick={() => decide.mutate({ id, decision: 'approve' })}
                        >
                            <Icon name="ok" /> Approve
                        </button>
                    </div>
                    {decide.variables?.id === id && <Problem error={decide.error} />}
                </article>
            ))}
        </section>
    );
}

/** What became of the changes a finished turn prepared. An approved one runs as its own turn. */
export function SettledApprovals({ approvals }: { approvals?: Approval[] }) {
    const labels = {
        declined: 'Declined',
        expired: 'Not answered in time, so it did not run',
        failed: 'Did not work'
    };
    return approvals?.map(
        ({ id, label, state }) =>
            Object.hasOwn(labels, state) && (
                <p key={id} className="settledApproval">
                    {label} · {labels[state as keyof typeof labels]}
                </p>
            )
    );
}
