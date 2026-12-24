import { spanish } from '../utils/language.js';

/** One line Live reads aloud. `progress` lines say what TARS is doing; the rest is the answer. */
export interface SpokenPart {
    text: string;
    progress?: true;
}

/** How long TARS may work in silence before it says so. */
const FIRST_WAIT_MS = 2_500;
const TOOL_WAIT_MS = 500;
const NEXT_WAIT_MS = 12_000;
const MAX_PROGRESS = 12;

// A full stop after these is not the end of a sentence.
const ABBREVIATION =
    /(?:^|[\s(])(?:\p{Lu}|\d+|mrs?|ms|dra?|sra?|st|vs|etc|approx|e\.g|i\.e|a\.m|p\.m|ee\. ?uu)\.$/iu;
const BOUNDARY = /[.!?…]+["”’')\]]*(?=\s)|\n/gu;

/** The complete sentences at the start of `text`, and the rest, which may still grow. */
export function takeSentences(text: string): { sentences: string[]; rest: string } {
    const sentences: string[] = [];
    let start = 0;
    for (const match of text.matchAll(BOUNDARY)) {
        const end = match.index + match[0].length;
        const sentence = text.slice(start, end).trim();
        if (!sentence) start = end;
        if (!sentence || (match[0] === '.' && ABBREVIATION.test(sentence))) continue;
        sentences.push(sentence);
        start = end;
    }
    return { sentences, rest: text.slice(start) };
}

/** Text a voice can read. Markup, links, code and emoji are for the screen. */
export function speakable(text: string): string {
    const spoken = text
        .replace(/```[\s\S]*?(?:```|$)/gu, ' ')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
        .replace(/https?:\/\/\S+/gu, ' ')
        .replace(/^\s{0,3}(?:#{1,6}|[-*+•>]|\d+[.)])\s+/gmu, '')
        .replace(/[*_`~#|]+/gu, ' ')
        .replace(/\p{Extended_Pictographic}|\u200D|\uFE0F/gu, '')
        .replace(/\s+/gu, ' ')
        .replace(/\s+([.,!?;:])/gu, '$1')
        .trim();
    return /[\p{L}\p{N}]/u.test(spoken) ? spoken : '';
}

/** What TARS says while a tool runs. The tool has really started when this is used. */
const WORKING: readonly (readonly [RegExp, string, string])[] = [
    [/mail|inbox/u, 'Checking your email.', 'Estoy revisando tu correo.'],
    [/calendar/u, 'Looking at your calendar.', 'Estoy mirando tu calendario.'],
    [/^web_|search|browser|fetch/u, 'Looking that up.', 'Lo estoy buscando.'],
    [/worker/u, 'Checking on the workers.', 'Estoy revisando los trabajadores.'],
    [/^(?:memory|manage_facts|manage_notes)$/u, 'Let me think back.', 'Déjame recordar.']
];

/**
 * What a live voice turn says aloud. The host decides it, so every client says the same thing and
 * speech starts with the first finished sentence instead of the last word.
 */
export class SpeechTrack {
    private readonly list: SpokenPart[] = [];
    private readonly said = new Set<string>();
    private readonly es: boolean;
    private pending = '';
    private answering = false;
    private ended = false;
    private quietSince: number;
    private tool?: { id: string; name: string; at: number };

    constructor(
        request: string,
        private readonly now: () => number = () => performance.now()
    ) {
        this.es = spanish(request);
        this.quietSince = now();
    }

    /** Everything to say so far, in order. A read also breaks a long silence. */
    parts(): readonly SpokenPart[] {
        this.breakSilence();
        return this.list;
    }

    /** A short line about work in progress. */
    say(text: string): void {
        if (this.ended || this.answering) return;
        const progress = this.list.filter((part) => part.progress).length;
        if (progress < MAX_PROGRESS) this.push(text, true);
    }

    /** More visible text of the current answer. */
    write(delta: string): void {
        if (this.ended) return;
        // Code is for the screen. Hold the text of a block until it closes.
        const text = (this.pending + delta).replace(/```[\s\S]*?```/gu, '\n');
        const block = text.indexOf('```');
        const { sentences, rest } = takeSentences(block < 0 ? text : text.slice(0, block));
        this.pending = block < 0 ? rest : rest + text.slice(block);
        for (const sentence of sentences) this.push(sentence);
    }

    /** The text so far led up to a tool call. What was not said yet is not part of the answer. */
    reset(): void {
        this.pending = '';
        this.answering = false;
    }

    step(id: string, name: string, state: string): void {
        if (state === 'running') this.tool = { id, name, at: this.now() };
        else if (this.tool?.id === id) this.tool = undefined;
    }

    /** The reply is final. Says what the stream did not, such as a sentence the host added. */
    finish(reply: string): void {
        if (this.ended) return;
        const { sentences, rest } = takeSentences(reply.replace(/```[\s\S]*?(?:```|$)/gu, '\n'));
        for (const sentence of [...sentences, rest]) this.push(sentence);
        this.ended = true;
        this.pending = '';
    }

    stop(): void {
        this.ended = true;
    }

    private push(raw: string, progress = false): void {
        const text = speakable(raw);
        const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
        if (!text || this.said.has(key)) return;
        this.said.add(key);
        this.list.push(progress ? { text, progress: true } : { text });
        this.answering ||= !progress;
        this.quietSince = this.now();
    }

    private breakSilence(): void {
        if (this.ended || this.answering) return;
        const now = this.now();
        const quiet = now - this.quietSince;
        const first = !this.list.length;
        const { tool } = this;
        if (tool && (first ? now - tool.at >= TOOL_WAIT_MS : quiet >= NEXT_WAIT_MS)) {
            const line = WORKING.find(([pattern]) => pattern.test(tool.name));
            const before = this.list.length;
            this.say(line ? line[this.es ? 2 : 1] : this.es ? 'Estoy en eso.' : 'Working on it.');
            if (this.list.length > before) return;
        }
        if (quiet < (first ? FIRST_WAIT_MS : NEXT_WAIT_MS)) return;
        const lines = this.es
            ? ['Dame un segundo.', 'Sigo en eso.', 'Todavía estoy trabajando en eso.']
            : ['One second.', 'Still on it.', 'I’m still working on that.'];
        // Each line is said once; a longer wait stays quiet.
        for (const line of first ? lines : lines.slice(1)) {
            const before = this.list.length;
            this.say(line);
            if (this.list.length > before) return;
        }
        this.quietSince = now;
    }
}
