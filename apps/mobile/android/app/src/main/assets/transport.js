/* global window, btoa, atob, Response, Request, URL, location, DOMException, navigator, document */
// Installed at document start only for the pinned HTTPS origin. No credentials enter JS.
(() => {
    'use strict';
    if (window !== window.top) return;
    const bridge = window.ReactNativeWebView;
    const pending = new Map();
    const streams = new Set();
    let sequence = 0;
    const encode = (buffer) => {
        const bytes = new Uint8Array(buffer);
        let text = '';
        for (let i = 0; i < bytes.length; i += 8192) {
            text += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        return btoa(text);
    };
    bridge.onmessage = (event) => {
        const response = JSON.parse(event.data);
        const entry = pending.get(response.id);
        if (!entry) return;
        pending.delete(response.id);
        entry.cleanup();
        if (response.error) {
            entry.reject(new TypeError('Private host unavailable'));
            return;
        }
        const bytes = Uint8Array.from(atob(response.body), (c) => c.charCodeAt(0));
        entry.resolve(
            new Response(bytes.length ? bytes : null, {
                status: response.status,
                headers: { 'Content-Type': response.contentType }
            })
        );
    };
    window.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (
            url.origin !== location.origin ||
            !url.pathname.startsWith('/v2/') ||
            url.username ||
            url.password ||
            url.hash
        ) {
            throw new TypeError('Only same-origin Tars API requests are allowed');
        }
        const body = await request.arrayBuffer();
        if (body.byteLength > 8 * 1024 * 1024)
            throw new RangeError('Voice clip or request too large');
        const id = ++sequence;
        const signal = request.signal;
        return new Promise((resolve, reject) => {
            function abort() {
                pending.delete(id);
                reject(new DOMException('Request cancelled', 'AbortError'));
                bridge.postMessage(JSON.stringify({ type: 'abort', id }));
            }
            if (signal.aborted) return abort();
            const cleanup = () => signal.removeEventListener('abort', abort);
            signal.addEventListener('abort', abort, { once: true });
            pending.set(id, { resolve, reject, cleanup });
            try {
                bridge.postMessage(
                    JSON.stringify({
                        type: 'fetch',
                        id,
                        path: url.pathname + url.search,
                        method: request.method,
                        contentType: request.headers.get('content-type') || '',
                        body: encode(body)
                    })
                );
            } catch (error) {
                pending.delete(id);
                cleanup();
                reject(error);
            }
        });
    };
    const media = navigator.mediaDevices;
    let generation = 0;
    if (media?.getUserMedia) {
        const capture = media.getUserMedia.bind(media);
        media.getUserMedia = async (options) => {
            if (document.hidden) throw new DOMException('Capture interrupted', 'AbortError');
            const current = generation;
            const stream = await capture(options);
            if (document.hidden || generation !== current) {
                stream.getTracks().forEach((track) => track.stop());
                throw new DOMException('Capture interrupted', 'AbortError');
            }
            for (const previous of streams) if (!previous.active) streams.delete(previous);
            streams.add(stream);
            stream
                .getTracks()
                .forEach((track) => track.addEventListener('ended', () => streams.delete(stream)));
            return stream;
        };
    }
    function interrupt() {
        generation++;
        for (const stream of streams) stream.getTracks().forEach((track) => track.stop());
        streams.clear();
        document.querySelectorAll('audio,video').forEach((player) => player.pause());
    }
    window.addEventListener('tars:interrupt', interrupt);
    window.addEventListener('pagehide', interrupt);
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) interrupt();
    });
    Object.defineProperty(window, '__TARS_MOBILE__', { value: true });
})();
