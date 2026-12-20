import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useMutation } from '@tanstack/react-query';
import { Client, Connection, mobile, native, type Session, type Host } from './api';
import { Brand, Problem } from './ui';
import { InstallButton, InstallProvider } from './Install';
import { App } from './App';
import './style.css';

function storedSession(): Session | null {
    if (mobile) return null;
    try {
        return JSON.parse(sessionStorage.getItem('tars.session') || 'null');
    } catch {
        return null;
    }
}
function Pair({ host, api, paired }: { host: Host; api: Client; paired: (s: Session) => void }) {
    const [code, setCode] = useState(''),
        [name, setName] = useState('Web browser');
    const compact = code.replace(/[\s-]/g, '');
    const start = useMutation({
        mutationFn: () =>
            api.request<{ id: string; secret: string }>('pair/start', 'POST', {
                name: name.trim(),
                code: compact
            }),
        onSuccess: () => setCode('')
    });
    const pending = start.data;
    const claim = useQuery({
        queryKey: ['pair', pending?.id],
        enabled: !!pending,
        queryFn: ({ signal }) =>
            api.request<{ pending: true } | Session>('pair/claim', 'POST', pending, signal),
        refetchInterval: (query) =>
            query.state.data && 'pending' in query.state.data && !query.state.error ? 1600 : false,
        gcTime: 0,
        refetchOnWindowFocus: false
    });
    useEffect(() => {
        if (claim.data && 'token' in claim.data) {
            const { token, deviceId } = claim.data;
            paired({ token, deviceId, fingerprint: host.fingerprint });
        }
    }, [claim.data, host, paired]);
    return (
        <main className="pair stack">
            <Brand />
            <div className="eyebrow signal">First setup · {pending ? '02' : '01'} / 02</div>
            <h1>{pending ? 'Approve this device.' : `Pair with ${host.host}.`}</h1>
            <div className="card tint stack">
                <span className="eyebrow signal">Compare on both screens</span>
                <span className="mono">{location.host}</span>
                <b className="signal">{host.fingerprint}</b>
            </div>
            {pending ? (
                <>
                    <p>
                        Check this request on {host.host}. Approve it there only if both identifiers
                        match.
                    </p>
                    <pre className="tui">
                        {name} · {pending.id}
                    </pre>
                    <Problem error={claim.error} retry={claim.refetch} />
                    {!claim.error && (
                        <div role="status" className="sub">
                            Waiting for host approval…
                        </div>
                    )}
                    <button className="soft" onClick={() => start.reset()}>
                        Cancel pairing
                    </button>
                </>
            ) : (
                <form
                    className="stack"
                    onSubmit={(e) => {
                        e.preventDefault();
                        start.mutate();
                    }}
                >
                    <p className="sub">
                        Run <b className="mono signal">tars pair</b> on your host. Check the
                        fingerprint before entering the 8-character code. It expires after two
                        minutes. This session lasts for this tab.
                    </p>
                    <label className="field">
                        Device name
                        <input
                            required
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            maxLength={64}
                        />
                    </label>
                    <label className="field">
                        Pairing code
                        <input
                            required
                            minLength={8}
                            maxLength={32}
                            autoComplete="one-time-code"
                            value={code}
                            onChange={(e) => setCode(e.target.value)}
                        />
                    </label>
                    <Problem error={start.error} />
                    <button
                        className="solid"
                        disabled={compact.length !== 8 || !name.trim() || start.isPending}
                    >
                        Fingerprint matches · Pair device
                    </button>
                    <InstallButton />
                </form>
            )}
        </main>
    );
}
function Root() {
    const [session, setSession] = useState(storedSession),
        [offline, setOffline] = useState(!navigator.onLine),
        [expired, setExpired] = useState(false);
    const cache = useMemo(
        () =>
            new QueryClient({
                defaultOptions: {
                    queries: { retry: false, networkMode: 'always', staleTime: 3000 },
                    mutations: { retry: false, networkMode: 'always', gcTime: 0 }
                }
            }),
        [session, expired]
    );
    function logout() {
        if (mobile) native({ type: 'logout' });
        else {
            try {
                sessionStorage.removeItem('tars.session');
                sessionStorage.removeItem('tars.pending');
            } catch {
                /* No web storage access. */
            }
        }
        setExpired(true);
        setSession(null);
    }
    const api = useMemo(() => new Client(session, () => setOffline(true), logout), [session]);
    const hello = useQuery(
        {
            queryKey: ['hello'],
            queryFn: async ({ signal }) => {
                const value = await api.request<Host>('hello', 'GET', undefined, signal);
                if (value.version !== 2 || !value.host || !value.fingerprint)
                    throw Error('This host does not support Tars v2.');
                if (session && session.fingerprint !== value.fingerprint)
                    throw Error(
                        'The host fingerprint changed. Verify it on your host before pairing again.'
                    );
                setOffline(false);
                return value;
            },
            refetchInterval: offline ? 8000 : false,
            retry: false
        },
        cache
    );
    useEffect(() => {
        function disconnect() {
            setOffline(true);
        }
        function reconnect() {
            void hello.refetch();
        }
        window.addEventListener('offline', disconnect);
        window.addEventListener('online', reconnect);
        return () => {
            window.removeEventListener('offline', disconnect);
            window.removeEventListener('online', reconnect);
        };
    }, [hello.refetch]);
    useEffect(() => () => cache.clear(), [cache]);
    if ((expired && mobile) || !hello.data || !window.isSecureContext)
        return (
            <main className="pair stack">
                <Brand />
                <h1>
                    {expired
                        ? 'Session ended'
                        : !window.isSecureContext
                          ? 'Private HTTPS required'
                          : hello.error
                            ? 'Host unavailable'
                            : 'Connecting…'}
                </h1>
                <Problem error={hello.error} retry={hello.refetch} />
                {(session || mobile) && (
                    <button className="soft" onClick={logout}>
                        Forget this session
                    </button>
                )}
            </main>
        );
    const online = !offline && !hello.error;
    return (
        <QueryClientProvider client={cache}>
            {!mobile && !session ? (
                <Pair
                    host={hello.data}
                    api={api}
                    paired={(s) => {
                        try {
                            sessionStorage.setItem('tars.session', JSON.stringify(s));
                        } catch {
                            /* A restricted browser keeps the session in memory only. */
                        }
                        setSession(s);
                        setExpired(false);
                    }}
                />
            ) : (
                <Connection.Provider
                    value={{ api, host: hello.data, online, logout, deviceId: session?.deviceId }}
                >
                    <App reconnect={hello.refetch} />
                </Connection.Provider>
            )}
        </QueryClientProvider>
    );
}
const root = document.getElementById('root')!;
if (!mobile) {
    // Do not restore a private screen from the back/forward cache after revocation.
    window.addEventListener('pagehide', (event) => {
        if (event.persisted) root.hidden = true;
    });
    window.addEventListener('pageshow', (event) => {
        if (event.persisted) location.reload();
    });
}
createRoot(root).render(
    <InstallProvider>
        <Root />
    </InstallProvider>
);
