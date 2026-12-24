import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useMutation } from '@tanstack/react-query';
import {
    Client,
    Connection,
    mobile,
    native,
    type WebSession,
    type TrustedSession,
    type Host
} from './api';
import { Brand, Problem } from './ui';
import { InstallButton, InstallProvider } from './Install';
import { clearWorkspace, readWorkspace } from './workspace';
import { App } from './App';
import './style.css';

const TRUSTED_KEY = 'tars.trusted';

// This is a restore gate and host pin, not a credential. An orphaned cookie (e.g.
// after offline logout) must never cause automatic sign-in on its own.
function storedTrust(): TrustedSession | null {
    if (mobile || !window.isSecureContext || location.protocol !== 'https:') return null;
    try {
        const entry = JSON.parse(localStorage.getItem(TRUSTED_KEY) || 'null');
        if (typeof entry?.fingerprint !== 'string' || typeof entry.deviceId !== 'string')
            return null;
        return { trusted: true, fingerprint: entry.fingerprint, deviceId: entry.deviceId };
    } catch {
        return null;
    }
}
function storedSession(): WebSession | null {
    if (mobile) return null;
    try {
        const entry = JSON.parse(sessionStorage.getItem('tars.session') || 'null');
        if (entry?.token && entry.deviceId && entry.fingerprint)
            return { token: entry.token, deviceId: entry.deviceId, fingerprint: entry.fingerprint };
    } catch {
        /* Storage unavailable. */
    }
    return storedTrust();
}
function Pair({
    host,
    api,
    paired,
    warning
}: {
    host: Host;
    api: Client;
    paired: (s: WebSession) => void;
    warning: Error | null;
}) {
    const [trusted, setTrusted] = useState(false);
    const canTrust =
        host.trustedSessions === true && location.protocol === 'https:' && navigator.cookieEnabled;
    const [code, setCode] = useState(''),
        [name, setName] = useState('Web browser');
    const compact = code.replace(/[\s-]/g, '');
    const start = useMutation({
        mutationFn: async () => {
            if (trusted) {
                if (!canTrust) throw Error('Trusted sessions are unavailable on this host.');
                try {
                    localStorage.setItem('tars.storageCheck', '1');
                    localStorage.removeItem('tars.storageCheck');
                } catch {
                    throw Error('Allow site storage or pair for this tab only.');
                }
            }
            const request = await api.request<{ id: string; secret: string }>(
                'pair/start',
                'POST',
                {
                    name: name.trim(),
                    code: compact
                }
            );
            return { request, trusted };
        },
        onSuccess: () => setCode('')
    });
    const pending = start.data?.request;
    const claim = useQuery({
        queryKey: ['pair', pending?.id],
        enabled: !!pending,
        queryFn: async ({ signal }) => {
            const result = await api.request<{ pending: true } | WebSession>(
                'pair/claim',
                'POST',
                pending,
                signal,
                start.data?.trusted
            );
            if ('pending' in result) return result;
            const { deviceId } = result;
            const fingerprint = host.fingerprint;
            if (deviceId && start.data?.trusted && 'trusted' in result && result.trusted === true) {
                signal.throwIfAborted();
                try {
                    localStorage.setItem(TRUSTED_KEY, JSON.stringify({ deviceId, fingerprint }));
                } catch {
                    throw Error('Trust could not be saved. Revoke this device on your host.');
                }
                return { trusted: true as const, deviceId, fingerprint };
            }
            if (deviceId && !start.data?.trusted && 'token' in result && result.token)
                return { token: result.token, deviceId, fingerprint };
            throw Error('Unexpected session type. Revoke the device on your host and pair again.');
        },
        refetchInterval: (query) =>
            query.state.data && 'pending' in query.state.data && !query.state.error ? 1600 : false,
        gcTime: 0,
        refetchOnWindowFocus: false
    });
    useEffect(() => {
        if (claim.data && !('pending' in claim.data)) paired(claim.data);
    }, [claim.data, paired]);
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
                        minutes. By default, this session lasts for this tab only.
                    </p>
                    <Problem error={warning} />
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
                    {canTrust && (
                        <label className="flex">
                            <input
                                type="checkbox"
                                checked={trusted}
                                disabled={start.isPending}
                                onChange={(e) => setTrusted(e.target.checked)}
                            />
                            <span>
                                Trust this device for 30 days
                                <br />
                                <small>
                                    Stay paired in this browser or installed app. Never use on a
                                    shared device.
                                </small>
                            </span>
                        </label>
                    )}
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
        [expired, setExpired] = useState(false),
        [warning, setWarning] = useState<Error | null>(null);
    function paired(next: WebSession) {
        setWarning(null);
        if ('token' in next) {
            try {
                sessionStorage.setItem('tars.session', JSON.stringify(next));
            } catch {
                /* A restricted browser keeps the session in memory only. */
            }
        }
        setSession(next);
        setExpired(false);
    }
    function forget() {
        if (session) clearWorkspace(session);
        if (mobile) native({ type: 'logout' });
        else {
            try {
                sessionStorage.removeItem('tars.session');
                sessionStorage.removeItem('tars.pending');
            } catch {
                /* No web storage access. */
            }
            if (session && 'trusted' in session && storedTrust()?.deviceId === session.deviceId) {
                try {
                    localStorage.removeItem(TRUSTED_KEY);
                } catch {
                    setWarning(
                        Error(
                            'Clear site data in your browser and revoke this device on your host.'
                        )
                    );
                }
            }
        }
        setExpired(true);
        setSession(null);
    }
    // Remount observers and clear all private state whenever the authenticated device changes.
    return (
        <Gateway
            key={session?.deviceId ?? String(expired)}
            session={session}
            expired={expired}
            paired={paired}
            forget={forget}
            warning={warning}
            warn={setWarning}
        />
    );
}
function Gateway({
    session,
    expired,
    paired,
    forget,
    warning,
    warn
}: {
    session: WebSession | null;
    expired: boolean;
    paired: (s: WebSession) => void;
    forget: () => void;
    warning: Error | null;
    warn: (error: Error) => void;
}) {
    const [offline, setOffline] = useState(!navigator.onLine);
    const trusted = !!session && 'trusted' in session;
    const cache = useMemo(
        () =>
            new QueryClient({
                defaultOptions: {
                    queries: { retry: false, networkMode: 'always', staleTime: 3000 },
                    mutations: { retry: false, networkMode: 'always', gcTime: 0 }
                }
            }),
        []
    );
    // Ignore late 401s after logout: a new device may already be paired.
    const active = useRef(true);
    const api = useMemo(
        () =>
            new Client(
                session,
                () => setOffline(true),
                () => {
                    if (active.current) forget();
                }
            ),
        [session]
    );
    function logout() {
        forget();
        if (!trusted) return;
        const unconfirmed = () =>
            warn(
                Error(
                    'Host sign-out not confirmed. Revoke this device on your host and clear site data.'
                )
            );
        if (!hello.data || hello.error || !navigator.onLine) unconfirmed();
        else void api.revokeTrusted().catch(unconfirmed);
    }
    useEffect(() => {
        if (!trusted) return;
        function changed(event: StorageEvent) {
            if (
                (event.key === TRUSTED_KEY || event.key === null) &&
                storedTrust()?.deviceId !== session?.deviceId
            )
                forget();
        }
        window.addEventListener('storage', changed);
        return () => window.removeEventListener('storage', changed);
    }, [session, trusted, forget]);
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
                if (trusted) {
                    if (!value.trustedSessions)
                        throw Error('Trusted sessions are not available on this host.');
                    const current = await api.request<{ deviceId: string }>(
                        'session',
                        'GET',
                        undefined,
                        signal
                    );
                    if (current.deviceId !== session.deviceId)
                        throw Error('Trusted device changed. Pair again.');
                }
                // Never reveal a saved draft before the host accepts this device.
                if (!trusted && (mobile || session) && readWorkspace(session?.deviceId).draft) {
                    await cache.fetchQuery({
                        queryKey: ['settings'],
                        queryFn: () => api.request('settings', 'GET', undefined, signal)
                    });
                }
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
        // Android keeps the page hidden until it rechecks the pin and device.
        // Refresh reads only. A suspended write must never be issued twice.
        function resume() {
            if (!mobile || !active.current) return;
            void hello.refetch().then(({ isSuccess }) => {
                if (!isSuccess || !active.current) return;
                void cache.invalidateQueries({
                    predicate: ({ queryKey }) =>
                        [
                            'history',
                            'settings',
                            'inbox',
                            'calendar',
                            'turns',
                            'realtime/status'
                        ].includes(String(queryKey[0]))
                });
            });
        }
        window.addEventListener('tars:resume', resume);
        window.addEventListener('offline', disconnect);
        window.addEventListener('online', reconnect);
        return () => {
            window.removeEventListener('tars:resume', resume);
            window.removeEventListener('offline', disconnect);
            window.removeEventListener('online', reconnect);
        };
    }, [hello.refetch, cache]);
    useEffect(
        () => () => {
            active.current = false;
            cache.clear();
        },
        [cache]
    );
    const opening = !hello.data && !hello.error && !(expired && mobile) && window.isSecureContext;
    useEffect(() => {
        const launch = document.getElementById('launch')!;
        launch.hidden = mobile && !opening;
        launch.classList.toggle('out', !opening);
        if (opening) {
            const message = launch.querySelector('span');
            if (message?.firstChild)
                message.firstChild.textContent =
                    mobile || session ? 'Verifying your connection…' : 'Connecting to your host…';
            return;
        }
        launch.setAttribute('aria-hidden', 'true');
        const done = window.setTimeout(() => {
            launch.hidden = true;
        }, 220);
        if (mobile) window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'ready' }));
        return () => {
            window.clearTimeout(done);
            launch.removeAttribute('aria-hidden');
        };
    }, [opening]);
    if (opening) return null;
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
                <Problem error={warning} />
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
                <Pair host={hello.data} api={api} paired={paired} warning={warning} />
            ) : (
                <Connection.Provider
                    value={{
                        api,
                        host: hello.data,
                        online,
                        logout,
                        trusted,
                        deviceId: session?.deviceId
                    }}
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
