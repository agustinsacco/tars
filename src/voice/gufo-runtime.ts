import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { SpeechProfile, SpeechRuntime } from './runtime.js';

const gufo = fileURLToPath(new URL('../../services/voice/gufo.py', import.meta.url));
const execute = promisify(execFile);
const engine = z.enum(['custom', 'design', 'base']);
const state = z.object({
    supported: z.boolean(),
    canUnload: z.boolean().optional(),
    installed: z.array(engine),
    active: engine.nullable(),
    busy: z.boolean(),
    failed: z.boolean(),
    message: z.string().max(600),
    availableMiB: z.number().nonnegative()
});

export function gufoRequest(profile: SpeechProfile, text: string) {
    return {
        model: 'tars-voice',
        input: text,
        response_format: 'pcm',
        seed: profile.seed,
        max_new_tokens: 375,
        ...(profile.engine === 'design'
            ? { instructions: profile.instructions }
            : { voice: profile.engine === 'base' ? 'local' : profile.speaker })
    };
}

export const gufoRuntime: SpeechRuntime = {
    name: 'Gufo',
    models: [
        {
            id: 'custom',
            label: 'Qwen3-TTS · CustomVoice',
            description: '1.7B · Choose a consistent preset speaker.',
            controls: ['speaker', 'seed'],
            speakers: [
                'ryan',
                'aiden',
                'serena',
                'vivian',
                'uncle_fu',
                'dylan',
                'eric',
                'ono_anna',
                'sohee'
            ]
        },
        {
            id: 'design',
            label: 'Qwen3-TTS · VoiceDesign',
            description: '1.7B · Describe tone, pace and delivery in your own words.',
            controls: ['instructions', 'seed'],
            speakers: []
        },
        {
            id: 'base',
            label: 'Qwen3-TTS · Reference voice',
            description:
                '1.7B · Match an authorized recording. Requires a private reference.wav on your host. Audition before saving. This is a synthesized approximation.',
            controls: ['speaker', 'seed'],
            speakers: ['local']
        }
    ],
    async manage(home, action, model) {
        const { homedir, uid } = userInfo();
        if (process.platform !== 'linux' || !uid) throw Error('Unsupported host');
        const runtimeDir = `/run/user/${uid}`;
        const args = ['-I', '-B', gufo, resolve(home), action];
        if (action !== 'status') args.push(model === 'piper' ? 'piper' : engine.parse(model));
        const { stdout } = await execute('/usr/bin/python3', args, {
            env: {
                PATH: '/usr/bin:/bin',
                HOME: homedir,
                XDG_RUNTIME_DIR: runtimeDir,
                DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDir}/bus`
            },
            timeout: 10000,
            killSignal: 'SIGKILL',
            maxBuffer: 4096
        });
        return state.parse(JSON.parse(stdout));
    },
    async *render(_home, profile, text, signal) {
        // Never follow redirects or forward bearer credentials to a model server.
        const response = await fetch('http://127.0.0.1:17839/v1/audio/speech', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(gufoRequest(profile, text)),
            redirect: 'error',
            signal
        });
        if (
            !response.ok ||
            !response.body ||
            !/^(?:audio\/(?:pcm|L16|raw)|application\/octet-stream)(?:;|$)/i.test(
                response.headers.get('content-type') ?? ''
            )
        ) {
            await response.body?.cancel();
            throw Error('Local synthesis unavailable');
        }
        for await (const chunk of response.body) yield Buffer.from(chunk);
    }
};
