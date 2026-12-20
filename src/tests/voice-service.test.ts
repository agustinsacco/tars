import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleVoice, VOICE_INPUT_WAV_MAX_BYTES } from '../voice/voice-service.js';

const transcribe = '/v2/voice/transcribe';
const speak = '/v2/voice/speak';

function wav(rate = 16_000): Buffer {
    const data = Buffer.alloc(46);
    data.write('RIFF');
    data.writeUInt32LE(data.length - 8, 4);
    data.write('WAVEfmt ', 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(1, 22);
    data.writeUInt32LE(rate, 24);
    data.writeUInt32LE(rate * 2, 28);
    data.writeUInt16LE(2, 32);
    data.writeUInt16LE(16, 34);
    data.write('data', 36);
    data.writeUInt32LE(2, 40);
    return data;
}

describe('handleVoice', () => {
    let home: string;
    let server: Server | undefined;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'tars-voice-'));
        await mkdir(join(home, 'voice'), { mode: 0o700 });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        if (server) {
            const active = server;
            server = undefined;
            await new Promise<void>((resolve, reject) => {
                active.close((err) => (err ? reject(err) : resolve()));
                active.closeAllConnections();
            });
        }
        await rm(home, { recursive: true, force: true });
    });

    function start(handler: RequestListener): Promise<void> {
        server = createServer(handler);
        return new Promise((resolve, reject) => {
            server!.once('error', reject);
            server!.listen(join(home, 'voice', 'sidecar.sock'), resolve);
        });
    }

    it('sends raw WAV, returns transcript JSON, and returns synthesized WAV bytes', async () => {
        const observed: Array<{ type: string | undefined; payload: Buffer }> = [];
        const input = wav();
        const output = wav(24_000);
        await start(async (request, response) => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(chunk);
            observed.push({
                type: request.headers['content-type'],
                payload: Buffer.concat(chunks)
            });
            const transcription = request.url === transcribe;
            const result = transcription ? Buffer.from('{"text":"Olá","ignored":true}') : output;
            response.writeHead(200, {
                'Content-Type': transcription ? 'application/json' : 'audio/wav',
                'Content-Length': result.length
            });
            response.end(result);
        });
        await expect(handleVoice(home, 'POST', transcribe, input)).resolves.toEqual({
            text: 'Olá'
        });
        await expect(handleVoice(home, 'POST', speak, { text: ' Hello ' })).resolves.toEqual(
            output
        );
        expect(observed).toEqual([
            { type: 'audio/wav', payload: input },
            { type: 'application/json', payload: Buffer.from('{"text":"Hello"}') }
        ]);
    });

    it('passes a selected recognition language only to the local transcriber', async () => {
        const languages: unknown[] = [];
        await start(async (request, response) => {
            languages.push(request.headers['x-tars-recognition']);
            for await (const chunk of request) void chunk;
            const result = Buffer.from('{"text":"Hello"}');
            response.writeHead(200, {
                'Content-Type': 'application/json',
                'Content-Length': result.length
            });
            response.end(result);
        });
        await handleVoice(home, 'POST', transcribe, wav(), 'en');
        await handleVoice(home, 'POST', transcribe, wav());
        expect(languages).toEqual(['en', undefined]);
    });

    it('rejects unknown operations, oversized audio, empty text and invalid Unicode before connecting', async () => {
        await expect(handleVoice(home, 'GET', speak, {})).rejects.toThrow(
            /Unknown voice operation/
        );
        await expect(handleVoice(home, 'POST', transcribe, 'not audio')).rejects.toThrow(/PCM16/);
        await expect(
            handleVoice(home, 'POST', transcribe, Buffer.alloc(VOICE_INPUT_WAV_MAX_BYTES + 1))
        ).rejects.toThrow(/PCM16/);
        await expect(handleVoice(home, 'POST', speak, { text: '   ' })).rejects.toThrow(
            /240 characters/
        );
        await expect(handleVoice(home, 'POST', speak, { text: '🐈'.repeat(241) })).rejects.toThrow(
            /240 characters/
        );
        await expect(handleVoice(home, 'POST', speak, { text: '\uD800' })).rejects.toThrow(
            /valid Unicode/
        );
    });

    it('reports unavailable with no configured sidecar', async () => {
        await expect(handleVoice(home, 'POST', speak, { text: 'Hello' })).rejects.toThrow(
            /unavailable/
        );
    });

    it('maps invalid audio and timeouts without exposing sidecar error bodies', async () => {
        await start((request, response) => {
            response.writeHead(request.url === transcribe ? 400 : 504);
            response.end('private model diagnostics');
        });
        await expect(handleVoice(home, 'POST', transcribe, wav())).rejects.toThrow(
            /^Expected a valid 16 kHz/
        );
        await expect(handleVoice(home, 'POST', speak, { text: 'Hello' })).rejects.toThrow(
            /^Local voice service timed out$/
        );
    });

    it('rejects invalid or oversized sidecar output', async () => {
        let calls = 0;
        await start((request, response) => {
            const transcription = request.url === transcribe;
            const malformed = transcription ? Buffer.from('{"text":42}') : wav();
            if (!transcription) malformed.writeUInt16LE(2, 22);
            response.writeHead(200, {
                'Content-Type': transcription ? 'application/json' : 'audio/wav',
                'Content-Length': ++calls === 3 ? 3_000_000 : malformed.length
            });
            response.end(malformed);
        });
        await expect(handleVoice(home, 'POST', transcribe, wav())).rejects.toThrow(
            /invalid response/
        );
        await expect(handleVoice(home, 'POST', speak, { text: 'Hello' })).rejects.toThrow(
            /invalid response/
        );
        await expect(handleVoice(home, 'POST', speak, { text: 'Hello' })).rejects.toThrow(
            /invalid response/
        );
    });

    it('rejects concurrent work, aborts a stalled connection, and releases the slot', async () => {
        let connected!: () => void;
        const firstRequest = new Promise<void>((resolve) => {
            connected = resolve;
        });
        let calls = 0;
        await start((_request, response) => {
            if (++calls === 1) connected();
            else {
                const result = wav();
                response.writeHead(200, {
                    'Content-Type': 'audio/wav',
                    'Content-Length': result.length
                });
                response.end(result);
            }
        });
        const abort = new AbortController();
        const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(abort.signal);
        const first = handleVoice(home, 'POST', speak, { text: 'One' });
        const timedOut = expect(first).rejects.toThrow(/timed out/);
        await firstRequest;
        expect(timer).toHaveBeenCalledWith(50_000);
        await expect(handleVoice(home, 'POST', transcribe, wav())).rejects.toThrow(/busy/);
        abort.abort();
        await timedOut;
        await expect(handleVoice(home, 'POST', speak, { text: 'Two' })).resolves.toEqual(wav());
    });
});
