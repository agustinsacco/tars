import { useId } from 'react';

export const descriptionLimit = 500;

// Saved presets are identified by their exact description, independent of menu order.
const relayLines = {
    tone: 'Keep the tone warm and reassuring, even on short replies.',
    pitch: 'Use a low, resonant speaking register without vocal fry.',
    delivery: 'Deliver dry humor with an understated, wry inflection, as if stating a fact.',
    pace: 'Keep a measured rhythm, with a short beat before an aside.',
    accent: 'Speak with a General American accent and clear final R sounds.',
    texture:
        'Give the voice a subtle machine-like precision, with clean consonants and little breath noise.'
};

export const relay = {
    name: 'Relay',
    tone: 'Low · wry',
    instructions: Object.values(relayLines).join('\n'),
    seed: 614
};

type Choice = [label: string, line: string];
const english: Choice[] = [
    ['American', relayLines.accent],
    ['British', 'Use a contemporary southern British English accent with soft final R sounds.'],
    ['Australian', 'Use a general Australian English accent with relaxed vowels.'],
    ['Irish', 'Use an Irish English accent with a gentle lilt and clear R sounds.'],
    ['Scottish', 'Use a Scottish English accent with short vowels and a light tapped R.'],
    ['Indian', 'Use an Indian English accent with an even, syllable-timed rhythm.']
];
const spanish: Choice[] = [
    ['Mexican', 'Use a central Mexican Spanish accent with clear consonants.'],
    [
        'Castilian',
        'Use a Castilian Spanish accent from Madrid, distinguishing Z and soft C from S.'
    ],
    ['Rioplatense', 'Use a Rioplatense Spanish accent with a soft sh sound for Y and LL.'],
    ['Colombian', 'Use a Bogotá Spanish accent with crisp vowels and clear final S sounds.'],
    ['Caribbean', 'Use a Caribbean Spanish accent with lightly aspirated final S sounds.'],
    ['Chilean', 'Use a Chilean Spanish accent with linked vowels and softened final S sounds.']
];

const directions: { name: string; hint: string; options: Choice[] }[] = [
    {
        name: 'Tone',
        hint: 'How the voice feels',
        options: [
            ['Warm', relayLines.tone],
            ['Cool', 'Sound cool and composed, with a little distance.'],
            ['Bright', 'Bring a smile to the vowels and a bright, open tone.'],
            ['Neutral', 'Keep the tone neutral, without suggesting approval or surprise.'],
            ['Solemn', 'Sound serious and reflective, with a quiet sense of gravity.'],
            ['Curious', 'Sound curious and engaged, lifting the voice on new ideas.']
        ]
    },
    {
        name: 'Pitch',
        hint: 'How high or low',
        options: [
            ['Very low', 'Speak near the bottom of the vocal range with deep chest resonance.'],
            ['Low', relayLines.pitch],
            ['Mid', 'Stay in a comfortable middle register with gentle pitch changes.'],
            ['High', 'Speak in a higher register with a light, clear ring.'],
            ['Very high', 'Use a very high, light head register without straining.']
        ]
    },
    {
        name: 'Delivery',
        hint: 'Phrasing and emphasis',
        options: [
            ['Wry', relayLines.delivery],
            ['Direct', 'Be matter-of-fact, stressing key words and ending sentences firmly.'],
            ['Playful', 'Vary the melody playfully, with small lifts on surprising words.'],
            ['Gentle', 'Soften each onset and let the ends of sentences trail off gently.'],
            ['Deadpan', 'Use a flat, deadpan delivery with almost no change in emphasis.'],
            ['Casual', 'Speak as if talking to a friend, linking words naturally.'],
            ['Storyteller', 'Build anticipation before key words, then let each idea resolve.'],
            ['Newsreader', 'Emphasize facts and names with the crisp phrasing of a newsreader.']
        ]
    },
    {
        name: 'Pace',
        hint: 'Speed and pauses',
        options: [
            ['Measured', relayLines.pace],
            [
                'Unhurried',
                'Stretch the vowels slightly and leave generous pauses between thoughts.'
            ],
            ['Steady', 'Use an even conversational tempo with regular pauses.'],
            ['Brisk', 'Move briskly between phrases, keeping every syllable clear.'],
            ['Rapid', 'Speak quickly in short bursts with minimal pauses.']
        ]
    },
    {
        name: 'Accent',
        hint: 'English or Spanish pronunciation',
        options: [...english, ...spanish]
    },
    {
        name: 'Texture',
        hint: 'Breath and clarity',
        options: [
            ['Mechanical', relayLines.texture],
            ['Airy', 'Let a little breath through for a soft, airy texture.'],
            ['Grainy', 'Add a subtle grain to the voice, like a quiet rasp.'],
            ['Smooth', 'Use a smooth, clear sound with no audible rasp.'],
            ['Velvety', 'Round the vowels with a rich, velvety resonance.'],
            ['Crisp', 'Give consonants a crisp edge and vowels a focused ring.']
        ]
    }
];

export function StudioDesign({
    instructions,
    edit,
    disabled
}: {
    instructions: string;
    edit: (instructions: string) => void;
    disabled: boolean;
}) {
    const id = useId();
    // Only replace complete generated lines, never free-form prose.
    const lines = instructions ? instructions.split('\n') : [];
    return (
        <div
            className="studio-design"
            role="group"
            aria-label="Voice directions"
            aria-describedby={`${id}-hint`}
        >
            <small id={`${id}-hint`}>
                Each choice updates the description. Choose “As written” to remove a suggestion.
            </small>
            {directions.map(({ name, hint, options }) => {
                const index = lines.findIndex((line) => options.some(([, text]) => text === line));
                function revise(text: string) {
                    const next = lines.slice();
                    if (index === -1) next.push(text);
                    else if (text) next[index] = text;
                    else next.splice(index, 1);
                    return next.join('\n');
                }
                function option([label, text]: Choice) {
                    return (
                        <option
                            key={label}
                            value={text}
                            disabled={revise(text).length > descriptionLimit}
                        >
                            {label}
                        </option>
                    );
                }
                return (
                    <label className="field" key={name}>
                        {name}
                        <select
                            aria-label={name}
                            aria-describedby={`${id}-${name}`}
                            value={lines[index] ?? ''}
                            disabled={disabled}
                            onChange={(event) => edit(revise(event.target.value))}
                        >
                            <option value="">As written</option>
                            {name === 'Accent' ? (
                                <>
                                    <optgroup label="English">{english.map(option)}</optgroup>
                                    <optgroup label="Spanish">{spanish.map(option)}</optgroup>
                                </>
                            ) : (
                                options.map(option)
                            )}
                        </select>
                        <small id={`${id}-${name}`}>{hint}</small>
                    </label>
                );
            })}
        </div>
    );
}
