import { z } from 'zod';
import { LedgerError, MemoryKind, MemoryScope, MemoryValue, Revision } from './ledger-schema.js';
import {
    openMemoryLedger,
    type MemoryActor,
    type MemorySummary,
    type MemoryVersion
} from './ledger-service.js';

/**
 * `/v2/memory` service handler. The gateway authenticates the owner device before calling it;
 * every request here acts as the owner, outside any private session.
 *
 *   GET    /v2/memory      -> { memories: MemorySummary[] }
 *   POST   /v2/memory      { kind, value, scope? = 'personal' } -> MemorySummary
 *   GET    /v2/memory/:id  -> { versions: MemoryVersion[] } (newest first)
 *   PATCH  /v2/memory/:id  { value, revision } -> MemorySummary
 *   DELETE /v2/memory/:id  { revision } -> { id, forgotten: true }
 *   POST   /v2/memory/:id/undo { revision } -> { id, undone: true }
 *
 * Throws LedgerError: `invalid` (400), `not_found` (404), `conflict` (409, stale revision),
 * `forbidden` (403). Use `memoryErrorStatus` to map any thrown error to an HTTP status.
 */

const CreateBody = z
    .object({ kind: MemoryKind, value: MemoryValue, scope: MemoryScope.optional() })
    .strict();
const PatchBody = z.object({ value: MemoryValue, revision: Revision }).strict();
const DeleteBody = z.object({ revision: Revision }).strict();

const OWNER: MemoryActor = { principal: 'owner', label: 'gateway' };

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
    const parsed = schema.safeParse(body ?? {});
    if (parsed.success) return parsed.data;
    const issue = parsed.error.issues[0];
    const field = issue.path.map(String).join('.');
    throw new LedgerError('invalid', field ? `${field}: ${issue.message}` : issue.message);
}

function decodeSegment(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        throw new LedgerError('not_found', 'Memory not found');
    }
}

export async function handleMemory(
    home: string,
    method: string,
    path: string,
    body: unknown
): Promise<
    | { memories: MemorySummary[] }
    | { versions: MemoryVersion[] }
    | MemorySummary
    | { id: string; forgotten: true }
    | { id: string; undone: true }
> {
    const segments = path.replace(/\/+$/, '').split('/');
    if (
        segments.length < 3 ||
        segments[0] !== '' ||
        segments[1] !== 'v2' ||
        segments[2] !== 'memory'
    )
        throw new LedgerError('not_found', 'Unknown memory endpoint');
    const undo = segments.length === 5 && segments[4] === 'undo';
    if (segments.length > 4 && !undo) throw new LedgerError('not_found', 'Unknown memory endpoint');
    const id = segments.length > 3 ? decodeSegment(segments[3]) : null;
    const verb = method.toUpperCase();
    const ledger = openMemoryLedger(home);

    if (undo && id !== null) {
        if (verb !== 'POST')
            throw new LedgerError('invalid', `Method ${verb} is not supported on undo`);
        ledger.undo(OWNER, id, parseBody(DeleteBody, body).revision);
        return { id, undone: true };
    }

    if (id === null) {
        if (verb === 'GET') return { memories: ledger.list() };
        if (verb === 'POST') {
            const input = parseBody(CreateBody, body);
            return ledger.remember(OWNER, input).memory;
        }
        throw new LedgerError('invalid', `Method ${verb} is not supported on /v2/memory`);
    }
    if (verb === 'GET') return { versions: ledger.versions(id) };
    if (verb === 'PATCH') {
        const input = parseBody(PatchBody, body);
        return ledger.correct(OWNER, id, { value: input.value, expectedRevision: input.revision });
    }
    if (verb === 'DELETE') {
        const input = parseBody(DeleteBody, body);
        const result = ledger.forget(OWNER, id, input.revision);
        return { id: result.id, forgotten: true };
    }
    throw new LedgerError('invalid', `Method ${verb} is not supported on /v2/memory/:id`);
}

/** HTTP status for an error thrown by handleMemory; unknown errors are server faults. */
export function memoryErrorStatus(error: unknown): number {
    if (error instanceof LedgerError)
        return { invalid: 400, not_found: 404, conflict: 409, forbidden: 403 }[error.code];
    if (error instanceof z.ZodError) return 400;
    return 500;
}
