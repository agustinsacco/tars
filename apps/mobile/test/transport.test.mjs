/* global URL, EventTarget, Request, Response, DOMException, btoa, atob, setImmediate, Buffer, AbortController, Event */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(
    new URL('../android/app/src/main/assets/transport.js', import.meta.url),
    'utf8'
);
const origin = 'https://stark.example';

function page(capture = null) {
    const window = new EventTarget();
    window.top = window;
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
