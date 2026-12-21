export { FrameClock } from './frameClock';

export interface NativeDuplex {
    open(): void;
    send(text: string): void;
    close(): void;
    startAudio(): void;
    play(pcm: string): void;
    flush(): void;
    stopAudio(): void;
}

declare global {
    interface Window {
        __tarsDuplex?: NativeDuplex;
    }
}

export interface Frame {
    seq: number;
    pcm: string;
    ms: number;
    partial?: string;
    final?: string;
    speaking: boolean;
    skipped?: boolean;
}

type NativeEvent = { type: string; text?: string };

/** Android owns TLS, microphone capture and focus. Never expose a bearer or a configurable URL to the page. */
export class DuplexLink {
    private socket?: WebSocket;
    private closed = false;
    private ready = false;
    private onOpen?: () => void;
    private onReady?: () => void;
    private onAudio?: () => void;
    private reject?: () => void;
    private timer?: number;
    constructor(
        private readonly bridge: NativeDuplex | undefined,
        private readonly failure: (reason?: string) => void,
        private readonly frame: (reply: Frame) => void,
        private readonly mic: (pcm: string) => void
    ) {
        if (bridge) window.addEventListener('tars:duplex', this.event);
    }
    private event = (e: Event) => {
        if (this.closed) return;
        const { type, text } = (e as CustomEvent<NativeEvent>).detail;
        switch (type) {
            case 'open':
                this.onOpen?.();
                break;
            case 'audioReady':
                this.onAudio?.();
                break;
            case 'pcm':
                if (this.ready && text) this.mic(text);
                break;
            case 'message':
                this.message(text);
                break;
            case 'close':
                this.fail();
                break;
            case 'audioError':
                this.fail(text);
                break;
        }
    };
    private fail = (reason?: unknown) => {
        if (this.closed) return;
        this.close();
        this.failure(typeof reason === 'string' ? reason : undefined);
    };
    private message = (text: unknown) => {
        if (this.closed) return;
        try {
            if (typeof text !== 'string' || text.length > 65536) throw Error();
            const data = JSON.parse(text);
            if (!this.ready) {
                if (data?.ready !== true || !this.onReady || this.onOpen) throw Error();
                this.ready = true;
                this.onReady();
            } else this.frame(data);
        } catch {
            this.fail();
        }
    };
    private wait(start: (resolve: () => void) => void, ms: number) {
        return new Promise<void>((resolve, reject) => {
            if (this.closed) return reject(Error('Closed'));
            this.reject = () => reject(Error('Disconnected'));
            this.timer = window.setTimeout(this.fail, ms);
            start(() => {
                clearTimeout(this.timer);
                this.reject = undefined;
                resolve();
            });
        });
    }
    async capture() {
        if (!this.bridge) return;
        await this.wait((done) => {
            this.onAudio = done;
            this.bridge!.startAudio();
        }, 45000);
        this.onAudio = undefined;
    }
    connect(id: string, ticket: string) {
        return this.wait((done) => {
            this.onReady = done;
            this.onOpen = () => {
                this.onOpen = undefined;
                try {
                    this.send({ id, ticket });
                } catch {
                    this.fail();
                }
            };
            if (this.bridge) {
                this.bridge.open();
                return;
            }
            const url = new URL('/v2/realtime/socket', location.origin);
            url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
            const socket = (this.socket = new WebSocket(url.href));
            socket.onopen = () => this.onOpen?.();
            socket.onmessage = (e) => this.message(e.data);
            socket.onerror = socket.onclose = this.fail;
        }, 8000);
    }
    send(data: object) {
        if (this.closed) throw Error('Closed');
        const text = JSON.stringify(data);
        if (this.bridge) this.bridge.send(text);
        else this.socket!.send(text);
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.onOpen = this.onReady = this.onAudio = undefined;
        clearTimeout(this.timer);
        this.reject?.();
        window.removeEventListener('tars:duplex', this.event);
        if (this.socket) {
            this.socket.onclose =
                this.socket.onmessage =
                this.socket.onopen =
                this.socket.onerror =
                    null;
            this.socket.close();
        }
        try {
            this.bridge?.stopAudio();
        } catch {
            /* The native page may already be detached. */
        }
        try {
            this.bridge?.close();
        } catch {
            /* Never skip local cleanup on native failure. */
        }
    }
}
