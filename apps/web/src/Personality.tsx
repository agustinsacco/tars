import { useState } from 'react';
import {
    traitCommand,
    reviewStyle,
    companionStyle,
    traitKeys,
    type Personality,
    type Trait
} from '../../../src/companion/personality';
import { useConnection, useWrite } from './api';
import { Problem } from './ui';
import './Personality.css';

const ends: Record<Trait, [string, string]> = {
    humor: ['Serious', 'Witty'],
    sarcasm: ['Literal', 'Deadpan'],
    directness: ['Tactful', 'Blunt'],
    warmth: ['Reserved', 'Familiar'],
    formality: ['Casual', 'Formal'],
    verbosity: ['Brief', 'In depth'],
    initiative: ['Wait for me', 'Suggest next steps']
};
export function PersonalityControls({
    values,
    change
}: {
    values: Personality;
    change: (p: Personality) => void;
}) {
    return (
        <div className="stack traits">
            <div className="between wrap">
                <div className="eyebrow">Personality · Voice + text</div>
                <button
                    type="button"
                    className="chip"
                    onClick={() => change({ ...companionStyle })}
                >
                    Use TARS defaults
                </button>
            </div>
            <div className="cell">
                {traitKeys.map((k) => {
                    const paused = k === 'sarcasm' && !values.humor;
                    const label = k[0].toUpperCase() + k.slice(1);
                    return (
                        <label key={k} className="trait">
                            <span className="between">
                                <b>{label}</b>
                                <span className="mono">{paused ? 'Paused' : values[k] + '%'}</span>
                            </span>
                            <input
                                aria-label={label}
                                type="range"
                                min="0"
                                max="100"
                                disabled={paused}
                                value={values[k]}
                                aria-valuetext={
                                    paused ? 'Paused while humor is off' : `${values[k]} percent`
                                }
                                aria-describedby={`trait-${k}-range`}
                                onChange={(e) => change({ ...values, [k]: e.target.valueAsNumber })}
                            />
                            <small className="between" id={`trait-${k}-range`}>
                                <span>{ends[k][0]}</span>
                                <span>{ends[k][1]}</span>
                            </small>
                        </label>
                    );
                })}
            </div>
            <small>
                Try “TARS, set humor to 75%”. Typed changes apply immediately. Confirm spoken
                changes on screen. Setting humor to zero pauses sarcasm. These preferences guide
                reply style, not permissions.
            </small>
        </div>
    );
}

// Recognition is not authorization. Offer a narrow patch only for an exact
// transcript and its matching completed host response. Never use generated args.
export function VoiceStyleReview({ text, reply }: { text: string; reply: string }) {
    const command = traitCommand(text);
    const { online } = useConnection();
    const [saved, setSaved] = useState(false);
    const save = useWrite('settings', () => setSaved(true));
    if (!command || reviewStyle(command) !== reply) return null;
    const { key, value } = command;
    if (saved)
        return (
            <span role="status">
                Saved {key} at {value}% for voice and text.
            </span>
        );
    return (
        <>
            <button
                className="solid"
                disabled={!online || save.isPending}
                onClick={() =>
                    save.mutate({ method: 'PATCH', body: { personality: { [key]: value } } })
                }
            >
                {save.isPending ? 'Applying…' : `Apply ${key} · ${value}% on all devices`}
            </button>
            <Problem error={save.error} />
        </>
    );
}
