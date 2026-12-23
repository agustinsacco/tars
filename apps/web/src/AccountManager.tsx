import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { mobile, useConnection, type CalendarSource } from './api';
import { Loading, Problem, Row } from './ui';
import './AccountManager.css';

type Provider = CalendarSource['provider'];
interface Account extends Omit<CalendarSource, 'complete'> {
    registered: boolean;
    googleMethod?: 'oauth' | 'gws';
    consented: string[];
    pending?: { id: string; stage: 'waiting' | 'exchanging' | 'failed'; expiresAt: number };
}
interface Status {
    accounts: Account[];
    redirectUri?: string;
}
const authorize = {
    google: 'https://accounts.google.com/o/oauth2/v2/auth',
    microsoft: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize'
};
const labels = { google: 'Google', microsoft: 'Microsoft' };

function Setup({ provider, redirect }: { provider: Provider; redirect?: string }) {
    return (
        <details className="account-setup">
            <summary>Set up {labels[provider]} sign-in on your host</summary>
            <p>
                {provider === 'google'
                    ? 'In Google Cloud, enable Calendar API or Gmail API as needed. Configure consent and test users, then create a Web application OAuth client. Your organization may require approval.'
                    : 'Create a Web app in Microsoft Entra for personal accounts. Add delegated Graph User.Read, offline_access and Calendars.ReadBasic or Mail.ReadBasic as needed. Create a client secret.'}
            </p>
            {redirect ? (
                <p>
                    Register this exact redirect URI:
                    <br />
                    <code>{redirect}</code>
                </p>
            ) : (
                <p>Enable the HTTPS companion listener first.</p>
            )}
            <p>
                Enter the client ID and secret only in the host terminal:
                <br />
                <code>tars connect register {provider}</code>
            </p>
            <small>
                Already using a host-only connection? Keep it or run{' '}
                <code>tars connect setup {provider}</code> for alternatives.
            </small>
        </details>
    );
}

function Grants({
    selected,
    allowed,
    disabled,
    change
}: {
    selected: string[];
    allowed?: string[];
    disabled: boolean;
    change: (operations: string[]) => void;
}) {
    return (
        <div className="cell">
            {['calendar', 'mail'].map((operation) => {
                const checked = selected.includes(operation);
                const unavailable = allowed && !allowed.includes(operation);
                return (
                    <Row
                        key={operation}
                        icon={operation === 'calendar' ? 'plan' : 'inbox'}
                        title={operation === 'calendar' ? 'Calendar events' : 'Inbox headers'}
                        detail={
                            unavailable
                                ? 'Reconnect to add access'
                                : operation === 'calendar'
                                  ? 'Primary calendar · read only'
                                  : 'Sender, date and subject only'
                        }
                        checked={checked}
                        disabled={disabled || unavailable}
                        onClick={() =>
                            change(
                                checked
                                    ? selected.filter((value) => value !== operation)
                                    : [...selected, operation]
                            )
                        }
                    />
                );
            })}
        </div>
    );
}

function AccountPanel({ account, redirect }: { account: Account; redirect?: string }) {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const { provider, accountId, pending } = account;
    const [mode, setMode] = useState<'view' | 'connect' | 'gws' | 'disconnect'>('view');
    const [operations, setOperations] = useState(account.operations);
    const [link, setLink] = useState<{ url: string; attemptId: string }>();
    const action = useMutation({
        mutationFn: async ({ name, fields }: { name: string; fields?: object }) => {
            if (!online || !navigator.onLine) throw Error('Reconnect before making changes.');
            const result = await api.request<{ url: string; attemptId: string }>(
                `accounts/${name}`,
                'POST',
                { provider, ...fields }
            );
            if (name === 'start') {
                if (!result.url.startsWith(authorize[provider] + '?'))
                    throw Error('Invalid provider link.');
                setLink(result);
            } else setLink(undefined);
            setMode('view');
        },
        onSettled: () => cache.invalidateQueries({ queryKey: ['accounts'] })
    });
    const busy = !online || action.isPending;
    const name = labels[provider];
    const connected = Boolean(accountId);
    const waiting = pending && pending.stage !== 'failed';
    return (
        <section className="card stack account-panel" aria-label={name}>
            <div className="between wrap">
                <h3>{name}</h3>
                <span className="pill" role="status">
                    {connected && !account.operations.length ? 'Access paused' : account.status}
                </span>
            </div>
            <small>
                {account.accountLabel ??
                    (provider === 'google'
                        ? 'Gmail & Google Calendar'
                        : 'Personal Outlook or Hotmail')}
                {account.googleMethod &&
                    (account.googleMethod === 'gws' ? ' · Google Workspace CLI' : ' · OAuth')}
                {account.checkedAt && ` · Checked ${new Date(account.checkedAt).toLocaleString()}`}
            </small>
            {account.detail && <p>{account.detail}</p>}
            <Problem error={action.error} />
            {pending?.stage === 'failed' && (
                <div role="alert" className="notice">
                    Sign-in failed. Check the primary address and permissions, then try again. No
                    account was replaced.
                </div>
            )}
            {waiting ? (
                <>
                    <p role="status">
                        {pending.stage === 'exchanging'
                            ? 'Checking access…'
                            : link?.attemptId !== pending.id
                              ? 'Finish in the browser where you started, or cancel sign-in and try again here.'
                              : `Finish in your browser by ${new Date(pending.expiresAt).toLocaleTimeString()}, then return here.`}
                    </p>
                    {pending.stage === 'waiting' &&
                        link?.attemptId === pending.id &&
                        (mobile ? (
                            <button
                                className="solid"
                                disabled={busy}
                                onClick={() =>
                                    window.ReactNativeWebView?.postMessage(
                                        JSON.stringify({ type: 'oauth', url: link.url })
                                    )
                                }
                            >
                                Continue with {name}
                            </button>
                        ) : (
                            <a
                                className="solid"
                                href={link.url}
                                target="_blank"
                                rel="noopener noreferrer"
                            >
                                Continue with {name}
                            </a>
                        ))}
                    <button
                        className="soft"
                        disabled={busy}
                        onClick={() =>
                            action.mutate({ name: 'cancel', fields: { attemptId: pending.id } })
                        }
                    >
                        Cancel sign-in
                    </button>
                </>
            ) : mode === 'disconnect' ? (
                <>
                    <p>
                        Remove this connection for all devices? TARS stops reading it. Revoke
                        provider consent separately in {name} settings.
                    </p>
                    <button
                        className="danger"
                        disabled={busy}
                        onClick={() => action.mutate({ name: 'disconnect', fields: { accountId } })}
                    >
                        {action.isPending ? 'Disconnecting…' : `Disconnect ${name}`}
                    </button>
                    <button
                        className="soft"
                        disabled={action.isPending}
                        onClick={() => setMode('view')}
                    >
                        Cancel
                    </button>
                </>
            ) : mode === 'connect' || mode === 'gws' ? (
                <form
                    className="stack"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (busy || !operations.length) return;
                        action.mutate({
                            name: mode === 'gws' ? 'gws' : 'start',
                            fields: {
                                accountId,
                                operations,
                                email: new FormData(e.currentTarget).get('email')
                            }
                        });
                    }}
                >
                    {mode === 'gws' && (
                        <p>
                            Use the Google account already signed in to the host’s dedicated TARS
                            gws profile. TARS checks the primary address and permissions before
                            linking it for all paired devices. For host setup, run{' '}
                            <code>tars connect setup google</code>.
                        </p>
                    )}
                    <label className="field">
                        Primary email address
                        <input
                            name="email"
                            type="email"
                            required
                            maxLength={254}
                            autoCapitalize="none"
                            autoComplete="email"
                            disabled={busy}
                        />
                    </label>
                    <Grants selected={operations} disabled={busy} change={setOperations} />
                    <small>
                        {operations.length
                            ? 'Only selected permissions are enabled. '
                            : 'Choose what TARS can read to continue. '}
                        {provider === 'microsoft' && 'Microsoft also asks for profile access. '}
                        {mode !== 'gws' && 'Allow renewal so TARS can stay connected. '}
                        {connected && 'Success replaces the current connection for all devices.'}
                    </small>
                    <button className="solid" disabled={busy || !operations.length}>
                        {action.isPending
                            ? 'Checking account…'
                            : mode === 'gws'
                              ? 'Verify and link CLI account'
                              : 'Prepare secure sign-in'}
                    </button>
                    <button
                        className="soft"
                        type="button"
                        disabled={action.isPending}
                        onClick={() => setMode('view')}
                    >
                        Cancel
                    </button>
                </form>
            ) : (
                <>
                    {connected && (
                        <>
                            <Grants
                                selected={account.operations}
                                allowed={account.consented}
                                disabled={busy}
                                change={(operations) =>
                                    action.mutate({
                                        name: 'grants',
                                        fields: { accountId, operations }
                                    })
                                }
                            />
                            <small>
                                Changes apply to all devices. Manage provider consent separately.
                            </small>
                        </>
                    )}
                    {provider === 'google' && !connected && (
                        <button
                            className="soft"
                            disabled={busy}
                            onClick={() => {
                                setOperations([]);
                                setMode('gws');
                            }}
                        >
                            Use Google Workspace CLI
                        </button>
                    )}
                    {!account.registered ? (
                        <Setup provider={provider} redirect={redirect} />
                    ) : (
                        <button
                            className={connected ? 'soft' : 'solid'}
                            disabled={busy}
                            onClick={() => {
                                setOperations(account.operations);
                                setMode('connect');
                            }}
                        >
                            {connected ? 'Reconnect' : 'Connect'} {name}
                        </button>
                    )}
                    {connected && (
                        <div className="between wrap">
                            <button
                                className="soft"
                                disabled={busy || !account.operations.length}
                                onClick={() => action.mutate({ name: 'check' })}
                            >
                                {action.isPending ? 'Updating…' : 'Check access'}
                            </button>
                            <button
                                className="danger"
                                disabled={busy}
                                onClick={() => setMode('disconnect')}
                            >
                                Disconnect
                            </button>
                        </div>
                    )}
                </>
            )}
        </section>
    );
}

export function AccountManager() {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const query = useQuery({
        queryKey: ['accounts'],
        queryFn: ({ signal }) => api.request<Status>('accounts/status', 'GET', undefined, signal),
        enabled: online,
        refetchInterval: (query) =>
            query.state.data?.accounts.some(
                (account) => account.pending && account.pending.stage !== 'failed'
            )
                ? 2000
                : false
    });
    const previous = useRef<string>(undefined);
    const revision = query.data?.accounts
        .map((account) => `${account.accountId}:${account.checkedAt}`)
        .join('|');
    useEffect(() => {
        if (previous.current && previous.current !== revision) {
            void cache.invalidateQueries({ queryKey: ['calendar'] });
            void cache.invalidateQueries({ queryKey: ['settings'] });
        }
        previous.current = revision;
    }, [cache, revision]);
    return (
        <>
            <p>
                Choose what TARS can read. Sign in only on the provider’s website. Never share a
                password or sign-in link.
            </p>
            {!online ? (
                <p role="status">Reconnect to manage accounts.</p>
            ) : query.isPending ? (
                <p role="status">Checking accounts…</p>
            ) : query.isSuccess && !query.data.accounts.length ? (
                <p className="ghost" role="status">
                    No account providers available on this host.
                </p>
            ) : (
                <Loading query={query} />
            )}
            {query.data?.accounts.map((account) => (
                <AccountPanel
                    key={account.accountId ?? account.provider}
                    account={account}
                    redirect={query.data?.redirectUri}
                />
            ))}
            <button
                className="soft"
                disabled={!online || query.isFetching}
                onClick={() => void query.refetch()}
            >
                {query.isFetching ? 'Refreshing…' : 'Refresh accounts'}
            </button>
        </>
    );
}
