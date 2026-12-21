import './ReplyDetails.css';

/** Optional on shared replies from newer hosts. Never display a host-supplied label. */
export interface WithProvenance {
    provenance?: { route: string; elapsedMs: number };
}

const routes = {
    local: 'Local · Only rule-based steps were recorded.',
    gemma: 'Local · Live requested Gemma inference.',
    core: 'Core processed this turn.',
    escalation: 'Live requested escalation to Core.',
    gemma_escalation: 'Live requested local Gemma inference, then escalation to Core.'
};

export function ReplyDetails({ provenance }: WithProvenance) {
    if (!provenance) return null;
    const { route, elapsedMs } = provenance;
    if (
        typeof route !== 'string' ||
        !Object.hasOwn(routes, route) ||
        !Number.isSafeInteger(elapsedMs) ||
        elapsedMs < 0
    )
        return null;
    return (
        <footer className="replyDetails">
            <details>
                <summary>Reply details</summary>
                <div>{routes[route as keyof typeof routes]}</div>
                <div>Host time including queue: {elapsedMs.toLocaleString()} ms</div>
            </details>
        </footer>
    );
}
