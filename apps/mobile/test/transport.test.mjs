/* global URL, EventTarget, Request, Response, DOMException, btoa, atob, setImmediate, Buffer, AbortController, Event, CustomEvent, setTimeout, clearTimeout */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(
    new URL('../modules/tars-companion/assets/transport.js', import.meta.url),
    'utf8'
);
const origin = 'https://stark.example';

function page(capture = null) {
    const window = new EventTarget();
    window.top = window;
    Object.assign(window, { setTimeout, clearTimeout });
    const messages = [];
    const bridge = { postMessage: (text) => messages.push(JSON.parse(text)) };
    window.ReactNativeWebView = bridge;
    const mediaDevices = { getUserMedia: capture };
    const document = Object.assign(new EventTarget(), {
        hidden: false,
        querySelectorAll: () => []
    });
    class BrowserRequest extends Request {
        constructor(input, init) {
            super(typeof input === 'string' ? new URL(input, origin) : input, init);
        }
    }
    runInNewContext(source, {
        window,
        location: { origin },
        navigator: { mediaDevices },
        document,
        Request: BrowserRequest,
        URL,
        Response,
        DOMException,
        CustomEvent,
        btoa,
        atob
    });
    const reply = (data) => bridge.onmessage({ data: JSON.stringify(data) });
    return { window, messages, reply, mediaDevices, document };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('injects before application code and passes JSON mutations without forwarding browser credentials', async () => {
    const { window, messages, reply } = page();
    assert.equal(window.__TARS_MOBILE__, true);
    const body = JSON.stringify({ name: 'Ángel', detail: '🛰' });
    const response = window.fetch('/v2/settings', {
        method: 'PATCH',
        body,
        headers: { 'Content-Type': 'application/json', Authorization: 'secret' }
    });
    await tick();
    assert.deepEqual(messages, [
        {
            type: 'fetch',
            id: 1,
            method: 'PATCH',
            path: '/v2/settings',
            contentType: 'application/json',
            body: Buffer.from(body).toString('base64')
        }
    ]);
    reply({ id: 1, body: messages[0].body, status: 200, contentType: 'application/json' });
    assert.deepEqual(await (await response).json(), JSON.parse(body));
});

test('preserves Gateway Inbox and Calendar projections for the mobile web client', async () => {
    const { window, messages, reply } = page();
    const at = '2026-09-23T21:00:00.000Z';
    const calendar = {
        tasks: [{ id: 'r', kind: 'reminder', mode: 'notify', enabled: true, nextRun: at }],
        events: [],
        sources: []
    };
    const inbox = {
        items: [
            { id: 'memory-proposal', kind: 'approval', state: 'pending' },
            { id: `task:${'a'.repeat(64)}`, kind: 'notice', state: 'delivered', reminder: true, at }
        ]
    };
    const reads = [window.fetch('/v2/calendar'), window.fetch('/v2/inbox')];
    await tick();
    for (const [path, projection] of [
        ['/v2/calendar', calendar],
        ['/v2/inbox', inbox]
    ]) {
        const { id, type, method, body } = messages.find((message) => message.path === path);
        assert.deepEqual({ type, method, body }, { type: 'fetch', method: 'GET', body: '' });
        reply({
            id,
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: Buffer.from(JSON.stringify(projection)).toString('base64')
        });
    }
    assert.deepEqual(await Promise.all(reads.map(async (read) => (await read).json())), [
        calendar,
        inbox
    ]);
});

test('round trips non-UTF8 voice bytes and routes out-of-order replies by id', async () => {
    const { window, messages, reply } = page();
    const wav = Buffer.alloc(100000, 0xff);
    const upload = window.fetch('/v2/voice/transcribe', {
        method: 'POST',
        body: wav,
        headers: { 'Content-Type': 'audio/wav' }
    });
    const download = window.fetch('/v2/voice/speak', { method: 'POST', body: '{}' });
    await tick();
    const posted = messages.find((message) => message.path.endsWith('transcribe'));
    assert.equal(posted.body, wav.toString('base64'));
    const other = messages.find((message) => message !== posted);
    reply({ id: other.id, body: posted.body, status: 200, contentType: 'audio/wav' });
    reply({ id: posted.id, body: '', status: 503, contentType: 'application/json' });
    assert.equal((await upload).status, 503);
    assert.deepEqual(Buffer.from(await (await download).arrayBuffer()), wav);
});

test('rejects non-API and offsite destinations without native messages', async () => {
    const { window, messages } = page();
    for (const path of [
        'https://other/v2/settings',
        'http://stark.example/v2/settings',
        'https://stark.example:81/v2/settings',
        '//evil/v2/settings',
        '/v2/../admin',
        '/v2/settings#token'
    ]) {
        await assert.rejects(window.fetch(path));
    }
    assert.equal(messages.length, 0);
});

test('aborts pending fetch and ignores a late native result', async () => {
    const { window, messages, reply } = page();
    const controller = new AbortController();
    const pending = window.fetch('/v2/history', { signal: controller.signal });
    await tick();
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual(messages[1], { type: 'abort', id: 1 });
    reply({ id: 1, status: 200, body: '', contentType: 'application/json' });
});

test('focus loss stops active and newly granted microphone streams', async () => {
    let stopped = 0;
    const track = { stop: () => stopped++, addEventListener: () => {} };
    const { window, mediaDevices } = page(async () => ({ getTracks: () => [track] }));
    await mediaDevices.getUserMedia({ audio: true });
    const pending = mediaDevices.getUserMedia({ audio: true });
    window.dispatchEvent(new Event('tars:interrupt'));
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(stopped, 2);
});

test('hiding the document stops playback and rejects capture even across an immediate return', async () => {
    let captures = 0;
    let stopped = 0;
    let paused = 0;
    const { document, mediaDevices, window } = page(async () => {
        captures++;
        const track = { stop: () => stopped++, addEventListener() {} };
        return { active: true, getTracks: () => [track] };
    });
    document.querySelectorAll = () => [{ pause: () => paused++ }];
    const record = () => mediaDevices.getUserMedia({ audio: true });
    await record();
    const pending = record();
    document.hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    const hidden = record();
    document.hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await assert.rejects(hidden, { name: 'AbortError' });
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual({ captures, stopped, paused }, { captures: 2, stopped: 2, paused: 1 });
    await record();
    window.dispatchEvent(new Event('pagehide'));
    assert.deepEqual({ captures, stopped, paused }, { captures: 3, stopped: 3, paused: 2 });
});

function duplexPage() {
    const context = page();
    const events = [];
    // Details are created in the page realm; compare plain copies.
    context.window.addEventListener('tars:duplex', (event) =>
        events.push(JSON.parse(JSON.stringify(event.detail)))
    );
    const native = (event) => context.reply(event);
    const commands = () => context.messages.filter((message) => message.type === 'duplex');
    return { ...context, events, native, commands, duplex: context.window.__tarsDuplex };
}

test('exposes one frozen duplex bridge whose socket events follow the native socket', () => {
    const { window, events, native, commands, duplex } = duplexPage();
    assert.deepEqual(Object.keys(duplex).sort(), [
        'close',
        'drain',
        'flush',
        'open',
        'play',
        'send',
        'startAudio',
        'stopAudio'
    ]);
    assert.ok(Object.isFrozen(duplex));
    assert.throws(() => {
        window.__tarsDuplex = null;
    }, TypeError);
    assert.equal(window.__tarsDuplex, duplex);
    duplex.send('{"id":"early"}');
    duplex.open();
    duplex.send('{"id":"before-open"}');
    native({ duplex: 'message', socket: 1, text: 'early' });
    native({ duplex: 'open', socket: 1 });
    const ticket = JSON.stringify({ id: 'session', ticket: 'abc' });
    duplex.send(ticket);
    native({ duplex: 'message', socket: 1, text: '{"ready":true}' });
    native({ duplex: 'message', socket: 1, text: { not: 'text' } });
    native({ duplex: 'close', socket: 1 });
    native({ duplex: 'message', socket: 1, text: 'late' });
    duplex.send('{"seq":0}');
    assert.deepEqual(commands(), [
        { type: 'duplex', op: 'open', socket: 1 },
        { type: 'duplex', op: 'send', socket: 1, text: ticket }
    ]);
    assert.deepEqual(events, [
        { type: 'open' },
        { type: 'message', text: '{"ready":true}' },
        { type: 'close' }
    ]);
});

test('closing or replacing a socket silences every later event from it', () => {
    const { events, native, commands, duplex } = duplexPage();
    duplex.open();
    native({ duplex: 'open', socket: 1 });
    duplex.open();
    native({ duplex: 'message', socket: 1, text: 'stale' });
    native({ duplex: 'close', socket: 1 });
    native({ duplex: 'open', socket: 2 });
    duplex.close();
    duplex.close();
    native({ duplex: 'message', socket: 2, text: 'after close' });
    native({ duplex: 'close', socket: 2 });
    assert.deepEqual(
        commands().map(({ op, socket }) => [op, socket]),
        [
            ['open', 1],
            ['close', 1],
            ['open', 2],
            ['close', 2]
        ]
    );
    assert.deepEqual(events, [{ type: 'open' }, { type: 'open' }]);
});

test('native audio starts only on request and fences frames after stopAudio', () => {
    const { events, native, commands, duplex } = duplexPage();
    const frame = Buffer.alloc(960).toString('base64');
    duplex.play(frame);
    duplex.startAudio();
    duplex.startAudio();
    duplex.play(frame);
    native({ duplex: 'pcm', capture: 1, text: frame });
    native({ duplex: 'audioReady', capture: 1, text: 'aec' });
    native({ duplex: 'pcm', capture: 1, text: frame });
    duplex.play(frame);
    duplex.flush();
    duplex.stopAudio();
    native({ duplex: 'pcm', capture: 1, text: frame });
    native({ duplex: 'audioError', capture: 1, text: 'unavailable' });
    duplex.play(frame);
    duplex.startAudio();
    native({ duplex: 'audioError', capture: 2, text: 'permission' });
    native({ duplex: 'audioReady', capture: 2 });
    assert.deepEqual(
        commands().map(({ op, capture }) => [op, capture]),
        [
            ['startAudio', 1],
            ['play', 1],
            ['flush', 1],
            ['stopAudio', 1],
            ['startAudio', 2]
        ]
    );
    assert.equal(commands()[1].pcm, frame);
    assert.deepEqual(events, [
        { type: 'audioReady', text: 'aec' },
        { type: 'pcm', text: frame },
        { type: 'audioError', text: 'permission' }
    ]);
});

test('drain accepts only the current capture and token, never a stale success', async () => {
    const { duplex, native, commands, events } = duplexPage();
    await assert.rejects(duplex.drain(), { name: 'InvalidStateError' });
    duplex.startAudio();
    native({ duplex: 'audioReady', capture: 1 });
    const first = duplex.drain();
    assert.deepEqual(commands().at(-1), { type: 'duplex', op: 'drain', capture: 1, token: 1 });
    duplex.flush();
    await assert.rejects(first, { name: 'AbortError' });
    let complete = false;
    const next = duplex.drain().then(() => (complete = true));
    await assert.rejects(duplex.drain(), { name: 'InvalidStateError' });
    native({ duplex: 'drained', capture: 1, token: 1 });
    native({ duplex: 'drained', capture: 2, token: 2 });
    await tick();
    assert.equal(complete, false);
    native({ duplex: 'drained', capture: 1, token: 2 });
    await next;
    assert.equal(complete, true);
    assert.deepEqual(events, [{ type: 'audioReady' }]);
    const dropped = duplex.drain();
    native({ duplex: 'drainFailed', capture: 1, token: 3 });
    await assert.rejects(dropped, { name: 'AbortError' });
});

test('drain is bounded and cannot outlive stop, interruption or capture failure', async () => {
    for (const reason of ['timeout', 'stop', 'interrupt', 'failure']) {
        const { window, duplex, native, commands } = duplexPage();
        let expire;
        window.setTimeout = (fn, ms) => {
            assert.equal(ms, 2500);
            expire = fn;
        };
        duplex.startAudio();
        native({ duplex: 'audioReady', capture: 1 });
        const pending = duplex.drain();
        if (reason === 'timeout') expire();
        if (reason === 'stop') duplex.stopAudio();
        if (reason === 'interrupt') window.dispatchEvent(new Event('tars:interrupt'));
        if (reason === 'failure') native({ duplex: 'audioError', capture: 1 });
        native({ duplex: 'drained', capture: 1, token: 1 });
        await assert.rejects(pending, { name: 'AbortError' });
        assert.equal(commands().filter((m) => m.op === 'startAudio').length, 1);
    }
});

test('an interrupt closes the socket and microphone once and never restarts capture', () => {
    const { window, document, events, native, commands, duplex } = duplexPage();
    duplex.open();
    native({ duplex: 'open', socket: 1 });
    duplex.startAudio();
    native({ duplex: 'audioReady', capture: 1 });
    window.dispatchEvent(new Event('tars:interrupt'));
    document.hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    native({ duplex: 'pcm', capture: 1, text: 'AAAA' });
    native({ duplex: 'message', socket: 1, text: 'late' });
    native({ duplex: 'close', socket: 1 });
    assert.deepEqual(
        commands().map(({ op }) => op),
        ['open', 'startAudio', 'close', 'stopAudio']
    );
    assert.deepEqual(events, [
        { type: 'open' },
        { type: 'audioReady' },
        { type: 'close' },
        { type: 'audioError', text: 'interrupted' }
    ]);
});

test('duplex events never resolve a pending fetch with the same number', async () => {
    const { window, messages, native, events, duplex } = duplexPage();
    const pending = window.fetch('/v2/realtime/status');
    await tick();
    duplex.open();
    native({ duplex: 'close', socket: 1, id: messages[0].id });
    native({
        id: messages[0].id,
        status: 200,
        contentType: 'application/json',
        body: btoa('{"stream":1}')
    });
    assert.deepEqual(await (await pending).json(), { stream: 1 });
    assert.deepEqual(events, [{ type: 'close' }]);
});
