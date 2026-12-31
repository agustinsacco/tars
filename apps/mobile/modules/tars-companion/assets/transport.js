/* global window, btoa, atob, Response, Request, URL, location, DOMException, navigator, document, CustomEvent */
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
        if (typeof response.duplex === 'string') return duplexEvent(response);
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
    // Native realtime socket and audio. Numbers fence every event, so nothing arrives after
    // close(), stopAudio(), a replacement or an interrupt. Raw audio and socket text are never logged.
    let socket = 0;
    let socketState = 'closed';
    let capture = 0;
    let captureState = 'idle';
    let drainId = 0;
    let draining;
    function finishDrain(ok = false) {
        if (!draining) return;
        window.clearTimeout(draining.timer);
        if (ok) draining.resolve();
        else draining.reject(new DOMException('Playback interrupted', 'AbortError'));
        draining = undefined;
    }
    const command = (message) => bridge.postMessage(JSON.stringify({ type: 'duplex', ...message }));
    const dispatch = (type, text) =>
        window.dispatchEvent(
            new CustomEvent('tars:duplex', {
                detail: text === undefined ? { type } : { type, text }
            })
        );
    function duplexEvent({ duplex: type, socket: id, capture: audio, text, token }) {
        if (text !== undefined && typeof text !== 'string') return;
        if (type === 'open' || type === 'message' || type === 'close') {
            if (id !== socket || socketState === 'closed') return;
            if (type === 'open' && socketState !== 'connecting') return;
            if (type === 'message' && (socketState !== 'open' || text === undefined)) return;
            socketState = type === 'close' ? 'closed' : 'open';
            dispatch(type, type === 'message' ? text : undefined);
        } else if (type === 'drained' || type === 'drainFailed') {
            if (captureState === 'ready' && audio === capture && token === drainId)
                finishDrain(type === 'drained');
        } else if (type === 'audioReady' || type === 'audioError' || type === 'pcm') {
            if (audio !== capture || captureState === 'idle') return;
            if (type === 'audioReady' && captureState !== 'starting') return;
            if (type === 'pcm' && (captureState !== 'ready' || text === undefined)) return;
            if (type === 'audioError') finishDrain();
            captureState = type === 'audioError' ? 'idle' : 'ready';
            dispatch(type, text);
        }
    }
    function closeDuplex() {
        if (socketState === 'closed') return false;
        socketState = 'closed';
        command({ op: 'close', socket });
        return true;
    }
    function stopAudio() {
        if (captureState === 'idle') return false;
        captureState = 'idle';
        finishDrain();
        command({ op: 'stopAudio', capture });
        return true;
    }
    Object.defineProperty(window, '__tarsDuplex', {
        value: Object.freeze({
            open() {
                closeDuplex();
                socket++;
                socketState = 'connecting';
                command({ op: 'open', socket });
            },
            send(text) {
                if (socketState === 'open' && typeof text === 'string')
                    command({ op: 'send', socket, text });
            },
            close() {
                closeDuplex();
            },
            // Call from the user's Talk action. Native asks for the microphone if needed.
            startAudio() {
                if (captureState !== 'idle') return;
                capture++;
                captureState = 'starting';
                command({ op: 'startAudio', capture });
            },
            play(pcm) {
                if (captureState === 'ready' && typeof pcm === 'string')
                    command({ op: 'play', capture, pcm });
            },
            drain() {
                return new Promise((resolve, reject) => {
                    if (captureState !== 'ready' || draining)
                        return reject(
                            new DOMException('Playback unavailable', 'InvalidStateError')
                        );
                    const token = ++drainId;
                    const timer = window.setTimeout(() => finishDrain(), 2500);
                    draining = { resolve, reject, timer };
                    command({ op: 'drain', capture, token });
                });
            },
            flush() {
                finishDrain();
                if (captureState === 'ready') command({ op: 'flush', capture });
            },
            stopAudio() {
                stopAudio();
            }
        })
    });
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
        // Release native capture and the socket, tell the page once, and never resume capture.
        if (closeDuplex()) dispatch('close');
        if (stopAudio()) dispatch('audioError', 'interrupted');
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
    Object.defineProperty(window, '__TARS_EXTENDED_SPEED__', { value: true });
})();
