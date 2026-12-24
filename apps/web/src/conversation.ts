import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    ApiError,
    mobile,
    resource,
    useConnection,
    useSnapshot,
    type Attachment,
    type Message,
    type Turn
} from './api';
import { useLiveTurns } from './live';
import type { WithProvenance } from './ReplyDetails';
import { withLiveTurns } from './turnFeed';
import { readWorkspace, type Workspace } from './workspace';
import { Voice, type AudioPrefs, type Stage } from './voice';

function pendingId() {
    try {
        return mobile ? null : sessionStorage.getItem('tars.pending');
    } catch {
        return null;
    }
}
function remember(id?: string) {
    if (mobile) return;
    try {
        if (id) sessionStorage.setItem('tars.pending', id);
        else sessionStorage.removeItem('tars.pending');
    } catch {
        /* In-memory tab */
    }
}
export function useConversation(
    privateMode: boolean,
    prefs: AudioPrefs,
    openChat: () => void,
    workspace: Workspace
) {
    const { api, online, deviceId, trusted } = useConnection(),
        cache = useQueryClient();
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    const submittedFiles = useRef<Attachment[]>([]);
    const [draft, setDraft] = useState(workspace.draft),
        [error, setError] = useState<Error | null>(null);
    const [ephemeral, setEphemeral] = useState<Message[]>([]);
    // An admitted turn may not yet be in the host's history projection.
    const [recent, setRecent] = useState<Message[]>([]);
    const [metrics, setMetrics] = useState<Turn['metrics']>();
    const [stage, setStage] = useState<Stage>();
    const [id, setId] = useState(() => workspace.pending ?? pendingId()),
        [sending, setSending] = useState(false);
    const submission = useRef(''),
        busy = useRef(!!id);
    const [voice] = useState(
        () =>
            new Voice(
                api,
                setStage,
                (text, dictate) => handleTranscript.current(text, dictate),
                prefs
            )
    );
    voice.prefs = prefs;
    const live = useLiveTurns(!privateMode);
    // Live updates refresh history when a turn ends. Polling covers a host or network without them.
    const history = useSnapshot('history', live.connected ? 60000 : 15000, !privateMode);
    const saved = history.data?.messages;
    const messages = useMemo(
        () =>
            privateMode
                ? ephemeral
                : withLiveTurns(saved ?? [], history.isPending ? [] : live.turns, recent),
        [privateMode, ephemeral, saved, history.isPending, live.turns, recent]
    );
    const status = useQuery({
        queryKey: ['turns', id],
        enabled: !!id && online && !sending,
        queryFn: ({ signal }) =>
            api.request<Turn & WithProvenance>(resource('turns', id!), 'GET', undefined, signal),
        refetchInterval: (q) =>
            q.state.error
                ? false
                : q.state.dataUpdateCount < 40
                  ? stage?.phase === 'checking'
                      ? 125
                      : 200
                  : 700,
        gcTime: 0
    });
    const cancel = useMutation({
        onMutate: () => {
            // A host reply can race the cancel receipt. Never speak it or re-arm the mic.
            if (voice.active?.phase === 'checking') voice.end();
        },
        mutationFn: () => api.request(`${resource('turns', id!)}/cancel`, 'POST', {}),
        onSuccess: () => status.refetch()
    });
    const clear = useCallback(() => {
        remember();
        setId(null);
        busy.current = false;
        submission.current = '';
        submittedFiles.current = [];
    }, []);
    const stopMedia = useCallback(() => {
        if (voice.active) voice.end();
    }, [voice]);
    useEffect(() => {
        const hide = () => {
            if (document.hidden) stopMedia();
        };
        document.addEventListener('visibilitychange', hide);
        window.addEventListener('pagehide', stopMedia);
        window.addEventListener('offline', stopMedia);
        window.addEventListener('tars:interrupt', stopMedia);
        return () => {
            document.removeEventListener('visibilitychange', hide);
            window.removeEventListener('pagehide', stopMedia);
            window.removeEventListener('offline', stopMedia);
            window.removeEventListener('tars:interrupt', stopMedia);
            stopMedia();
        };
    }, [stopMedia]);
    useEffect(() => {
        if (!online) stopMedia();
    }, [online, stopMedia]);
    useEffect(() => {
        if (!id || sending || !busy.current) return;
        const turn = status.data;
        if (status.error) stopMedia();
        if (status.error instanceof ApiError && [404, 410].includes(status.error.status)) {
            const missing = submission.current;
            setDraft((current) => current || missing);
            const files = submittedFiles.current;
            if (files.length) setAttachments((current) => (current.length ? current : files));
            setError(
                status.error.status === 410
                    ? status.error
                    : Error('This turn could not be found. Check history before sending again.')
            );
            clear();
            return;
        }
        if (!turn || turn.id !== id || turn.state === 'queued' || turn.state === 'running') return;
        const provenance = !privateMode && !submittedFiles.current.length && turn.provenance;
        clear();
        if (turn.state === 'done') {
            if (!privateMode && turn.metrics) setMetrics(turn.metrics);
            (privateMode ? setEphemeral : setRecent)((prev) => [
                ...prev,
                {
                    role: 'assistant',
                    text: turn.text,
                    id: id + '.assistant',
                    at: new Date().toISOString(),
                    ...(provenance && { provenance }),
                    ...(!privateMode && turn.tools?.length && { tools: turn.tools })
                }
            ]);
            if (turn.text && online) void voice.answer(turn.text);
            else stopMedia();
        } else {
            stopMedia();
            setError(
                Error(turn.state === 'cancelled' ? 'Turn cancelled.' : turn.text || 'Turn failed.')
            );
        }
        // Send the speech request before background reads occupy all four Android workers.
        if (!privateMode) {
            void cache.invalidateQueries({ queryKey: ['history'] });
            void cache.invalidateQueries({ queryKey: ['inbox'] });
            void cache.invalidateQueries({ queryKey: ['calendar'] });
            void cache.invalidateQueries({ queryKey: ['settings'] });
        }
    }, [
        status.data,
        status.error,
        privateMode,
        sending,
        id,
        online,
        cache,
        voice,
        clear,
        stopMedia
    ]);
    async function send(text: string, spoken = false) {
        const files = spoken ? [] : attachments;
        text = text.trim() || (files.length ? 'Please review the attached files.' : '');
        if (!text || busy.current) return;
        if (!online || !navigator.onLine) {
            setDraft(text);
            stopMedia();
            return;
        }
        const turnId = crypto.randomUUID();
        if (!privateMode) {
            remember(turnId);
            setRecent([]);
        }
        busy.current = true;
        submission.current = text;
        submittedFiles.current = files;
        setId(turnId);
        setSending(true);
        setError(null);
        cancel.reset();
        if (!spoken) {
            setDraft('');
            setAttachments([]);
        }
        openChat();
        if (!spoken) stopMedia();
        try {
            await api.request('turns', 'POST', {
                id: turnId,
                text,
                private: privateMode,
                ...(files.length && { attachments: files }),
                ...(spoken && {
                    voice: {
                        transcript: text,
                        // Core already has the stable speech directive. Reserve this
                        // field for per-request advice from a conversational frontend.
                        instructions: ''
                    }
                })
            });
            (privateMode ? setEphemeral : setRecent)((prev) => [
                ...prev,
                {
                    role: 'user',
                    text,
                    id: turnId + '.user',
                    at: new Date().toISOString(),
                    ...(files.length && { files: files.map(({ name, mime }) => ({ name, mime })) })
                }
            ]);
            if (!privateMode) void cache.invalidateQueries({ queryKey: ['history'] });
        } catch (e) {
            // Ambiguous network admission is reconciled by id, never blindly replayed.
            // Reconciliation may still find a result, but must not restart a failed session.
            stopMedia();
            if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
                clear();
                setError(e);
                if (!spoken) {
                    setDraft((current) => current || text);
                    setAttachments((current) => (current.length ? current : files));
                }
            }
        } finally {
            setSending(false);
        }
    }
    const handleTranscript = useRef<(text: string, dictate: boolean) => void>(() => {});
    handleTranscript.current = (text, dictate) => {
        if (dictate || busy.current) {
            if (!dictate) stopMedia();
            setDraft((value) => [value, text].filter(Boolean).join(' '));
            openChat();
        } else void send(text, true);
    };
    function switchScope() {
        stopMedia();
        setEphemeral([]);
        setRecent([]);
        setAttachments([]);
        setDraft(privateMode ? readWorkspace(deviceId, trusted).draft : '');
        setError(null);
    }
    const state = id ? (sending ? 'Sending' : status.data?.state || 'Checking') : null;
    return {
        draft,
        setDraft,
        attachments,
        setAttachments,
        error,
        messages,
        live,
        stage,
        voice,
        history,
        state,
        id,
        status,
        metrics: privateMode ? undefined : metrics,
        cancel,
        send,
        switchScope,
        stopMedia,
        sending
    };
}
export type Conversation = ReturnType<typeof useConversation>;
