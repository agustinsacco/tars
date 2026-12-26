import type { ZodType } from 'zod';

/** Reads the JSON object a model was asked for, also from a code block or after a sentence. */
export function readModelJson<T>(reply: string, schema: ZodType<T>): T | undefined {
    const text = reply.trim();
    const end = text.lastIndexOf('}') + 1;
    // The answer comes last when a model repeats the example first.
    for (const start of [text.indexOf('{'), text.lastIndexOf('{"status"')]) {
        if (start < 0) continue;
        try {
            const parsed = schema.safeParse(JSON.parse(text.slice(start, end)));
            if (parsed.success) return parsed.data;
        } catch {
            // Try the next form.
        }
    }
    return undefined;
}
