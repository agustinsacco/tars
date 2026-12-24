import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useConnection } from './api';
import { applyChanges, followTurns, isOpen, type Cursor, type LiveTurn } from './turnFeed';

const NONE: LiveTurn[] = [];

export interface LiveTurns {
    turns: LiveTurn[];
    /** False on an older host, while reconnecting and while the page is hidden. */
    connected: boolean;
}

/** Every shared turn as it happens, from the app, voice, Discord, the relay and approvals. */
export function useLiveTurns(active: boolean): LiveTurns {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const [turns, setTurns] = useState<LiveTurn[]>([]);
    const [connected, setConnected] = useState(false);
    const cursor = useRef<Cursor>({ after: 0 });
    useEffect(() => {
        if (!active || !online) return;
        let controller: AbortController | undefined;
        const refresh = (...keys: string[]) =>
            keys.forEach((key) => void cache.invalidateQueries({ queryKey: [key] }));
        function start() {
            if (controller || document.hidden) return;
            const { signal } = (controller = new AbortController());
            void followTurns(
                (body) => api.request('events', 'POST', body, signal),
                cursor.current,
                {
                    changes: (changes, first) => {
                        setConnected(true);
                        setTurns((current) => applyChanges(current, changes));
                        if (first) return;
                        // A finished turn is already saved. It may also have changed other views.
                        if (changes.turns.some((turn) => !isOpen(turn)))
                            refresh('history', 'inbox', 'calendar', 'settings');
                        else if (changes.reset) refresh('history');
                    },
                    trouble: (failures) => {
                        setConnected(false);
                        // One dropped wait is normal when a phone changes networks. An ordinary
                        // read reports the host as offline if it really is.
                        if (failures === 2) refresh('history');
                    }
                },
                signal
            );
        }
        function stop() {
            controller?.abort();
            controller = undefined;
            setConnected(false);
        }
        const visibility = () => (document.hidden ? stop() : start());
        // Android pauses requests until it has checked the host again.
        const resume = () => {
            stop();
            start();
        };
        start();
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('tars:resume', resume);
        return () => {
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('tars:resume', resume);
            stop();
        };
    }, [api, online, active, cache]);
    return { turns: active ? turns : NONE, connected };
}
