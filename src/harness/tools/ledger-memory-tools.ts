import { AsyncLocalStorage } from 'node:async_hooks';

import { type AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type Static } from 'typebox';

import {
    PERSONAL_SCOPE,
    type EvidenceInput,
    type MemoryActor,
    type MemoryLedger,
    type MemorySummary,
    type ProposeInput,
    type ProposeResult
} from '../../memory/ledger.js';
import { namesSecret, sameFacts, saidByOwner, tellsSecret } from '../../memory/grounding.js';
import { ownerMemoryReader, type MemoryBridge } from '../../memory/ledger-bridge.js';
import { MemoryParamsSchema, MemoryTool, type MemoryParams } from './memory-tool.js';

/**
 * Memory tools for the active writer chosen by `MemoryBridge`.
 *
 * In ledger mode the host decides what saves directly, from the words the owner typed and never from
 * the model: a message that asks to remember, or a memory that says what the owner just said. The
 * owner sees each one with Undo. Facts mentioned in passing are found after the reply, by
 * `src/harness/memory-review.ts`. Every other write is a proposal to review (`ledger.propose`), such
 * as speech, text read in a mail and the model's own guesses. Only the owner's words forget.
 * The bundled `tars-memory` MCP tools keep their names and schemas but are served by the ledger,
 * so there is one durable store. An explicitly disabled extension stays absent.
 */

export const LEGACY_MCP_MEMORY_TOOL_NAMES: ReadonlySet<string> = new Set([
    'manage_facts',
    'manage_notes'
]);

export interface SelectedMemoryTools {
    /** Null when memory is unavailable (blocked mode); expose no memory tool then. */
    readonly memoryTool: AgentTool | null;
    /** MCP tools with legacy memory tools fenced (legacy), replaced (ledger) or removed (blocked). */
    readonly mcpTools: AgentTool[];
}

export function selectMemoryTools(
    bridge: MemoryBridge,
    mcpTools: readonly AgentTool[]
): SelectedMemoryTools {
    const isLegacyMemoryTool = (tool: AgentTool) => LEGACY_MCP_MEMORY_TOOL_NAMES.has(tool.name);
    if (bridge.mode.kind === 'legacy') {
        const fence = () => bridge.legacyWriteFence();
        return {
            memoryTool: new MemoryTool(bridge.workspace, fence) as unknown as AgentTool,
            mcpTools: mcpTools.map((tool) =>
                isLegacyMemoryTool(tool) ? fenceLegacyMcpTool(tool, fence) : tool
            )
        };
    }
    const ledger = bridge.ledger;
    if (bridge.mode.kind === 'blocked' || !ledger)
        return { memoryTool: null, mcpTools: mcpTools.filter((tool) => !isLegacyMemoryTool(tool)) };
    return {
        memoryTool: new LedgerMemoryTool(ledger) as unknown as AgentTool,
        mcpTools: mcpTools.map((tool) => {
            if (tool.name === 'manage_facts')
                return createLedgerManageFactsTool(ledger) as unknown as AgentTool;
            if (tool.name === 'manage_notes')
                return createLedgerManageNotesTool(ledger) as unknown as AgentTool;
            return tool;
        })
    };
}

const LEGACY_MCP_WRITE_ACTIONS: Record<string, ReadonlySet<string>> = {
    manage_facts: new Set(['store', 'delete']),
    manage_notes: new Set(['add'])
};

/** Refuses legacy MCP writes once cutover happened, even in a process started before it. */
function fenceLegacyMcpTool(tool: AgentTool, fence: () => string | null): AgentTool {
    const writes = LEGACY_MCP_WRITE_ACTIONS[tool.name] ?? new Set<string>();
    return {
        ...tool,
        execute: async (toolCallId, params, signal, onUpdate) => {
            const action =
                typeof params === 'object' && params !== null
                    ? Reflect.get(params, 'action')
                    : undefined;
            const reason = typeof action === 'string' && writes.has(action) ? fence() : null;
            if (reason) throw new Error(reason);
            return tool.execute(toolCallId, params, signal, onUpdate);
        }
    };
}

// ── Ledger-backed tools ──────────────────────────────

/** What the owner's own message asks memory to do. */
export interface MemoryRequest {
    readonly save: boolean;
    readonly forget: boolean;
    /** What the owner typed. A memory that says the same thing is saved without asking. */
    readonly said?: readonly string[];
}

/** One memory that was saved without asking, for the note that offers to undo it. */
export interface SavedMemory {
    readonly id: string;
    readonly revision: number;
    readonly text: string;
    /** The memory that this one replaced. */
    readonly was?: string;
}
const ASKS_TO_SAVE =
    /\b(?:remember|memori[sz]e|don['’]?t (?:let me )?forget|do not forget|never forget|save (?:this|that|it|my)|keep in mind|note (?:that|this|down)|make a note|recuerda|record[aá]|recu[eé]rdalo|acu[eé]rdate|acordate|guarda|guard[aá]|anota|anot[aá]|no (?:te |lo )?olvides|ten[eé]? en cuenta)(?!\p{L})/iu;
const ASKS_TO_FORGET =
    /(?:^|[.,;!?]\s*|\b(?:please|por favor|tars|and|y)[, ]+)(?:forget|stop remembering|don['’]?t remember|olvida|olvid[aá]te|olvidate|deja de recordar)(?!\p{L})|\b(?:delete|remove|erase|borra|borr[aá]|elimina|elimin[aá])(?!\p{L}).{0,60}\b(?:memory|memories|memoria|recuerdos?)\b/iu;
const RECALL_QUESTION =
    /^\W*(?:what|who|when|where|how|do|did|does|can you|could you|qu[eé]|c[oó]mo|te acuerdas|recuerdas)\b.*\?\s*$/iu;

export function memoryRequest(message: string): MemoryRequest {
    const text = message.trim();
    // “Do you remember my shoe size?” is a question, not an instruction to save.
    if (RECALL_QUESTION.test(text)) return { save: false, forget: false };
    return { save: ASKS_TO_SAVE.test(text), forget: ASKS_TO_FORGET.test(text), said: [message] };
}

const current = new AsyncLocalStorage<MemoryRequest | undefined>();
/** Runs a turn with what the owner asked for. Without a request, writes stay suggestions. */
export function withMemoryRequest<T>(request: MemoryRequest | undefined, work: () => T): T {
    return current.run(request, work);
}

const listeners = new AsyncLocalStorage<(memory: SavedMemory) => void>();
/** Reports each memory saved during `work`, also by a review that runs inside it. */
export function onMemorySaved<T>(listener: (memory: SavedMemory) => void, work: () => T): T {
    return listeners.run(listener, work);
}

/** Proposals are attributed to the owner's session; evidence marks the assistant as the origin. */
const ASSISTANT_ACTOR: MemoryActor = { principal: 'owner', label: 'assistant' };
const OWNER_ACTOR: MemoryActor = { principal: 'owner', label: 'conversation' };
/** How the ledger names a change that was saved from the conversation. */
export const CONVERSATION = 'owner:conversation';
const OWNER_ONLY_FORGET =
    'Nothing was changed. The owner must ask to forget it in their own message, or use the Memory screen.';
const LIST_LIMIT = 50;
const LIST_CHARS = 6_000;

type ProposalStatus = ProposeResult['status'] | 'saved' | 'forgotten';

function saved({ id, revision, value }: MemorySummary, was?: string): ProposalStatus {
    listeners.getStore()?.({ id, revision, text: value, ...(was && { was }) });
    return 'saved';
}
type ProposalPlan = Omit<ProposeInput, 'reason' | 'extractor' | 'evidence'>;

function assistantEvidence(toolName: string, toolCallId: string): EvidenceInput {
    return {
        origin: 'assistant',
        locator: `tool:${toolName}:${toolCallId}`.slice(0, 1_000),
        observedAt: new Date().toISOString()
    };
}

/** `grounded`: the caller already checked that the owner's own words say it. */
export function propose(
    ledger: MemoryLedger,
    plan: ProposalPlan,
    toolName: string,
    toolCallId: string,
    reason: string,
    grounded?: boolean
): ProposalStatus {
    // Checked on the whole text: a tool can get "bank_pin" and "4821" as two values.
    withoutCredential(plan.value);
    const request = current.getStore();
    const evidence = (origin: EvidenceInput['origin']): EvidenceInput[] => [
        { ...assistantEvidence(toolName, toolCallId), origin }
    ];
    const { memoryId, baseRevision, ...memory } = plan;
    const isNew = memoryId === undefined || baseRevision === undefined;
    const was = isNew ? undefined : ledger.get(memoryId).value;
    if (isNew && personalMemories(ledger).some((known) => sameNote(plan, known)))
        return 'redundant';
    if (request?.save) {
        if (isNew) {
            const result = ledger.remember(OWNER_ACTOR, {
                ...memory,
                evidence: evidence('conversation')
            });
            return result.created ? saved(result.memory) : 'redundant';
        }
        return saved(
            ledger.correct(OWNER_ACTOR, memoryId, {
                value: plan.value,
                expectedRevision: baseRevision,
                evidence: evidence('conversation')
            }),
            was
        );
    }
    const said =
        !namesSecret(plan.value) && (grounded ?? saidByOwner(plan.value, request?.said ?? []));
    const { status, candidate } = ledger.propose(ASSISTANT_ACTOR, {
        ...plan,
        reason,
        extractor: toolName,
        evidence: evidence(said ? 'conversation' : 'assistant')
    } as ProposeInput);
    // The proposal comes first, so what the owner declined or undid before stays out.
    if (!said || candidate?.status !== 'pending') return status;
    return saved(ledger.acceptCandidate(OWNER_ACTOR, candidate.id), was);
}

/** The same facts in other words. Dated notes repeat on purpose. */
function sameNote(plan: ProposalPlan, known: MemorySummary): boolean {
    return (
        plan.kind !== 'episode' && known.kind !== 'episode' && sameFacts(plan.value, known.value)
    );
}

function forget(ledger: MemoryLedger, memory: MemorySummary): ProposalStatus {
    if (!current.getStore()?.forget) throw new Error(OWNER_ONLY_FORGET);
    ledger.forget(OWNER_ACTOR, memory.id, memory.revision);
    return 'forgotten';
}

const STATUS_TEXT: Record<ProposalStatus, string> = {
    saved: 'saved. The owner sees it with Undo',
    forgotten: 'forgotten',
    pending: 'suggested for the owner to review (not saved until they accept)',
    duplicate: 'already waiting for the owner to review',
    redundant: 'already remembered',
    suppressed: 'declined or forgotten by the owner before; not suggested again',
    stale: 'skipped because that memory changed meanwhile'
};

function describeStatuses(statuses: readonly ProposalStatus[]): string {
    const counts = new Map<ProposalStatus, number>();
    for (const status of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
    return [...counts].map(([status, count]) => `${count} ${STATUS_TEXT[status]}`).join('; ');
}

function text(value: string) {
    return { type: 'text' as const, text: value };
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function personalMemories(ledger: MemoryLedger): MemorySummary[] {
    return ledger.list({ scope: PERSONAL_SCOPE });
}

function findUniqueByText(ledger: MemoryLedger, needle: string): MemorySummary {
    const matches = personalMemories(ledger).filter((memory) => memory.value.includes(needle));
    if (matches.length === 0) throw new Error(`No remembered item contains "${needle}".`);
    if (matches.length > 1)
        throw new Error(
            `"${needle}" matches ${matches.length} remembered items; use a longer unique substring.`
        );
    return matches[0];
}

/** A credential is never kept, whoever asks. */
function withoutCredential(value: string | undefined): string | undefined {
    if (value && tellsSecret(value))
        throw new Error('This looks like a password or key. It is not kept in memory.');
    return value;
}

function planMemoryOperation(
    ledger: MemoryLedger,
    target: MemoryParams['target'],
    operation: MemoryParams['operations'][number]
): ProposalPlan | { forget: MemorySummary } {
    if (operation.action === 'remove') {
        const needle = operation.oldText?.trim();
        if (!needle) throw new Error('remove requires "oldText".');
        if (!current.getStore()?.forget) throw new Error(OWNER_ONLY_FORGET);
        return { forget: findUniqueByText(ledger, needle) };
    }
    const value = withoutCredential(operation.text?.trim());
    if (!value) throw new Error(`${operation.action} requires "text".`);
    if (operation.action === 'add')
        return {
            scope: PERSONAL_SCOPE,
            kind: 'fact',
            value,
            subject: target === 'user' ? 'owner' : undefined
        };
    const needle = operation.oldText?.trim();
    if (!needle) throw new Error('replace requires "oldText".');
    const existing = findUniqueByText(ledger, needle);
    return {
        scope: existing.scope,
        kind: existing.kind,
        value,
        memoryId: existing.id,
        baseRevision: existing.revision
    };
}

/** Ledger-mode `memory` tool: same name and schema as the legacy tool; writes are proposals. */
export class LedgerMemoryTool implements AgentTool<typeof MemoryParamsSchema> {
    public readonly name = 'memory';
    public readonly label = 'Memory';
    public readonly description =
        'Durable memory: who the owner is and the standing state of your operations. Use it when the ' +
        'owner asks to remember, correct or forget something, in their own words and language. ' +
        'Anything from another source becomes a suggestion they review. The result says which one ' +
        'happened. Reusable procedures belong in skills; one-off ' +
        'task narratives belong nowhere. Keep entries short; one lesson is ONE entry.';
    public readonly parameters = MemoryParamsSchema;

    public constructor(private readonly ledger: MemoryLedger) {}

    public async execute(toolCallId: string, params: MemoryParams) {
        try {
            // Plan every operation first so an invalid batch suggests nothing.
            const plans = params.operations.map((operation) =>
                planMemoryOperation(this.ledger, params.target, operation)
            );
            const statuses = plans.map((plan) =>
                'forget' in plan
                    ? forget(this.ledger, plan.forget)
                    : propose(
                          this.ledger,
                          plan,
                          'memory',
                          toolCallId,
                          `Assistant suggested a ${params.target === 'user' ? 'owner' : 'operations'} memory`
                      )
            );
            return {
                content: [
                    text(
                        `Memory: ${describeStatuses(statuses)}. This update is complete — do not repeat it.`
                    )
                ],
                details: { statuses }
            };
        } catch (error: unknown) {
            return {
                content: [
                    text(
                        `Memory suggestion failed: ${messageOf(error)}\nIf this is your second failed attempt this turn, stop retrying memory calls and continue with your reply.`
                    )
                ],
                details: { status: 'error' },
                isError: true
            };
        }
    }
}

const ManageFactsParams = Type.Object({
    action: Type.Union([Type.Literal('store'), Type.Literal('delete'), Type.Literal('list')], {
        description:
            'store saves what the owner typed, otherwise suggests it. delete needs the owner to ask. list shows remembered facts.'
    }),
    key: Type.Optional(
        Type.String({
            description: 'snake_case identifier such as "timezone". Required for store and delete.'
        })
    ),
    value: Type.Optional(Type.String({ description: 'The value of the fact. Required for store.' }))
});
const ManageNotesParams = Type.Object({
    action: Type.Union([Type.Literal('add'), Type.Literal('search')], {
        description: 'add keeps a dated note; search recalls remembered items.'
    }),
    queryOrContent: Type.String({ description: 'The note, or the search query.' })
});

function normalizeFactKey(key: string): string {
    return key
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '_')
        .replace(/^_+|_+$/g, '');
}

/** The owner fact a legacy key refers to, when exactly one exists (imported as "key: value"). */
function findOwnerFact(ledger: MemoryLedger, key: string, predicate: string): MemorySummary | null {
    const prefixes = [`${key.toLowerCase()}:`, `${predicate}:`];
    const matches = personalMemories(ledger).filter((memory) => {
        const value = memory.value.toLowerCase();
        if (!prefixes.some((prefix) => value.startsWith(prefix))) return false;
        const explained = ledger.explain(memory.id).memory;
        return explained.subject === 'owner' && explained.predicate === predicate;
    });
    return matches.length === 1 ? matches[0] : null;
}

function legacyToolError(error: unknown) {
    return {
        content: [text(`❌ Error: ${messageOf(error)}`)],
        details: { status: 'error' },
        isError: true
    };
}

export function createLedgerManageFactsTool(
    ledger: MemoryLedger
): AgentTool<typeof ManageFactsParams> {
    return {
        name: 'manage_facts',
        label: 'manage_facts',
        description:
            'Owner facts from the memory ledger. list shows remembered facts and preferences. store ' +
            'saves a fact the owner typed in this message, in their own words; anything else becomes ' +
            'a suggestion to review. delete works only when the owner asked to forget it.',
        parameters: ManageFactsParams,
        execute: async (toolCallId, params: Static<typeof ManageFactsParams>) => {
            try {
                if (params.action === 'delete') {
                    const name = params.key?.trim();
                    if (!name) throw new Error('delete requires "key".');
                    const memory =
                        findOwnerFact(ledger, name, normalizeFactKey(name) || name) ??
                        findUniqueByText(ledger, name);
                    const status = forget(ledger, memory);
                    return {
                        content: [text(`Fact "${name}": ${STATUS_TEXT[status]}.`)],
                        details: { status }
                    };
                }
                if (params.action === 'list') {
                    const facts = personalMemories(ledger).filter(
                        (memory) => memory.kind !== 'episode'
                    );
                    if (facts.length === 0)
                        return { content: [text('No facts remembered yet.')], details: {} };
                    const lines: string[] = [];
                    let chars = 0;
                    for (const fact of facts.slice(0, LIST_LIMIT)) {
                        const line = `• ${fact.value.replace(/\s*\n\s*/g, ' ')} _(${fact.kind}, ${fact.source})_`;
                        if (chars + line.length > LIST_CHARS) break;
                        chars += line.length;
                        lines.push(line);
                    }
                    if (lines.length < facts.length)
                        lines.push(`…and ${facts.length - lines.length} more.`);
                    return { content: [text(lines.join('\n'))], details: {} };
                }
                const key = params.key?.trim();
                const value = params.value?.trim();
                if (!key || !value) throw new Error('store requires "key" and "value".');
                const predicate = normalizeFactKey(key) || key;
                const existing = findOwnerFact(ledger, key, predicate);
                const plan: ProposalPlan = existing
                    ? {
                          scope: existing.scope,
                          kind: existing.kind,
                          value: `${existing.value.slice(0, existing.value.indexOf(':'))}: ${value}`,
                          memoryId: existing.id,
                          baseRevision: existing.revision
                      }
                    : {
                          scope: PERSONAL_SCOPE,
                          kind: predicate.includes('pref') ? 'preference' : 'fact',
                          value: `${predicate}: ${value}`,
                          subject: 'owner',
                          predicate
                      };
                const status = propose(
                    ledger,
                    plan,
                    'manage_facts',
                    toolCallId,
                    'Assistant suggested an owner fact'
                );
                return {
                    content: [text(`Fact "${key}": ${STATUS_TEXT[status]}.`)],
                    details: { status }
                };
            } catch (error: unknown) {
                return legacyToolError(error);
            }
        }
    };
}

export function createLedgerManageNotesTool(
    ledger: MemoryLedger
): AgentTool<typeof ManageNotesParams> {
    return {
        name: 'manage_notes',
        label: 'manage_notes',
        description:
            'Search remembered facts and notes in the memory ledger, or add a dated note. What the ' +
            'owner typed in this message is saved; anything else is a suggestion to review.',
        parameters: ManageNotesParams,
        execute: async (toolCallId, params: Static<typeof ManageNotesParams>) => {
            try {
                const content = params.queryOrContent.trim();
                if (!content) throw new Error('queryOrContent must not be empty.');
                if (params.action === 'add') {
                    const status = propose(
                        ledger,
                        { scope: PERSONAL_SCOPE, kind: 'episode', value: content },
                        'manage_notes',
                        toolCallId,
                        'Assistant suggested a dated note'
                    );
                    return {
                        content: [text(`Note: ${STATUS_TEXT[status]}.`)],
                        details: { status }
                    };
                }
                const packet = ledger.recall(ownerMemoryReader(), content, { budget: 'deep' });
                if (packet.items.length === 0)
                    return {
                        content: [text(`No results found for "${content}".`)],
                        details: { reason: packet.reason }
                    };
                const lines = packet.items.map(
                    (item) =>
                        `• ${item.value.replace(/\s*\n\s*/g, ' ')} _(${item.kind}, ${item.source}, ${item.recordedAt.slice(0, 10)})_`
                );
                return {
                    content: [text(`Found ${lines.length} result(s):\n${lines.join('\n')}`)],
                    details: { reason: packet.reason }
                };
            } catch (error: unknown) {
                return legacyToolError(error);
            }
        }
    };
}
