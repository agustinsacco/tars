import QRCode from 'qrcode';

/** Fixed palette entries, so a terminal theme cannot change them. */
const DARK = '\x1b[48;5;16m';
const LIGHT = '\x1b[48;5;231m';
const RESET = '\x1b[0m';
const MARGIN = 2;

export interface TerminalQr {
    text: string;
    rows: number;
    columns: number;
}

/**
 * Draws each module as two spaces with a background color. A background always fills its whole
 * cell. Half-block characters are half as tall, but terminals with extra line spacing leave gaps
 * around them, and no camera can read the result.
 */
export function terminalQr(content: string): TerminalQr {
    // A screen is never dirty or torn. The lowest correction level gives the smallest code.
    const { modules } = QRCode.create(content, { errorCorrectionLevel: 'L' });
    const lines: string[] = [];
    for (let row = -MARGIN; row < modules.size + MARGIN; row += 1) {
        let line = '';
        let color = '';
        for (let column = -MARGIN; column < modules.size + MARGIN; column += 1) {
            const inside = row >= 0 && column >= 0 && row < modules.size && column < modules.size;
            const next = inside && modules.get(row, column) ? DARK : LIGHT;
            if (next !== color) line += color = next;
            line += '  ';
        }
        lines.push(line + RESET);
    }
    return { text: lines.join('\n'), rows: lines.length, columns: lines.length * 2 };
}

/** The whole code must be visible at once, with one more line for the cursor. */
export function fitsTerminal(
    qr: TerminalQr,
    { rows, columns }: { rows?: number; columns?: number }
): boolean {
    return (rows ?? 0) > qr.rows && (columns ?? 0) >= qr.columns;
}
