// Pure vocabulary shared by the host and the paired review UI. No model output
// participates in recognizing a command or choosing a preference value.
export const traitKeys = [
    'humor',
    'sarcasm',
    'directness',
    'warmth',
    'formality',
    'verbosity',
    'initiative'
] as const;
export type Trait = (typeof traitKeys)[number];
export type Personality = Record<Trait, number>;
export const companionStyle: Personality = {
    humor: 75,
    sarcasm: 60,
    directness: 90,
    warmth: 70,
    formality: 10,
    verbosity: 30,
    initiative: 60
};
export const detailLevel = (v: number) => (v < 40 ? 'Short' : v < 70 ? 'Balanced' : 'Detailed');
export function legacyStyle(tone: string, detail: string): Personality {
    return {
        ...companionStyle,
        humor: tone === 'Off' ? 0 : tone === 'Playful' ? 90 : 75,
        verbosity: detail === 'Short' ? 30 : detail === 'Balanced' ? 55 : 85
    };
}
const spanish = [
    'humor',
    'sarcasmo',
    'franqueza',
    'calidez',
    'formalidad',
    'verbosidad',
    'iniciativa'
];
function percent(raw: string) {
    if (/^(?:100|[1-9]?\d)$/.test(raw)) return Number(raw);
    const units =
        'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
            ' '
        );
    if (units.includes(raw)) return units.indexOf(raw);
    if (raw === 'one hundred') return 100;
    if (!/^[a-z]+(?:[ -][a-z]+)?$/.test(raw)) return;
    const [tens, unit, extra] = raw.split(/[ -]/);
    const ten = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').indexOf(tens);
    const n = unit ? units.indexOf(unit) : 0;
    if (ten >= 0 && !extra && (!unit || (n > 0 && n < 10))) return (ten + 2) * 10 + n;
}
export function traitCommand(input: string) {
    if (input.length > 140) return;
    const s = input
        .toLowerCase()
        .trim()
        .replace(/^(?:hey )?tars[, ]+/, '')
        .replace(/[.!]$/, '')
        .replace(/\s+/g, ' ');
    const en =
        /^(?:please )?(?:set|change|adjust) (?:your )?([a-z]+)(?: (?:level|setting))? to ([a-z0-9 -]+?)(?: ?%| percent)?$/.exec(
            s
        );
    const match =
        en ??
        /^(?:por favor )?(?:pon|ajusta|cambia) (?:tu |el |la )?([a-z]+) (?:al?|en) (\d+)(?: ?%| por ciento)?$/.exec(
            s
        );
    if (!match) return;
    const term = match[1] === 'humour' ? 'humor' : match[1];
    const key = traitKeys[(en ? (traitKeys as readonly string[]) : spanish).indexOf(term)];
    const value = percent(match[2]);
    if (key && value !== undefined) return { key, value, es: !en, label: match[1] };
}
export function reviewStyle(change: NonNullable<ReturnType<typeof traitCommand>>) {
    const { label, value, es } = change;
    return es
        ? `¿Ajustar ${label} al ${value}%? Confirma en pantalla. No se ha cambiado nada.`
        : `Set ${label} to ${value}%? Confirm on screen. Nothing changed yet.`;
}
