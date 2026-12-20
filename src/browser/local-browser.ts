import { realpath } from 'node:fs/promises';
import { readBrowserOrigins } from './browser-policy.js';
import { type BrowserCommand } from './browser-protocol.js';
import { BrowserSession, browserStatus, type BrowserStatus } from './browser-session.js';
import { browserAvailable, browserDisplay, openBrowserWindow } from './playwright-browser.js';

const sessions = new Map<string, BrowserSession>();

// Called only in the browser service account, never from the gateway process.
export async function handleLocalBrowser(
    home: string,
    command: BrowserCommand | undefined,
    signal: AbortSignal
): Promise<BrowserStatus> {
    const canonical = await realpath(home).catch(() => undefined);
    if (!canonical) return browserStatus('disabled');
    let session = sessions.get(canonical);
    if (command?.action === 'stop' && session) return session.stop();
    const approval = await readBrowserOrigins(canonical).catch(() => undefined);
    if (session?.origin && !approval?.has(session.origin)) await session.stop();
    if (!approval?.size || !(await browserAvailable())) {
        if (session?.origin) await session.stop();
        const state = approval?.size === 0 ? 'disabled' : 'unavailable';
        if (!command || command.action === 'stop') return browserStatus(state);
        throw new Error(
            state === 'disabled'
                ? 'Browser is disabled by the operator.'
                : 'Browser setup is unavailable.'
        );
    }
    // Consult the map again after awaits: parallel starts must share the same profile writer.
    signal.throwIfAborted();
    session = sessions.get(canonical);
    if (command?.action === 'stop') return session ? session.stop() : browserStatus('stopped');
    if (!command) return session?.status() ?? browserStatus('stopped');
    if (command.action === 'start') {
        if (!session) {
            session = new BrowserSession(
                canonical,
                openBrowserWindow,
                () => readBrowserOrigins(canonical),
                () => Boolean(browserDisplay())
            );
            sessions.set(canonical, session);
        }
        return session.start(new URL(command.url), approval);
    }
    if (!session) throw new Error('No browser session is active.');
    if (session.origin && !approval.has(session.origin)) {
        await session.stop();
        throw new Error('Browser origin is no longer operator-approved.');
    }
    return command.action === 'pause' ? session.pause() : session.resume();
}

export async function stopLocalBrowser(home: string): Promise<void> {
    const canonical = await realpath(home).catch(() => undefined);
    if (canonical) await sessions.get(canonical)?.stop();
}
