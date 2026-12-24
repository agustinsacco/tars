import { FakeEngine } from '../../src/tests/live-fixture.js';
import { expect, type Page } from 'playwright/test';

/** Said into the simulated microphone. The journey's model answers it after a lookup. */
export const spokenLookup = 'Can you check my latest email?';
export const lookupAnswer = 'You have two new emails.';

export async function simulatedVoice(home: string) {
    const engine = new FakeEngine();
    engine.stepMs = 65;
    engine.response = (seq) =>
        seq < 13
            ? { speaking: true, partial: 'Synthetic voice check', ms: 65 }
            : seq === 13
              ? { speaking: false, final: spokenLookup, ms: 65 }
              : { speaking: false, ms: 65 };
    await engine.start(home);
    return {
        frames: () => engine.frames.length,
        connected: () => engine.open,
        close: () => engine.stop()
    };
}

export async function exerciseDuplex(
    phone: Page,
    engine: Awaited<ReturnType<typeof simulatedVoice>>
) {
    await phone.evaluate(() => {
        // Feed a quiet oscillator to the capture worklet. Delay replies, never the outbound mic clock.
        const socket = window.WebSocket;
        window.WebSocket = class extends socket {
            override set onmessage(fn: ((this: WebSocket, e: MessageEvent) => unknown) | null) {
                super.onmessage = fn ? (e) => setTimeout(() => fn.call(this, e), 285) : null;
            }
        };
        navigator.mediaDevices.getUserMedia = async () => {
            const audio = new AudioContext();
            const osc = audio.createOscillator();
            const gain = audio.createGain();
            gain.gain.value = 0.005;
            const output = audio.createMediaStreamDestination();
            osc.connect(gain).connect(output);
            osc.start();
            await audio.resume();
            return output.stream;
        };
    });
    const urls: string[] = [];
    phone.on('websocket', (ws) => urls.push(new URL(ws.url()).pathname + new URL(ws.url()).search));
    await phone.getByRole('button', { name: 'Start voice conversation', exact: true }).click();
    await expect.poll(engine.frames, { timeout: 9500 }).toBeGreaterThan(9);
    await expect(phone.getByText('Synthetic voice check', { exact: false }).first()).toBeVisible();
    const receipt = phone.getByRole('region', { name: 'Live turn' });
    await expect(receipt).toContainText(lookupAnswer);
    await receipt.getByRole('button', { name: /^Used 1 tool: Mail/i }).click();
    // The card names the lookup, never what it found.
    await expect(receipt).toContainText('Mail headersDone');
    await expect(receipt).not.toContainText('2 headers');
    expect(urls).toEqual(['/v2/realtime/socket']);
    if (process.env.COMPANION_SCREENSHOTS)
        await phone.screenshot({
            path: process.env.COMPANION_SCREENSHOTS + '/phone-live.png',
            animations: 'disabled'
        });
    await phone.evaluate(() => window.dispatchEvent(new Event('tars:interrupt')));
    await expect.poll(engine.connected).toBe(0);
    await phone.reload();
    await expect(phone.getByRole('textbox', { name: /^Message Tars$/i })).toBeVisible();
    expect(engine.connected()).toBe(0);
}
