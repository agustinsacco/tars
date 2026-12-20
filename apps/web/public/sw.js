// Only handle launches. The host supplies the latest shell; never store or replay API traffic.
self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (
        request.mode !== 'navigate' ||
        request.method !== 'GET' ||
        request.url !== self.registration.scope ||
        request.headers.has('Authorization')
    )
        return;
    event.respondWith(
        fetch(request, { cache: 'no-store' }).catch(
            () =>
                new Response(
                    `<!doctype html><html lang="en"><meta charset="utf-8">
                <meta name="viewport" content="width=device-width,initial-scale=1">
                <title>Tars · Offline</title>
                <body style="background:#050505;color:#e4e4e7;font:1rem system-ui;padding:2rem">
                <h1>Tars is offline</h1><p>Reconnect to your private network to open Tars.</p>
                <a style="color:#fb923c" href="/">Try again</a></body></html>`,
                    {
                        status: 503,
                        headers: {
                            'Content-Type': 'text/html; charset=utf-8',
                            'Cache-Control': 'no-store',
                            'Content-Security-Policy':
                                "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
                        }
                    }
                )
        )
    );
});
