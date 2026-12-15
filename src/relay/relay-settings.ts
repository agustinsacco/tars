import fs from 'node:fs';
import { z } from 'zod';
import { DEFAULT_OWNER_QUIET_MS } from './relay-dispatcher.js';

export interface LaneRelaySettings {
    enabled: boolean;
    /** True only when config.json sets `enabled: true`; the default-on case is false. */
    explicit: boolean;
    ownerQuietMs: number;
    exposeConversation: boolean;
}

const LaneRelayConfigSchema = z
    .object({
        enabled: z.boolean().optional(),
        ownerQuietSec: z.number().int().min(0).max(86_400).optional(),
        exposeConversation: z.boolean().optional()
    })
    .passthrough();
const ConfigChannelsSchema = z
    .object({ channels: z.object({ laneRelay: z.unknown() }).passthrough().optional() })
    .passthrough();

/**
 * Reads `channels.laneRelay` from config.json only, never from the environment. The relay is on
 * unless `enabled` is false. The raw file is read because the shared channel schema defaults a
 * missing `enabled` to false, which would turn `{ "ownerQuietSec": 30 }` into a silent disable.
 * An invalid block fails closed. Kept apart from the channel so `tars relay` can read it without
 * loading the engine.
 */
export function loadLaneRelaySettings(
    configFilePath: string,
    warn: (message: string) => void = () => undefined
): LaneRelaySettings {
    const defaults: LaneRelaySettings = {
        enabled: true,
        explicit: false,
        ownerQuietMs: DEFAULT_OWNER_QUIET_MS,
        exposeConversation: true
    };
    let raw: unknown = {};
    try {
        if (fs.existsSync(configFilePath))
            raw = JSON.parse(fs.readFileSync(configFilePath, 'utf8'));
    } catch {
        warn('Lane relay disabled: config.json could not be read.');
        return { ...defaults, enabled: false };
    }
    const file = ConfigChannelsSchema.safeParse(raw);
    const block = file.success ? file.data.channels?.laneRelay : undefined;
    if (block === undefined) return defaults;
    const parsed = LaneRelayConfigSchema.safeParse(block);
    if (!parsed.success) {
        warn('Lane relay disabled: channels.laneRelay in config.json is invalid.');
        return { ...defaults, enabled: false };
    }
    return {
        enabled: parsed.data.enabled !== false,
        explicit: parsed.data.enabled === true,
        ownerQuietMs:
            parsed.data.ownerQuietSec === undefined
                ? defaults.ownerQuietMs
                : parsed.data.ownerQuietSec * 1000,
        exposeConversation: parsed.data.exposeConversation !== false
    };
}
