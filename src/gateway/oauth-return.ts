import type { IncomingMessage, ServerResponse } from 'node:http';

export interface OAuthReturn {
    origin: string;
    finish: (url: string) => Promise<void>;
}

/** Cross-site provider navigation. The single-use state, PKCE and registered URI, not a device
 * cookie, authorize this exchange. Never echo, log or send the query through the app shell. */
export async function serveOAuthReturn(
    request: IncomingMessage,
    response: ServerResponse,
    callback: OAuthReturn | undefined
): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    );
    const target = request.url ?? '';
    if (
        !callback ||
        request.method !== 'GET' ||
        !target.startsWith('/oauth-return?') ||
        target.length > 8192 ||
        target.includes('#') ||
        request.headers['transfer-encoding'] ||
        Number(request.headers['content-length'] ?? 0) !== 0 ||
        `https://${request.headers.host?.toLowerCase()}` !== callback.origin
    ) {
        response.writeHead(400).end();
        return;
    }
    let connected = false;
    try {
        await callback.finish(callback.origin + target);
        connected = true;
    } catch {
        // Errors from upstream providers may contain the authorization code.
    }
    response.writeHead(303, {
        Location: connected ? '/oauth-result/complete' : '/oauth-result/failed'
    });
    response.end();
}

export function serveOAuthResult(response: ServerResponse, complete: boolean) {
    response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    });
    response.end(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TARS · Accounts</title><style>body{background:#090a0b;color:#f1f2f3;font:17px/1.5 system-ui;margin:18vh auto;padding:24px;max-width:30rem}b{color:#ff873e;font:15px monospace;letter-spacing:.16em}h1{line-height:1.2}p{color:#c2c6ca}</style><main><b>TARS / ACCOUNTS</b><h1>${complete ? 'Authorization received.' : 'Connection not completed.'}</h1><p>Close this tab and return to Accounts in TARS. ${complete ? 'Check the account and its permissions there.' : 'Start a new connection if you want to try again.'}</p></main></html>`
    );
}
