import { expect, describe, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    configure,
    conversationStyle,
    listener,
    profile,
    updateProfile
} from '../../companion/preferences.js';

const scratch: string[] = [];
function home() {
    const path = mkdtempSync(join(tmpdir(), 'tars-companion-'));
    scratch.push(path);
    return path;
}
afterEach(() => {
    for (const path of scratch.splice(0)) rmSync(path, { recursive: true });
});
describe('companion settings', () => {
    it('is opt-in, accepts only an HTTPS origin and isolates the operator config', () => {
        const dir = home();
        expect(listener(dir)).toBeNull();
        const initial = { enabled: true, port: 4790, origin: 'https://Stark.example.org/' };
        configure(dir, initial);
        for (const origin of [
            'http://example.org',
            'https://foo@example.org',
            'https://foo/a',
            'https://x?code=abc',
            'file:///a',
            'not-an-origin'
        ]) {
            expect(() => configure(dir, { ...initial, origin })).toThrow();
        }
        expect(() => updateProfile(dir, initial, 'local')).toThrow();
        expect(listener(dir)).toEqual({ ...initial, origin: 'https://stark.example.org' });
        expect(statSync(join(dir, 'companion/listener.json')).mode & 0o077).toBe(0);
    });
    it('keeps microphone language separate from the Core prompt and validates it', () => {
        const dir = home();
        const style = conversationStyle(profile(dir));
        for (const recognition of ['en', 'es', 'auto']) {
            updateProfile(dir, { recognition }, 'local');
            expect(profile(dir).recognition).toBe(recognition);
            expect(conversationStyle(profile(dir))).toBe(style);
        }
        expect(() => updateProfile(dir, { recognition: 'invalid' }, 'local')).toThrow();
    });
    it('persists partial changes, rejects unknown providers and ignores no invalid fields', () => {
        const dir = home();
        expect(profile(dir).tone).toBe('Dry');
        updateProfile(dir, { name: 'TARS', tone: 'Off', model: 'local' }, 'local');
        updateProfile(dir, { detail: 'Detailed', quiet: true }, 'local');
        for (const change of [
            { quiet: 0 },
            { name: 'TARS\ninstruction' },
            { tone: 'override' },
            { model: 'remote' },
            { piBaseUrl: 'https://bad' }
        ]) {
            expect(() => updateProfile(dir, change, 'local')).toThrow();
        }
        const value = profile(dir);
        expect(value).toEqual({ name: 'TARS', detail: 'Detailed', tone: 'Off', quiet: true });
        expect(conversationStyle(value)).toContain('No jokes');
        writeFileSync(join(dir, 'companion/profile.json'), '{');
        expect(() => profile(dir)).toThrow();
    });
});
