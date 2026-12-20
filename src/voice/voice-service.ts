import { request } from 'node:http';
import { resolve } from 'node:path';
import { TextDecoder } from 'node:util';

export const VOICE_INPUT_WAV_MAX_BYTES = 30 * 16_000 * 2 + 4_096;
export const VOICE_SPEAK_JSON_MAX_BYTES = 4_096;
const MAX_SPEAK_CHARACTERS = 240;
const MAX_TRANSCRIPT_BYTES = 4_096;
const MAX_TRANSCRIPT_JSON_BYTES = 6 * MAX_TRANSCRIPT_BYTES + 32;
const MAX_OUTPUT_WAV_BYTES = 30 * 48_000 * 2 + 44;
const SIDECAR_TIMEOUT_MS = 50_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const inFlight = new Set<string>();

function speakPayload(body: unknown): Buffer {
    if (
        typeof body !== 'object' ||
        body === null ||
        !('text' in body) ||
        typeof body.text !== 'string'
    ) {
        throw new Error('Expected a text string for speech');
    }
    if (body.text.length > 2 * MAX_SPEAK_CHARACTERS) {
        throw new Error(`Speech text must be 1–${MAX_SPEAK_CHARACTERS} characters`);
    }
    const text = body.text.trim();
    if (!text || [...text].length > MAX_SPEAK_CHARACTERS || /[\uD800-\uDFFF]/u.test(text)) {
        throw new Error(
            `Speech text must be 1–${MAX_SPEAK_CHARACTERS} characters of valid Unicode`
        );
    }
    return Buffer.from(JSON.stringify({ text }));
}

function isOutputWav(wav: Buffer): boolean {
    if (
        wav.length <= 44 ||
        wav.toString('latin1', 0, 4) !== 'RIFF' ||
        wav.readUInt32LE(4) !== wav.length - 8 ||
        wav.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
        wav.readUInt32LE(16) !== 16 ||
        wav.readUInt16LE(20) !== 1 ||
        wav.readUInt16LE(22) !== 1 ||
        wav.readUInt16LE(32) !== 2 ||
        wav.readUInt16LE(34) !== 16 ||
        wav.toString('latin1', 36, 40) !== 'data'
    ) {
        return false;
    }

    const rate = wav.readUInt32LE(24);
    const bytes = wav.length - 44;
    return (
        rate >= 8_000 &&
        rate <= 48_000 &&
        wav.readUInt32LE(28) === rate * 2 &&
        wav.readUInt32LE(40) === bytes &&
        bytes % 2 === 0 &&
        bytes <= rate * 2 * 30
    );
}

function sidecarRequest(
    socketPath: string,
    path: string,
    payload: Buffer,
    transcribe: boolean,
    language: 'auto' | 'en' | 'es'
): Promise<Buffer> {
    const signal = AbortSignal.timeout(SIDECAR_TIMEOUT_MS);
    const limit = transcribe ? MAX_TRANSCRIPT_JSON_BYTES : MAX_OUTPUT_WAV_BYTES;
    return new Promise((fulfill, reject) => {
        const transportError = () =>
            reject(
                new Error(
                    signal.aborted
                        ? 'Local voice service timed out'
                        : 'Local voice service is unavailable'
                )
            );
        const req = request(
            {
                socketPath,
                path,
                method: 'POST',
                agent: false,
                signal,
                headers: {
                    'Content-Type': transcribe ? 'audio/wav' : 'application/json',
                    ...(transcribe && language !== 'auto' && { 'X-Tars-Recognition': language }),
                    'Content-Length': payload.length
                }
            },
            (response) => {
                response.on('error', transportError);
                const fail = (message: string) => {
                    reject(new Error(message));
                    response.destroy();
                };
                if (response.statusCode !== 200) {
                    fail(
                        response.statusCode === 504
                            ? 'Local voice service timed out'
                            : response.statusCode === 400 && transcribe
                              ? 'Expected a valid 16 kHz mono PCM16 WAV of up to 30 seconds'
                              : 'Local voice service is unavailable'
                    );
                    return;
                }
                const length = Number(response.headers['content-length']);
                if (
                    response.headers['content-type'] !==
                        (transcribe ? 'application/json' : 'audio/wav') ||
                    !Number.isSafeInteger(length) ||
                    length <= 0 ||
                    length > limit
                ) {
                    fail('Local voice service returned an invalid response');
                    return;
                }

                let bytes = 0;
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > length) fail('Local voice service returned an invalid response');
                    else chunks.push(chunk);
                });
                response.on('end', () => {
                    if (bytes === length) fulfill(Buffer.concat(chunks, bytes));
                    else fail('Local voice service returned an invalid response');
                });
            }
        );
        req.on('error', transportError);
        req.end(payload);
    });
}

export async function handleVoice(
    home: string,
    method: string,
    path: string,
    body: unknown,
    language: 'auto' | 'en' | 'es' = 'auto'
): Promise<{ text: string } | Buffer> {
    if (method !== 'POST' || (path !== '/v2/voice/transcribe' && path !== '/v2/voice/speak')) {
        throw new Error('Unknown voice operation');
    }
    const transcribe = path === '/v2/voice/transcribe';
    let payload: Buffer;
    if (transcribe) {
        if (!Buffer.isBuffer(body) || body.length < 44 || body.length > VOICE_INPUT_WAV_MAX_BYTES) {
            throw new Error('Expected a valid 16 kHz mono PCM16 WAV of up to 30 seconds');
        }
        payload = body;
    } else {
        payload = speakPayload(body);
    }

    const socketPath = resolve(home, 'voice', 'sidecar.sock');
    if (Buffer.byteLength(socketPath) > 107) throw new Error('Local voice socket path is too long');
    if (inFlight.has(socketPath)) throw new Error('Local voice service is busy');
    inFlight.add(socketPath);
    try {
        const result = await sidecarRequest(socketPath, path, payload, transcribe, language);
        if (!transcribe && isOutputWav(result)) return result;
        if (transcribe) {
            try {
                const json = JSON.parse(utf8.decode(result));
                if (
                    typeof json?.text === 'string' &&
                    Buffer.byteLength(json.text) <= MAX_TRANSCRIPT_BYTES &&
                    !/[\uD800-\uDFFF]/u.test(json.text)
                ) {
                    return { text: json.text };
                }
            } catch {
                // Do not include response content in errors.
            }
        }
        throw new Error('Local voice service returned an invalid response');
    } finally {
        inFlight.delete(socketPath);
    }
}
