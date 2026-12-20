import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerResponse } from 'node:http';

const CONTENT_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.wasm': 'application/wasm',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg'
};

/**
 * The app shell may only talk to its own origin. Inline styles are allowed because bundlers emit
 * them; inline scripts are not. `streamSource` is the same-origin WebSocket source for the realtime
 * socket, named explicitly because older engines do not match `'self'` against `ws:` or `wss:`.
 */
export function webContentSecurityPolicy(streamSource?: string): string {
    return [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "font-src 'self' data:",
        streamSource ? `connect-src 'self' ${streamSource}` : "connect-src 'self'",
        "worker-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'"
    ].join('; ');
}

export const WEB_CONTENT_SECURITY_POLICY = webContentSecurityPolicy();

const UNAVAILABLE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tars</title></head><body style="background:#050505;color:#e5e5e5;font-family:monospace;padding:2rem"><h1>Tars web app is not installed</h1><p>This host is running, but its web bundle was not found. Rebuild or reinstall Tars to serve the app.</p></body></html>`;

/**
 * Web bundle location: packaged builds ship it as `dist/web` next to `dist/gateway`; source
 * checkouts use `apps/web/dist`. Returns null when neither contains an `index.html`.
 */
export function resolveWebRoot(moduleUrl: string = import.meta.url): string | null {
    const here = path.dirname(fileURLToPath(moduleUrl));
    const candidates = [
        path.resolve(here, '..', 'web'),
        path.resolve(here, '..', '..', 'apps', 'web', 'dist')
    ];
    for (const candidate of candidates)
        if (fs.existsSync(path.join(candidate, 'index.html'))) return fs.realpathSync(candidate);
    return null;
}

export type StaticTarget =
    | { kind: 'file'; file: string; contentType: string; immutable: boolean }
    | { kind: 'not_found' }
    | { kind: 'bad_request' };

/**
 * Maps a URL pathname to a file inside `root`. Rejects encoded separators, NUL bytes, dot
 * segments and hidden files, and refuses symlinks that resolve outside the root. Unknown
 * extensionless paths fall back to `index.html` for client-side routing.
 */
export function resolveStaticTarget(root: string, pathname: string): StaticTarget {
    let decoded: string;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return { kind: 'bad_request' };
    }
    if (decoded.includes('\0') || decoded.includes('\\') || /%2f|%5c/i.test(pathname))
        return { kind: 'bad_request' };
    const segments = decoded.split('/').filter(Boolean);
    if (segments.some((segment) => segment.startsWith('.'))) return { kind: 'not_found' };
    const rootReal = fs.realpathSync(root);
    const fileFor = (relative: string[]): StaticTarget | null => {
        const candidate = path.join(rootReal, ...relative);
        let real: string;
        try {
            real = fs.realpathSync(candidate);
        } catch {
            return null;
        }
        if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return null;
        const stat = fs.statSync(real);
        if (stat.isDirectory()) return fileFor([...relative, 'index.html']);
        if (!stat.isFile()) return null;
        const extension = path.extname(real).toLowerCase();
        return {
            kind: 'file',
            file: real,
            contentType: CONTENT_TYPES[extension] ?? 'application/octet-stream',
            immutable: relative[0] === 'assets' && extension !== '.html'
        };
    };
    const direct = fileFor(segments);
    if (direct) return direct;
    const last = segments.at(-1) ?? '';
    if (path.extname(last) === '') return fileFor(['index.html']) ?? { kind: 'not_found' };
    return { kind: 'not_found' };
}

/** Serves a GET or HEAD for the web app shell. */
export function serveStatic(
    root: string | null,
    pathname: string,
    method: 'GET' | 'HEAD',
    response: ServerResponse,
    streamSource?: string
): void {
    response.setHeader('Content-Security-Policy', webContentSecurityPolicy(streamSource));
    if (!root) {
        response.writeHead(503, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store'
        });
        response.end(method === 'HEAD' ? undefined : UNAVAILABLE_PAGE);
        return;
    }
    const target = resolveStaticTarget(root, pathname);
    if (target.kind !== 'file') {
        const status = target.kind === 'bad_request' ? 400 : 404;
        response.writeHead(status, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store'
        });
        response.end(method === 'HEAD' ? undefined : status === 400 ? 'Bad request' : 'Not found');
        return;
    }
    const size = fs.statSync(target.file).size;
    response.writeHead(200, {
        'Content-Type': target.contentType,
        'Content-Length': String(size),
        'Cache-Control': target.immutable ? 'public, max-age=31536000, immutable' : 'no-cache'
    });
    if (method === 'HEAD') {
        response.end();
        return;
    }
    const stream = fs.createReadStream(target.file);
    stream.on('error', () => response.destroy());
    stream.pipe(response);
}
