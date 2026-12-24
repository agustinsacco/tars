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
import { ownerMemoryReader, type MemoryBridge } from '../../memory/ledger-bridge.js';
import { MemoryParamsSchema, MemoryTool, type MemoryParams } from './memory-tool.js';

/**
 * Memory tools for the active writer chosen by `MemoryBridge`.
 *
 * In ledger mode every model-initiated write is a reviewable proposal (`ledger.propose`), never a
 * confirmed memory: the model cannot remember, correct or forget on the owner's behalf. Direct
 * owner edits go through the authenticated `/v2/memory` API or deterministic owner commands.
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

/** Proposals are attributed to the owner's session; evidence marks the assistant as the origin. */
const ASSISTANT_ACTOR: MemoryActor = { principal: 'owner', label: 'assistant' };
const OWNER_ONLY_FORGET =
    'Only the owner can forget memories (Memory screen or a direct request). Nothing was changed.';
const LIST_LIMIT = 50;
const LIST_CHARS = 6_000;

type ProposalStatus = ProposeResult['status'];
type ProposalPlan = Omit<ProposeInput, 'reason' | 'extractor' | 'evidence'>;

function assistantEvidence(toolName: string, toolCallId: string): EvidenceInput {
    return {
        origin: 'assistant',
        locator: `tool:${toolName}:${toolCallId}`.slice(0, 1_000),
        observedAt: new Date().toISOString()
    };
}

function propose(
    ledger: MemoryLedger,
    plan: ProposalPlan,
    toolName: string,
    toolCallId: string,
    reason: string
): ProposalStatus {
    return ledger.propose(ASSISTANT_ACTOR, {
        ...plan,
        reason,
        extractor: toolName,
        evidence: [assistantEvidence(toolName, toolCallId)]
    } as ProposeInput).status;
}

const STATUS_TEXT: Record<ProposalStatus, string> = {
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

function personalMemories(ledger: MemoryLedger): MemorySummary[] {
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

function planMemoryOperation(
    ledger: MemoryLedger,
    target: MemoryParams['target'],
    operation: MemoryParams['operations'][number]
): ProposalPlan {
    if (operation.action === 'remove') throw new Error(OWNER_ONLY_FORGET);
    const value = operation.text?.trim();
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
        'Suggest durable memory: who the owner is and the standing state of your operations. ' +
        'Every add or replace becomes a suggestion the owner reviews; nothing is saved until they ' +
        'accept it, and only the owner can forget. Reusable procedures belong in skills; one-off ' +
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
                propose(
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
        description: 'store suggests a fact for owner review, list shows remembered facts.'
    }),
    key: Type.Optional(
        Type.String({
            description: 'snake_case identifier such as "timezone". Required for store.'
        })
    ),
    value: Type.Optional(Type.String({ description: 'The value of the fact. Required for store.' }))
});
const ManageNotesParams = Type.Object({
    action: Type.Union([Type.Literal('add'), Type.Literal('search')], {
        description: 'add suggests a dated note for owner review; search recalls remembered items.'
    }),
    queryOrContent: Type.String({ description: 'The note to suggest, or the search query.' })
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
            'Owner facts from the memory ledger. list shows remembered facts and preferences; store ' +
            'suggests a fact for the owner to review (not saved until accepted). Only the owner can delete.',
        parameters: ManageFactsParams,
        execute: async (toolCallId, params: Static<typeof ManageFactsParams>) => {
            try {
                if (params.action === 'delete') throw new Error(OWNER_ONLY_FORGET);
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
            'Search remembered facts and notes in the memory ledger, or suggest a dated note for ' +
            'the owner to review (not saved until accepted).',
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
