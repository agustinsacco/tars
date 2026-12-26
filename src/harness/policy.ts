import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DLPService } from '../utils/dlp-service.js';

/** Where a turn came from. For display and delivery only, never for authority. */
export type Origin = 'discord' | 'app' | 'voice' | 'relay' | 'terminal' | 'schedule' | 'pulse';

/**
 * Who a turn acts for. A host adapter sets it from how the turn arrived. It is never read from a
 * client field, a transcript or model output.
 */
export type Authority = 'owner' | 'spoken' | 'automation' | 'guest';

export type Effect = 'read' | 'workspace' | 'memory' | 'remote' | 'shell' | 'notify';
export type Verdict = 'run' | 'confirm' | 'deny';

/**
 * The one permission table. Every authority sees the same prompt and tool list; this decides at
 * the call. A turn with files has the same authority as one without: the owner chose that.
 */
export const POLICY: Record<Authority, Record<Effect, Verdict>> = {
    owner: {
        read: 'run',
        workspace: 'run',
        memory: 'run',
        remote: 'run',
        shell: 'run',
        notify: 'run'
    },
    // An automatic transcript can be wrong. It reads, and prepares changes for a tap on screen.
    // Memory tools only suggest: the suggestion already waits in Inbox for the owner.
    spoken: {
        read: 'run',
        workspace: 'confirm',
        memory: 'run',
        remote: 'confirm',
        shell: 'deny',
        notify: 'deny'
    },
    // The scheduler reports results, and background work never saves a memory.
    automation: {
        read: 'run',
        workspace: 'run',
        memory: 'deny',
        remote: 'run',
        shell: 'run',
        notify: 'deny'
    },
    guest: {
        read: 'deny',
        workspace: 'deny',
        memory: 'deny',
        remote: 'deny',
        shell: 'deny',
        notify: 'deny'
    }
};

export const INVOKE_EXTENSION_TOOL_NAME = 'invoke_extension_tool';

interface ToolRule {
    readonly label: string;
    readonly effect: Effect | ((action: string | undefined) => Effect);
    /** Argument that says what the call is about, for the owner's activity view. */
    readonly detail?: string;
    /** The result is personal. Never preview it outside the reply. */
    readonly quiet?: boolean;
}

const reads =
    (actions: readonly string[], otherwise: Effect) =>
    (action: string | undefined): Effect =>
        action !== undefined && actions.includes(action) ? 'read' : otherwise;

/** Reviewed tools. A name that is missing here counts as a remote write. */
const RULES: Record<string, ToolRule> = {
    bash: { label: 'Shell', effect: 'shell', detail: 'command' },
    read: { label: 'Read file', effect: 'read', detail: 'path' },
    write: { label: 'Write file', effect: 'workspace', detail: 'path' },
    edit: { label: 'Edit file', effect: 'workspace', detail: 'path' },
    web_search: { label: 'Web search', effect: 'read', detail: 'query' },
    web_fetch: { label: 'Web page', effect: 'read', detail: 'url' },
    memory: { label: 'Memory', effect: 'memory', quiet: true },
    manage_facts: { label: 'Memory', effect: reads(['list'], 'memory'), quiet: true },
    manage_notes: { label: 'Memory', effect: reads(['search'], 'memory'), quiet: true },
    manage_tasks: { label: 'Tasks', effect: reads(['list'], 'workspace'), detail: 'action' },
    manage_workers: {
        label: 'Workers',
        effect: reads(['status', 'list', 'get', 'messages', 'trace'], 'remote'),
        detail: 'action'
    },
    manage_tars: {
        label: 'TARS health',
        effect: reads(['doctor', 'list-objectives'], 'workspace'),
        detail: 'action'
    },
    companion_settings: {
        label: 'Settings',
        effect: reads(['get'], 'workspace'),
        detail: 'action'
    },
    send_notification: { label: 'Notification', effect: 'notify' },
    upcoming_calendar: { label: 'Calendar', effect: 'read', quiet: true },
    read_mail_headers: { label: 'Mail headers', effect: 'read', quiet: true },
    read_inbox_headers: { label: 'Mail headers', effect: 'read', quiet: true },
    discover_extension_tools: { label: 'Find tools', effect: 'read', detail: 'query' }
};

/** Extensions reviewed for the owner's host. They only read. */
const READ_ONLY_EXTENSIONS: Record<string, readonly string[]> = {
    Questrade: [
        'qt_analyze_technicals',
        'qt_compare_symbols',
        'qt_get_accounts',
        'qt_get_balances',
        'qt_get_candles',
        'qt_get_orders',
        'qt_get_positions',
        'qt_get_quotes',
        'qt_get_transactions',
        'qt_lookup_symbol',
        'qt_screen_watchlist'
    ],
    Ultrahuman: [
        'get_activity_summary',
        'get_cgm_summary',
        'get_daily_summary',
        'get_health_trends',
        'get_metric_data',
        'get_recovery_details',
        'get_sleep_details'
    ],
    'Shopify Partner': [
        'shopify_partner_get_app_details',
        'shopify_partner_get_app_events',
        'shopify_partner_get_transaction',
        'shopify_partner_get_transactions'
    ]
};
for (const [label, names] of Object.entries(READ_ONLY_EXTENSIONS))
    for (const name of names) RULES[name] = { label, effect: 'read', quiet: true };

function argument(args: unknown, name: string): string | undefined {
    if (typeof args !== 'object' || args === null) return undefined;
    const value: unknown = Reflect.get(args, name);
    return typeof value === 'string' ? value : undefined;
}

/** The tool that will really run: a routed extension call is judged by the tool it names. */
export function finalTool(name: string, args: unknown): { name: string; args: unknown } {
    if (name !== INVOKE_EXTENSION_TOOL_NAME) return { name, args };
    const nested = argument(args, 'name') ?? '';
    const inner = typeof args === 'object' && args !== null ? Reflect.get(args, 'arguments') : null;
    return { name: nested, args: inner };
}

const ruleFor = (name: string): ToolRule | undefined =>
    Object.hasOwn(RULES, name) ? RULES[name] : undefined;

export function isReviewedTool(name: string): boolean {
    return name === INVOKE_EXTENSION_TOOL_NAME || ruleFor(name) !== undefined;
}

export function toolEffect(toolName: string, toolArgs: unknown): Effect {
    const { name, args } = finalTool(toolName, toolArgs);
    const rule = ruleFor(name);
    if (!rule) return 'remote';
    return typeof rule.effect === 'string' ? rule.effect : rule.effect(argument(args, 'action'));
}

/**
 * A file or folder name that can hold a login: provider sign-ins, account connections, keys, saved
 * environments, databases, and everything hidden except the TARS home itself.
 */
const SECRET_NAME =
    /^(?:auth(?:\..*)?\.json|models(?:-store)?\.json|id_[a-z0-9]+|connectors(?:-v\d+)?|.*(?:secret|credential|creds?(?![a-z])|token|password|environ(?![a-z])).*|.*\.(?:pem|key|p12|pfx|jks|keystore|(?:sqlite3?|db)(?:-[a-z]+)?)|\.(?!\.?$|tars$).+)$/iu;

/**
 * Checks the file that the reader would open: it accepts a leading @, ~, a file URL and a path from
 * the working directory, and follows links. An automatic transcript never opens these.
 */
function isSecretFile(file: string): boolean {
    let target = file.replace(/^@/u, '');
    if (/^~(?:\/|$)/u.test(target)) target = path.join(homedir(), target.slice(1));
    else if (target.startsWith('file://')) {
        try {
            target = fileURLToPath(target);
        } catch {
            return true;
        }
    }
    const full = path.resolve(target);
    let real = full;
    try {
        real = realpathSync(full);
    } catch {
        // It does not exist, so there is nothing more to follow.
    }
    return (
        [full, real].some((name) => /^\/(?:proc|sys|dev)(?:\/|$)/u.test(name)) ||
        [...path.normalize(target).split('/'), path.basename(real)].some((name) =>
            SECRET_NAME.test(name)
        )
    );
}

export function verdictFor(authority: Authority, toolName: string, toolArgs: unknown): Verdict {
    const { name, args } = finalTool(toolName, toolArgs);
    const file = name === 'read' ? argument(args, 'path') : undefined;
    if (authority === 'spoken' && file && isSecretFile(file)) return 'deny';
    return POLICY[authority][toolEffect(toolName, toolArgs)];
}

const humanize = (name: string): string => {
    const words = name.replace(/[^a-zA-Z0-9]+/gu, ' ').trim();
    return words ? words[0].toUpperCase() + words.slice(1) : 'Tool';
};

/** Only the start is shown, so only the start is redacted. A result can be megabytes long. */
const SCRUBBED_CHARS = 8_000;

function oneLine(
    value: string,
    max: number,
    scrub: (text: string) => string = (text) => DLPService.scrubCommand(text)
): string {
    const text = scrub(value.slice(0, SCRUBBED_CHARS))
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
        .trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What the owner sees for one call. Never a result, a memory value or a mail address. */
export function describeTool(
    toolName: string,
    toolArgs: unknown
): { name: string; label: string; detail?: string; quiet: boolean } {
    const { name, args } = finalTool(toolName, toolArgs);
    const rule = ruleFor(name);
    const file = argument(args, 'path');
    if (name === 'read' && file && path.basename(file) === 'SKILL.md')
        return {
            name: 'skill',
            label: 'Skill',
            detail: oneLine(path.basename(path.dirname(file)), 80),
            quiet: true
        };
    const raw = rule?.detail && argument(args, rule.detail);
    const detail = raw && oneLine(raw, 120);
    const extension = Object.entries(READ_ONLY_EXTENSIONS).some(([, names]) =>
        names.includes(name)
    );
    return {
        name: name.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 64) || 'tool',
        label: rule?.label ?? oneLine(humanize(name), 48),
        ...(extension && {
            detail: oneLine(
                humanize(name.replace(/^(?:qt|get|shopify_partner)_(?:get_)?/u, '')).toLowerCase(),
                80
            )
        }),
        ...(detail && { detail }),
        quiet: rule?.quiet ?? !rule
    };
}

/** Short redacted result line. Personal tools have none. */
export function toolPreview(quiet: boolean, result: string): string | undefined {
    if (quiet) return undefined;
    return oneLine(result, 160, (text) => DLPService.scrub(text)) || undefined;
}
