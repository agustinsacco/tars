import { createContext, useContext } from 'react';
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import type { SpokenPart } from './replies';

declare global {
    interface Window {
        __TARS_MOBILE__?: boolean;
        __TARS_UPDATES__?: boolean;
        ReactNativeWebView?: { postMessage: (message: string) => void };
    }
}
export const mobile = window.__TARS_MOBILE__ === true;
export function native(
    message: { type: 'haptic' | 'logout' | 'updates' } | { type: 'audio'; active: boolean }
) {
    if (mobile) window.ReactNativeWebView?.postMessage(JSON.stringify(message));
}
export interface Host {
    version: 2;
    trustedSessions?: boolean;
    host: string;
    fingerprint: string;
}
export interface Session {
    token: string;
    deviceId: string;
    fingerprint: string;
}
export interface TrustedSession {
    trusted: true;
    deviceId: string;
    fingerprint: string;
}
export type WebSession = Session | TrustedSession;
export interface Settings {
    personality?: import('../../../src/companion/personality').Personality;
    recognition?: 'auto' | 'en' | 'es';
    name: string;
    tone: string;
    detail: string;
    quiet: boolean;
    zone: string;
    model: string;
    models: string[];
    connections: { name: string; status: string }[];
}
export interface Attachment {
    name: string;
    mime: string;
    data: string;
}
/** One tool call. The host redacts and shortens the text, and leaves out personal results. */
export interface ToolCard {
    name: string;
    label: string;
    state: 'running' | 'done' | 'failed' | 'cancelled';
    /** Final duration, or the time so far when the turn was read while running. */
    elapsedMs: number;
    summary?: string;
    /** What it was called with, such as a command or a file. */
    detail?: string;
    /** The first line of the result. */
    preview?: string;
}
/** A memory the turn saved without asking. `changed`: it was edited since. */
export interface SavedNote {
    id: string;
    revision: number;
    /** Empty once it was removed: the host keeps no copy of the words. */
    text: string;
    state: 'saved' | 'undone' | 'changed';
    /** The memory that this one replaced. Undo brings it back. */
    was?: string;
}
export interface Message {
    /** On the last message of the turn that saved them. */
    saved?: SavedNote[];
    files?: Pick<Attachment, 'name' | 'mime'>[];
    /** Tool cards of the turn, on its last shared message only. */
    tools?: ToolCard[];
    /** Surface that sent the turn, or what wrote an alert: `pulse` or `schedule`. */
    origin?: string;
    /** Name of another agent that sent it. */
    from?: string;
    /** On the user message of a turn that ended without a reply. */
    outcome?: 'failed' | 'cancelled';
    id: string;
    role: 'user' | 'assistant';
    text: string;
    at: string;
}
export interface Turn {
    metrics?: {
        mode: 'voice' | 'text';
        elapsedMs: number;
        firstTextMs?: number;
        inputTokens: number;
        cachedTokens?: number;
        outputTokens: number;
        toolCalls: number;
    };
    partial?: string;
    activity?: string;
    tools?: ToolCard[];
    /** Live voice: what to read aloud so far, in order. */
    speech?: SpokenPart[];
    id: string;
    state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
    text: string;
}
export interface Item {
    id: string;
    kind?: string;
    title: string;
    detail: string;
    state: string;
    at: string;
}
export interface Task {
    id: string;
    title: string;
    prompt: string;
    schedule: string;
    nextRun: string;
    kind?: 'agent' | 'reminder';
    mode: string;
    enabled: boolean;
}
export interface CalendarEvent {
    accountId: string;
    provider: 'google' | 'microsoft';
    id: string;
    title: string;
    start: string;
    end: string;
    allDay: boolean;
    sourceTimeZone?: string;
}
export interface CalendarSource {
    provider: CalendarEvent['provider'];
    name: string;
    accountId?: string;
    accountLabel?: string;
    status: string;
    operations: string[];
    checkedAt?: string;
    lastReadAt?: string;
    detail?: string;
    complete: boolean;
}
export interface CalendarSnapshot {
    tasks: Task[];
    events: CalendarEvent[];
    sources: CalendarSource[];
    from?: string;
    to?: string;
}
export interface Version {
    value: string;
    revision: number;
    source: string;
}
export interface Memory extends Version {
    id: string;
    kind: string;
    scope: string;
}
export interface Device {
    current?: boolean;
    id: string;
    name: string;
}
export interface BrowserState {
    state: string;
    url: string;
    title: string;
}
interface Snapshot {
    settings: Settings;
    activity: {
        available: boolean;
        workers: { name: string; id: string; state: string; updatedAt: string }[];
    };
    history: { messages: Message[]; more?: boolean };
    inbox: { items: Item[] };
    calendar: CalendarSnapshot;
    memory: { memories: Memory[] };
    devices: { devices: Device[] };
    browser: BrowserState;
}
export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number
    ) {
        super(message);
    }
}
export function resource(base: string, id: string) {
    if (!id || id === '.' || id === '..') throw Error('Invalid identifier');
    return `${base}/${encodeURIComponent(id)}`;
}
export class Client {
    private revoked = false;
    constructor(
        private session: WebSession | null,
        private offline: () => void,
        private expired: () => void
    ) {}
    async revokeTrusted() {
        if (!this.revoked && this.session && 'trusted' in this.session)
            await this.request(resource('devices', this.session.deviceId), 'DELETE');
    }
    async request<T>(
        path: string,
        method = 'GET',
        body?: unknown,
        signal?: AbortSignal,
        enrollTrusted = false
    ): Promise<T> {
        const headers = new Headers();
        const auth = path !== 'hello' && !path.startsWith('pair/');
        if (auth && !mobile) {
            if (!this.session) throw Error('Pair this device first.');
            if ('trusted' in this.session) headers.set('X-Tars-Trusted', this.session.deviceId);
            else headers.set('Authorization', `Bearer ${this.session.token}`);
        }
        if (!mobile && path === 'pair/claim' && enrollTrusted)
            headers.set('X-Tars-Trusted', 'enroll');
        const trusted = headers.has('X-Tars-Trusted');
        if (trusted && (!window.isSecureContext || location.protocol !== 'https:'))
            throw Error('Trusted devices require private HTTPS.');
        const audio = body instanceof Blob;
        if (body !== undefined)
            headers.set('Content-Type', audio ? 'audio/wav' : 'application/json');
        // Let the gateway's 15-second packet deadline settle before attempting Piper.
        const speechRead = path === 'studio/stream' || path === 'studio/next';
        const timeout = AbortSignal.timeout(
            path.startsWith('voice/')
                ? 90000
                : speechRead
                  ? 22000
                  : path === 'realtime/intelligence'
                    ? 35000
                    : 15000
        );
        let response: Response;
        try {
            response = await fetch(`/v2/${path}`, {
                method,
                headers,
                body: audio ? body : JSON.stringify(body),
                cache: 'no-store',
                redirect: 'error',
                credentials: trusted ? 'same-origin' : 'omit',
                referrerPolicy: trusted ? 'same-origin' : 'no-referrer',
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout
            });
        } catch (error) {
            if (signal?.aborted) throw error;
            if (path === 'realtime/intelligence' && timeout.aborted)
                throw new ApiError('Live intelligence timed out.', 504);
            if (speechRead && timeout.aborted) throw new ApiError('Speech timed out.', 504);
            // Held turn updates are dropped whenever a phone sleeps or changes networks.
            if (path !== 'diagnostics' && path !== 'events') this.offline();
            throw new ApiError('Could not reach the host. Check your private connection.', 0);
        }
        if (!response.ok) {
            if (auth && response.status === 401) this.expired();
            const issue = await response.json().catch(() => null);
            throw new ApiError(
                typeof issue?.error === 'string'
                    ? issue.error
                    : `Host returned ${response.status}.`,
                response.status
            );
        }
        if (
            trusted &&
            this.session &&
            method === 'DELETE' &&
            path === resource('devices', this.session.deviceId)
        )
            this.revoked = true;
        if (path === 'voice/speak') return (await response.arrayBuffer()) as T;
        if (response.status === 204) return undefined as T;
        return (await response.json()) as T;
    }
}
export interface AppContext {
    api: Client;
    host: Host;
    online: boolean;
    logout: () => void;
    deviceId?: string;
    trusted?: boolean;
}
export const Connection = createContext<AppContext | null>(null);
export function useConnection() {
    return useContext(Connection)!;
}
export function useSnapshot<K extends keyof Snapshot>(
    path: K,
    interval: number | false = false,
    active = true
) {
    const { api, online } = useConnection();
    return useQuery({
        queryKey: [path],
        queryFn: ({ signal }) => api.request<Snapshot[K]>(path, 'GET', undefined, signal),
        enabled: online && active,
        refetchInterval: interval
    });
}
export function useWrite(path: keyof Snapshot, onSuccess?: () => void) {
    const { api, online } = useConnection(),
        cache = useQueryClient();
    return useMutation({
        mutationFn: ({
            method = 'POST',
            id,
            body
        }: {
            method?: 'PATCH' | 'DELETE' | 'POST';
            id?: string;
            body?: unknown;
        }) => {
            if (!online || !navigator.onLine) throw Error('Reconnect before making changes.');
            return api.request(id ? resource(path, id) : path, method, body);
        },
        onSettled: () => cache.invalidateQueries({ queryKey: [path] }),
        onSuccess
    });
}
