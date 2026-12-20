import { type BrowserWindow, type OpenBrowserWindow } from './playwright-browser.js';

const SESSION_MS = 20 * 60_000;
const TAKEOVER_MS = 5 * 60_000;
export const BROWSER_POLICY_INTERVAL_MS = 2_000;

type Phase = 'starting' | 'running' | 'paused' | 'blocked' | 'stopping';
export type BrowserState = Phase | 'stopped' | 'disabled' | 'unavailable';

export interface BrowserStatus {
    state: BrowserState;
    url: string;
    title: string;
}

export function browserStatus(state: BrowserState): BrowserStatus {
    return { state, url: '', title: '' };
}

interface Session {
    target: URL;
    phase: Phase;
    controller?: AbortController;
    browser?: BrowserWindow;
    opening?: Promise<void>;
    closing?: Promise<void>;
    watchdog: NodeJS.Timeout;
    expiry: NodeJS.Timeout;
    takeover?: NodeJS.Timeout;
}

export class BrowserSession {
    #session?: Session;
    #ended: 'stopped' | 'unavailable' = 'stopped';

    constructor(
        private readonly home: string,
        private readonly open: (options: OpenBrowserWindow) => Promise<BrowserWindow>,
        private readonly readOrigins: () => Promise<ReadonlySet<string>>,
        private readonly hasPrivateDisplay: () => boolean
    ) {}

    status(): BrowserStatus {
        const current = this.#session;
        if (current?.phase === 'running') {
            // Origin and a derived label are not page-controlled metadata.
            return { state: 'running', url: current.target.origin, title: current.target.hostname };
        }
        return browserStatus(current?.phase ?? this.#ended);
    }

    get origin(): string | undefined {
        return this.#session?.target.origin;
    }

    async start(target: URL, approved: ReadonlySet<string>): Promise<BrowserStatus> {
        if (this.#session)
            throw new Error('Stop the current browser session before starting another.');
        if (!approved.has(target.origin))
            throw new Error('Browser origin is not operator-approved.');
        const session: Session = {
            target,
            phase: 'starting',
            expiry: setTimeout(() => void this.#finish(session, 'stopped'), SESSION_MS).unref(),
            watchdog: setInterval(() => {
                void this.readOrigins().then(
                    (origins) => {
                        if (!origins.has(session.target.origin))
                            void this.#finish(session, 'stopped');
                    },
                    () => {
                        void this.#finish(session, 'stopped');
                    }
                );
            }, BROWSER_POLICY_INTERVAL_MS).unref()
        };
        this.#session = session;
        return this.#open(session, false);
    }

    async pause(): Promise<BrowserStatus> {
        const session = this.#session;
        if (session?.phase === 'paused') return this.status();
        if (session?.phase !== 'running' && session?.phase !== 'blocked')
            throw new Error('No browser session is ready for takeover.');
        if (!this.hasPrivateDisplay())
            throw new Error('Private takeover requires an operator-configured local display.');
        return this.#open(session, true);
    }

    async resume(): Promise<BrowserStatus> {
        const session = this.#session;
        if (session?.phase !== 'paused' && session?.phase !== 'blocked')
            throw new Error('No browser session is paused.');
        return this.#open(session, false);
    }

    async stop(): Promise<BrowserStatus> {
        this.#ended = 'stopped';
        if (this.#session) {
            const session = this.#session;
            await this.#finish(session, 'stopped');
        }
        return this.status();
    }

    async #open(session: Session, privateTakeover: boolean): Promise<BrowserStatus> {
        const old = session.browser;
        session.phase = 'starting';
        session.controller?.abort();
        clearTimeout(session.takeover);
        const controller = new AbortController();
        session.controller = controller;
        const finishIfCurrent = (state: 'blocked' | 'stopped') => {
            if (session.controller === controller && !controller.signal.aborted)
                void this.#finish(session, state);
        };
        if (privateTakeover) {
            session.takeover = setTimeout(() => finishIfCurrent('stopped'), TAKEOVER_MS).unref();
        }
        let failed = false;
        session.opening = Promise.resolve().then(async () => {
            try {
                if (old) await old.close();
                controller.signal.throwIfAborted();
                session.browser = await this.open({
                    home: this.home,
                    target: session.target,
                    privateTakeover,
                    signal: controller.signal,
                    blocked: () => finishIfCurrent('blocked'),
                    lost: () => finishIfCurrent('stopped')
                });
                if (!controller.signal.aborted)
                    session.phase = privateTakeover ? 'paused' : 'running';
            } catch {
                failed = !controller.signal.aborted;
            }
        });
        await session.opening;
        if (failed) await this.#finish(session, 'unavailable');
        if (session.closing) await session.closing;
        return this.status();
    }

    async #finish(session: Session, target: 'blocked' | 'stopped' | 'unavailable'): Promise<void> {
        if (this.#session !== session) return;
        if (session.closing) {
            await session.closing;
            // Stop and policy revocation take precedence over a simultaneous scope pause.
            if (target === 'stopped' && this.#session === session)
                await this.#finish(session, target);
            return;
        }
        session.phase = 'stopping';
        session.controller?.abort();
        clearTimeout(session.takeover);
        session.closing = (async () => {
            await session.opening;
            try {
                await session.browser?.close();
            } catch {
                target = 'unavailable';
            }
            session.browser = undefined;
            session.opening = undefined;
            session.closing = undefined;
            if (target === 'blocked') {
                session.phase = 'blocked';
            } else {
                clearInterval(session.watchdog);
                clearTimeout(session.expiry);
                this.#ended = target;
                this.#session = undefined;
            }
        })();
        await session.closing;
    }
}
