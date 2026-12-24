import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { fitsTerminal, terminalQr } from '../../cli/terminal-qr.js';

const invite = JSON.stringify({
    url: 'https://stark.tail000000.ts.net:7820',
    code: 'ABCD-EFGH',
    fingerprint: '0000-1111-2222-3333-4444'
});

/** What a terminal paints: one background color for each character cell. */
function paint(text: string): string[][] {
    return text.split('\n').map((line) => {
        const cells: string[] = [];
        let color = '';
        for (const [, code, spaces] of line.matchAll(/\x1b\[([0-9;]+)m( *)/g)) {
            color = code;
            cells.push(...Array.from(spaces, () => color));
        }
        return cells;
    });
}

describe('terminalQr', () => {
    it('uses only background colors, so line spacing cannot open gaps in the code', () => {
        const qr = terminalQr(invite);
        expect(qr.text.replace(/\x1b\[[0-9;]+m/g, '').trim()).toBe('');
        for (const line of qr.text.split('\n')) expect(line.endsWith('\x1b[0m')).toBe(true);
    });

    it('paints every module as two cells inside a light margin', () => {
        const { modules } = QRCode.create(invite, { errorCorrectionLevel: 'L' });
        const qr = terminalQr(invite);
        const cells = paint(qr.text);
        expect(cells).toHaveLength(qr.rows);
        expect(qr.rows).toBe(modules.size + 4);
        cells.forEach((row, y) => {
            expect(row).toHaveLength(qr.columns);
            row.forEach((color, x) => {
                const [r, c] = [y - 2, Math.floor(x / 2) - 2];
                const inside = r >= 0 && c >= 0 && r < modules.size && c < modules.size;
                expect(color).toBe(inside && modules.get(r, c) ? '48;5;16' : '48;5;231');
            });
        });
    });

    it('stays small enough for a normal window with a tailnet address', () => {
        const qr = terminalQr(invite);
        expect(qr).toMatchObject({ rows: 41, columns: 82 });
        expect(fitsTerminal(qr, { rows: 42, columns: 82 })).toBe(true);
        expect(fitsTerminal(qr, { rows: 41, columns: 200 })).toBe(false);
        expect(fitsTerminal(qr, { rows: 60, columns: 80 })).toBe(false);
        expect(fitsTerminal(qr, {})).toBe(false);
    });
});
