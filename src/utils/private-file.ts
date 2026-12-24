import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Replaces an owner-only file in one step. A failed write leaves the old file unchanged. */
export function writePrivateFileAtomic(filePath: string, content: string): void {
    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(temporaryPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        fs.renameSync(temporaryPath, filePath);
    } catch (error: unknown) {
        try {
            fs.unlinkSync(temporaryPath);
        } catch {
            // Best-effort cleanup; the original destination remains untouched.
        }
        throw error;
    }
}
