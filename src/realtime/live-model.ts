import { voiceInfer, type InferenceMessage } from './engine.js';
import type { Intelligence } from './intelligence.js';

/** A provider sees messages and public declarations, never a connector, executor,
 * account or memory store. A proposal must still pass the host's decision schema.
 * Bind once per turn so settings cannot change between planning and answering. */
export function liveModel(home: string, settings: Intelligence, infer = voiceInfer) {
    const sampling = {
        topP: settings.topP,
        topK: settings.topK,
        context: settings.context
    };
    return {
        propose(messages: InferenceMessage[], tools: unknown[], signal: AbortSignal) {
            const thinking = settings.thinking === 'on';
            return infer(
                home,
                {
                    ...sampling,
                    messages,
                    tools,
                    format: 'native',
                    temperature: settings.toolTemperature,
                    maxTokens: thinking ? 512 : 120,
                    thinking
                },
                signal
            );
        },
        answer(messages: InferenceMessage[], complex: boolean, signal: AbortSignal) {
            return infer(
                home,
                {
                    ...sampling,
                    messages,
                    format: 'text',
                    temperature: settings.temperature,
                    maxTokens: settings.maxTokens,
                    thinking:
                        settings.thinking === 'on' || (settings.thinking === 'adaptive' && complex)
                },
                signal
            );
        }
    };
}
export type LiveModel = ReturnType<typeof liveModel>;
