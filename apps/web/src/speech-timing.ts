import { useEffect, useRef, useState } from 'react';
import type { Stage } from './voice';

import { useConnection } from './api';
// Device measurements from audio state transitions. Never retain audio,
// transcripts, device identifiers, wall clock times or private measurements.
interface Sample {
    transcribing: number;
    checking?: number;
    preparing?: number;
}
export function useSpeechTiming(
    stage: Stage | undefined,
    privateMode: boolean,
    turnId?: string | null
) {
    const { api } = useConnection();
    const pending = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (privateMode) pending.current = undefined;
        else if (turnId && stage?.mode === 'dialogue' && stage.phase === 'checking')
            pending.current = turnId;
    }, [turnId, privateMode, stage?.mode, stage?.phase]);
    const sample = useRef<Sample | undefined>(undefined);
    const [last, setLast] = useState<{
        recognition: number;
        reply: number;
        playback: number;
        total: number;
    }>();
    const phase = stage?.phase;
    const mode = stage?.mode;
    useEffect(() => {
        if (privateMode || mode !== 'dialogue') {
            sample.current = undefined;
            if (privateMode) setLast(undefined);
            return;
        }
        const now = performance.now();
        const s = sample.current;
        if (phase === 'transcribing') {
            pending.current = undefined;
            sample.current = { transcribing: now };
            setLast(undefined);
        } else if (phase === 'checking' && s) s.checking = now;
        else if (phase === 'preparing' && s?.checking !== undefined) s.preparing = now;
        else if (phase === 'speaking' && s?.checking !== undefined && s.preparing !== undefined) {
            const id = pending.current;
            pending.current = undefined;
            if (id) {
                for (const [event, ms] of [
                    ['transcription', s.checking - s.transcribing],
                    ['reply', s.preparing - s.checking],
                    ['speech', now - s.preparing]
                ] as const) {
                    void api
                        .request('diagnostics', 'POST', { id, event, ms: Math.round(ms) })
                        .catch(() => undefined);
                }
            }
            setLast({
                recognition: s.checking - s.transcribing,
                reply: s.preparing - s.checking,
                playback: now - s.preparing,
                total: now - s.transcribing
            });
            sample.current = undefined;
        } else sample.current = undefined;
    }, [mode, phase, privateMode, api]);
    return privateMode ? undefined : last;
}
