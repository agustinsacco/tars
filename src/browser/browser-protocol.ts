import { approvedHttpsUrl } from './browser-policy.js';
import { type BrowserState, type BrowserStatus } from './browser-session.js';

export const BROWSER_PATH = '/v2/browser';
export const BROWSER_MESSAGE_BYTES = 4096;

export type BrowserCommand =
    { action: 'start'; url: string } | { action: 'pause' | 'resume' | 'stop' };

export function parseBrowserRequest(
    method: string,
    path: string,
    body: unknown
): BrowserCommand | undefined {
    if (path !== BROWSER_PATH || (method !== 'GET' && method !== 'POST'))
        throw new Error('Invalid browser request.');
    if (method === 'GET') return;
    if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        !Object.hasOwn(body, 'action')
    ) {
        throw new Error('Invalid browser request.');
    }
    const { action, url } = body as Record<string, unknown>;
    if (action === 'start') {
        if (
            Object.keys(body).some((key) => key !== 'action' && key !== 'url') ||
            typeof url !== 'string'
        ) {
            throw new Error('Starting the browser requires an approved HTTPS URL.');
        }
        const target = approvedHttpsUrl(url);
        if (!target || url.includes('?') || url.includes('#')) {
            throw new Error(
                'Browser start URL must be HTTPS without credentials, query, or fragment.'
            );
        }
        return { action, url: target.href };
    }
    if (
        (action !== 'pause' && action !== 'resume' && action !== 'stop') ||
        Object.keys(body).length !== 1
    ) {
        throw new Error('Invalid browser request.');
    }
    return { action };
}

const redactedStates = new Set<BrowserState>([
    'starting',
    'paused',
    'blocked',
    'stopping',
    'stopped',
    'disabled',
    'unavailable'
]);

export function parseBrowserStatus(payload: unknown): BrowserStatus {
    if (payload && typeof payload === 'object') {
        const { state, url, title } = payload as BrowserStatus;
        if (redactedStates.has(state)) return { state, url: '', title: '' };
        if (state === 'running' && typeof url === 'string') {
            const target = approvedHttpsUrl(url);
            if (target?.origin === url && target.hostname === title) return { state, url, title };
        }
    }
    throw new Error('Browser service returned an invalid status.');
}
