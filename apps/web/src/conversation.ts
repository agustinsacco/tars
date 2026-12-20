import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    ApiError,
    mobile,
    resource,
    useConnection,
    useSnapshot,
    type Message,
    type Turn
} from './api';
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
export function useConversation(privateMode: boolean, prefs: AudioPrefs, openChat: () => void) {
    const { api, online } = useConnection(),
        cache = useQueryClient();
    const [draft, setDraft] = useState(''),
        [error, setError] = useState<Error | null>(null);
    const [ephemeral, setEphemeral] = useState<Message[]>([]);
    // An admitted turn may not yet be in the host's history projection.
    const [recent, setRecent] = useState<Message[]>([]);
    const previousIds = useRef(new Set<string>());
    const [stage, setStage] = useState<Stage>();
    const [id, setId] = useState(pendingId),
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
    const history = useSnapshot('history', 15000, !privateMode);
    const saved = history.data?.messages || [];
    const messages = privateMode
        ? ephemeral
        : [
              ...saved,
              ...recent.filter(
                  (m) =>
                      !saved.some(
                          (s) =>
                              !previousIds.current.has(s.id) &&
                              s.role === m.role &&
                              s.text === m.text
                      )
              )
          ];
    const status = useQuery({
        queryKey: ['turns', id],
        enabled: !!id && online && !sending,
        queryFn: ({ signal }) =>
            api.request<Turn>(resource('turns', id!), 'GET', undefined, signal),
        refetchInterval: (q) =>
            q.state.error
                ? false
                : stage?.phase === 'checking' && q.state.dataUpdateCount < 40
                  ? 125
                  : 900,
        gcTime: 0
    });
    const cancel = useMutation({
        mutationFn: () => api.request(`${resource('turns', id!)}/cancel`, 'POST', {}),
        onSuccess: () => status.refetch()
    });
    const clear = useCallback(() => {
        remember();
        setId(null);
        busy.current = false;
        submission.current = '';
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
        if (status.error instanceof ApiError && [404, 410].includes(status.error.status)) {
            const missing = submission.current;
            setDraft((current) => current || missing);
            setError(
                status.error.status === 410
                    ? status.error
                    : Error('This turn could not be found. Check history before sending again.')
            );
            clear();
            stopMedia();
            return;
        }
        if (!turn || turn.id !== id || turn.state === 'queued' || turn.state === 'running') return;
        clear();
        if (!privateMode) {
            void cache.invalidateQueries({ queryKey: ['history'] });
            void cache.invalidateQueries({ queryKey: ['inbox'] });
            void cache.invalidateQueries({ queryKey: ['calendar'] });
            void cache.invalidateQueries({ queryKey: ['settings'] });
        }
        if (turn.state === 'done') {
            (privateMode ? setEphemeral : setRecent)((prev) => [
                ...prev,
                { role: 'assistant', text: turn.text, id, at: new Date().toISOString() }
            ]);
            if (turn.text && online) void voice.answer(turn.text);
            else stopMedia();
        } else {
            stopMedia();
            setError(
                Error(turn.state === 'cancelled' ? 'Turn cancelled.' : turn.text || 'Turn failed.')
            );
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
        text = text.trim();
        if (!text || busy.current) return;
        if (!online || !navigator.onLine) {
            setDraft(text);
            stopMedia();
            return;
        }
        const turnId = crypto.randomUUID();
        if (!privateMode) {
            remember(turnId);
            previousIds.current = new Set(saved.map((s) => s.id));
            setRecent([]);
        }
        busy.current = true;
        submission.current = text;
        setId(turnId);
        setSending(true);
        setError(null);
        cancel.reset();
        setDraft('');
        openChat();
        if (!spoken) stopMedia();
        try {
            await api.request('turns', 'POST', {
                id: turnId,
                text,
                private: privateMode,
                ...(spoken && {
                    voice: {
                        transcript: text,
                        instructions:
                            'Reply briefly for speech. Ask a short question if the request is ambiguous.'
                    }
                })
            });
            (privateMode ? setEphemeral : setRecent)((prev) => [
                ...prev,
                { role: 'user', text, id: turnId + ':user', at: new Date().toISOString() }
            ]);
            if (!privateMode) void cache.invalidateQueries({ queryKey: ['history'] });
        } catch (e) {
            // Ambiguous network admission is reconciled by id, never blindly replayed.
            if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
                clear();
                setError(e);
                setDraft(text);
                stopMedia();
            }
        } finally {
            setSending(false);
        }
    }
    const handleTranscript = useRef<(text: string, dictate: boolean) => void>(() => {});
    handleTranscript.current = (text, dictate) => {
        if (dictate || busy.current) {
            setDraft((value) => [value, text].filter(Boolean).join(' '));
            openChat();
        } else void send(text, true);
    };
    function switchScope() {
        stopMedia();
        setEphemeral([]);
        setRecent([]);
        setDraft('');
        setError(null);
    }
    const state = id ? (sending ? 'Sending' : status.data?.state || 'Checking') : null;
    return {
        draft,
        setDraft,
        error,
        messages,
        stage,
        voice,
        history,
        state,
        id,
        status,
        cancel,
        send,
        switchScope,
        stopMedia,
        sending
    };
}
export type Conversation = ReturnType<typeof useConversation>;
