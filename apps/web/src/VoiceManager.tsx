import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection } from './api';
import { Loading, Problem, Row } from './ui';

type Action = 'setup' | 'start' | 'stop' | 'restart' | 'test';
interface SpeechStatus {
    service: 'none' | 'managed' | 'external' | 'manual' | 'unavailable';
    autostart: boolean;
    running: boolean;
    ready: boolean;
    busy: boolean;
    message: string;
    failed: boolean;
}

export function VoiceManager() {
    const { api, online } = useConnection(),
        cache = useQueryClient(),
        [consent, setConsent] = useState(false);
    const queryKey = ['speech'];
    const query = useQuery({
        queryKey,
        queryFn: ({ signal }) =>
            api.request<SpeechStatus>('speech/status', 'GET', undefined, signal),
        enabled: online,
        refetchInterval: (q) => (q.state.data?.busy ? 2000 : 30000)
    });
    const change = useMutation({
        onMutate: () => cache.cancelQueries({ queryKey }),
        mutationFn: (action: Action) => {
            if (!online || !navigator.onLine) throw Error('Reconnect before making changes.');
            if (action === 'setup' && !consent) throw Error('Approve the download first.');
            return api.request<SpeechStatus>(
                `speech/${action}`,
                'POST',
                action === 'setup' ? { consent: true } : {}
            );
        },
        onSuccess: (status) => {
            setConsent(false);
            cache.setQueryData(queryKey, status);
        }
    });
    const status = query.data;
    const busy = !online || change.isPending || status?.busy || !!query.error;
    const controllable = status?.service === 'managed' || status?.service === 'external';
    return (
        <>
            <div className="eyebrow label">Local speech · All devices</div>
            <Loading query={query} />
            {status && (
                <>
                    <div className="cell">
                        <Row
                            icon="host"
                            title={
                                status.ready
                                    ? 'Ready to talk'
                                    : status.running
                                      ? 'Speech not ready'
                                      : status.service === 'none'
                                        ? 'Speech not installed'
                                        : status.service === 'unavailable'
                                          ? 'Speech unavailable'
                                          : 'Speech stopped'
                            }
                            detail={
                                controllable
                                    ? `${status.service === 'managed' ? 'Whisper + Piper' : 'External service'} · Auto-start ${status.autostart ? 'on' : 'off'}`
                                    : status.service === 'manual'
                                      ? 'Managed on the host'
                                      : 'Type to chat anytime'
                            }
                            signal={status.ready}
                        />
                        {controllable && (
                            <>
                                <Row
                                    icon={status.running ? 'stop' : 'wave'}
                                    title={status.running ? 'Stop speech' : 'Start speech'}
                                    disabled={busy}
                                    onClick={() => change.mutate(status.running ? 'stop' : 'start')}
                                />
                                {status.running && (
                                    <Row
                                        icon="refresh"
                                        title="Restart speech"
                                        disabled={busy}
                                        onClick={() => change.mutate('restart')}
                                    />
                                )}
                            </>
                        )}
                        {status.ready && (
                            <Row
                                icon="pulse"
                                title="Test speech"
                                detail="Synthetic phrase · No microphone"
                                disabled={busy}
                                onClick={() => change.mutate('test')}
                            />
                        )}
                    </div>
                    {status.service === 'external' && (
                        <p>
                            These controls leave the existing service and its auto-start setting
                            intact.
                        </p>
                    )}
                    {status.service === 'managed' && (
                        <p>Starting enables speech at user login. Stopping turns auto-start off.</p>
                    )}
                    {status.message && (
                        <div
                            className={status.failed ? 'notice' : 'sub'}
                            role={status.failed ? 'alert' : 'status'}
                        >
                            {status.message}
                        </div>
                    )}
                    {status.service === 'none' && !status.busy && (
                        <>
                            <p>
                                Install multilingual Whisper small and Piper Lessac (US English) on
                                your Linux host. Allow 2 GB free. This enables speech at user login.
                                Audio stays on your host for speech processing.
                            </p>
                            <p>
                                Piper runtime: GPL-3.0. Review the{' '}
                                <a
                                    href="https://huggingface.co/rhasspy/piper-voices/blob/c6f97394e50f7b497d4c739188a49a0f1b532767/en/en_US/lessac/medium/MODEL_CARD"
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    voice terms
                                </a>
                                .
                            </p>
                            <div className="cell">
                                <Row
                                    icon="shield"
                                    title="Allow verified downloads"
                                    detail="Python packages from PyPI and models from Hugging Face"
                                    checked={consent}
                                    disabled={busy}
                                    onClick={() => setConsent(!consent)}
                                />
                            </div>
                            <button
                                type="button"
                                className="solid"
                                disabled={busy || !consent}
                                onClick={() => change.mutate('setup')}
                            >
                                Install and start speech
                            </button>
                        </>
                    )}
                    <button
                        type="button"
                        className="soft"
                        disabled={!online || query.isFetching || change.isPending}
                        onClick={() => void query.refetch()}
                    >
                        Refresh speech status
                    </button>
                </>
            )}
            <Problem error={change.error} />
        </>
    );
}
