import { useEffect, useRef, useState } from 'react';
import type { Stage } from './voice';

// Device-local estimates from audio state transitions. Never retain audio,
// transcripts, device identifiers, wall clock times or private measurements.
interface Sample {
    transcribing: number;
    checking?: number;
    preparing?: number;
}
export function useSpeechTiming(stage: Stage | undefined, privateMode: boolean) {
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
            sample.current = { transcribing: now };
            setLast(undefined);
        } else if (phase === 'checking' && s) s.checking = now;
        else if (phase === 'preparing' && s?.checking !== undefined) s.preparing = now;
        else if (phase === 'speaking' && s?.checking !== undefined && s.preparing !== undefined) {
            setLast({
                recognition: s.checking - s.transcribing,
                reply: s.preparing - s.checking,
                playback: now - s.preparing,
                total: now - s.transcribing
            });
            sample.current = undefined;
        } else sample.current = undefined;
    }, [mode, phase, privateMode]);
    return privateMode ? undefined : last;
}
