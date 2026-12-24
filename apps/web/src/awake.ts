import { useEffect } from 'react';

/** Keeps the screen on while voice is live. The Android app does the same itself. */
export function useAwake(active: boolean) {
    useEffect(() => {
        if (!active) return;
        let lock: WakeLockSentinel | undefined;
        let ended = false;
        void (async () => {
            try {
                const held = await navigator.wakeLock?.request('screen');
                if (ended) await held?.release();
                else lock = held;
            } catch {
                // A low battery or an old browser can refuse. Voice still works.
            }
        })();
        return () => {
            ended = true;
            void lock?.release().catch(() => {});
        };
    }, [active]);
}
