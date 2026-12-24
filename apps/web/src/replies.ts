/** What the host wants said for one turn, in order. `progress` lines only say what TARS is doing. */
export interface SpokenPart {
    text: string;
    progress?: true;
}

/** The next thing to read aloud. It can join several short sentences. */
export interface Line {
    id: string;
    text: string;
    from: number;
    to: number;
    progress: boolean;
}

interface Reply {
    id: string;
    parts: readonly SpokenPart[];
    done: boolean;
    /** First part the owner has not heard. */
    next: number;
    /** The host said it is on it, so the owner expects a result. */
    promised: boolean;
    answering: boolean;
}

const MAX_LINE = 240;

/**
 * Which words to say next, across the requests of one voice session. The owner can keep talking
 * while TARS works on something, so more than one reply can be open.
 */
export class Replies {
    private list: Reply[] = [];
    /** The turn whose answer is being read. Finish it before another one. */
    private talking?: string;

    /**
     * The owner made a new request. TARS drops an answer they talked over and a request they went on
     * from at once, but keeps work it said it is doing. Returns the turns that will not be read.
     */
    open(id: string): string[] {
        const dropped = this.drop((reply) => !reply.promised || reply.answering);
        this.list.push({
            id,
            parts: [],
            done: false,
            next: 0,
            promised: false,
            answering: false
        });
        return dropped;
    }

    update(id: string, parts: readonly SpokenPart[], done: boolean) {
        const reply = this.find(id);
        if (!reply) return;
        // The host only ever adds parts. Never go back over words already said.
        if (parts.length >= reply.parts.length) reply.parts = parts;
        reply.done = done;
        reply.promised ||= parts.some(({ progress }) => progress);
        this.prune();
    }

    close(id: string) {
        this.list = this.list.filter((reply) => reply.id !== id);
    }

    /** Returns the turns that will not be read. */
    clear() {
        return this.drop(() => true);
    }

    /** A reply is still to come or not read to the end. */
    get waiting() {
        return !!this.list.length;
    }

    has(id: string) {
        return !!this.find(id);
    }

    next(): Line | undefined {
        const current = this.talking && this.find(this.talking);
        const newest = [...this.list].reverse();
        for (const reply of current ? [current, ...newest] : newest) {
            const { id, parts } = reply;
            // Saying "checking your email" is stale once there is something newer to say.
            while (parts[reply.next]?.progress && reply.next + 1 < parts.length) reply.next++;
            const from = reply.next;
            const part = parts[from];
            if (!part) continue;
            if (part.progress) return { id, text: part.text, from, to: from + 1, progress: true };
            let text = part.text;
            let to = from + 1;
            for (; to < parts.length && !parts[to].progress; to++) {
                if (text.length + parts[to].text.length >= MAX_LINE) break;
                text += ' ' + parts[to].text;
            }
            return { id, text, from, to, progress: false };
        }
    }

    /** The line became audible. */
    begin({ id, progress }: Line) {
        const reply = this.find(id);
        if (!reply) return;
        if (progress) return;
        reply.answering = true;
        this.talking = id;
    }

    /** Counts the whole sentences within the first `chars` of a line as heard. */
    heard({ id, from, to }: Line, chars = Infinity) {
        const reply = this.find(id);
        if (!reply) return;
        let end = 0;
        for (let i = from; i < to; i++) {
            end += reply.parts[i].text.length;
            if (end > chars) break;
            reply.next = Math.max(reply.next, i + 1);
            end++;
        }
        this.prune();
    }

    private drop(unwanted: (reply: Reply) => boolean) {
        const dropped = this.list.filter(unwanted).map(({ id }) => id);
        this.list = this.list.filter(({ id }) => !dropped.includes(id));
        return dropped;
    }

    private find(id: string) {
        return this.list.find((reply) => reply.id === id);
    }

    private prune() {
        this.list = this.list.filter(({ done, next, parts }) => !done || next < parts.length);
    }
}
