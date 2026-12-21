const directions = [
    {
        name: 'Tone',
        options: [
            ['Warm', 'Keep the tone warm and reassuring, even on short replies.'],
            ['Cool', 'Sound cool and composed, with a little distance.'],
            ['Bright', 'Bring a smile to the vowels and a bright, open tone.']
        ]
    },
    {
        name: 'Pitch',
        options: [
            ['Low', 'Use a low, resonant speaking register without vocal fry.'],
            ['Mid', 'Stay in a comfortable middle register with gentle pitch changes.'],
            ['High', 'Speak in a higher register with a light, clear ring.']
        ]
    },
    {
        name: 'Delivery',
        options: [
            ['Wry', 'Deliver dry humor with an understated, wry inflection, as if stating a fact.'],
            ['Direct', 'Be matter-of-fact, stressing key words and ending sentences firmly.'],
            ['Playful', 'Vary the melody playfully, with small lifts on surprising words.'],
            ['Gentle', 'Soften each onset and let the ends of sentences trail off gently.']
        ]
    },
    {
        name: 'Pace',
        options: [
            ['Measured', 'Keep a measured rhythm, with a short beat before an aside.'],
            [
                'Unhurried',
                'Stretch the vowels slightly and leave generous pauses between thoughts.'
            ],
            ['Brisk', 'Move briskly between phrases, keeping every syllable clear.']
        ]
    },
    {
        name: 'Accent',
        options: [
            ['American', 'Speak with a General American accent and clear final R sounds.'],
            [
                'British',
                'Use a contemporary southern British English accent with soft final R sounds.'
            ],
            ['Australian', 'Use a general Australian English accent with relaxed vowels.']
        ]
    },
    {
        name: 'Texture',
        options: [
            [
                'Mechanical',
                'Give the voice a subtle machine-like precision, with clean consonants and little breath noise.'
            ],
            ['Airy', 'Let a little breath through for a soft, airy texture.'],
            ['Grainy', 'Add a subtle grain to the voice, like a quiet rasp.']
        ]
    }
];

export const relay = {
    name: 'Relay',
    tone: 'Low · wry',
    instructions: directions.map(({ options }) => options[0][1]).join('\n'),
    seed: 614
};

export function StudioDesign({
    instructions,
    edit,
    disabled
}: {
    instructions: string;
    edit: (instructions: string) => void;
    disabled: boolean;
}) {
    // The description is the recipe. Only replace complete generated lines, never free-form prose.
    const lines = instructions ? instructions.split('\n') : [];
    return (
        <div className="studio-design">
            <small>
                Start with Relay or edit the text below. Each choice adds or replaces one line.
                These are suggestions, not exact controls.
            </small>
            {directions.map(({ name, options }) => {
                const index = lines.findIndex((line) => options.some(([, text]) => text === line));
                function revise(text: string) {
                    const next = lines.slice();
                    if (index === -1) next.push(text);
                    else if (text) next[index] = text;
                    else next.splice(index, 1);
                    return next.join('\n');
                }
                return (
                    <label className="field" key={name}>
                        {name}
                        <select
                            value={lines[index] ?? ''}
                            disabled={disabled}
                            onChange={(event) => edit(revise(event.target.value))}
                        >
                            <option value="">As written</option>
                            {options.map(([label, text]) => (
                                <option
                                    key={label}
                                    value={text}
                                    disabled={revise(text).length > 500}
                                >
                                    {label}
                                </option>
                            ))}
                        </select>
                    </label>
                );
            })}
        </div>
    );
}
