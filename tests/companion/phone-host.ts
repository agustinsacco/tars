// A private Tars host for the phone app tests. The gateway, web app, pairing and permissions are
// the real ones. Only the model and the voice engine are simulated.
//
// npm run build:web && node --import tsx tests/companion/phone-host.ts <folder> <address> [port]
//
// <folder> holds ca.pem, first.pem, first.key, second.pem and second.key from phone-certs.sh.
// The phone uses https://<address>:<port>. The test driver uses http://127.0.0.1:<port + 1>.
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request as forward, type IncomingMessage } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineRunOptions } from '../../src/harness/tars-engine.js';
import type { TarsEvent } from '../../src/types/index.js';

const [folder, address, port = '8443'] = process.argv.slice(2);
if (!folder || !address) throw new Error('Usage: phone-host.ts <folder> <address> [port]');
const origin = `https://${address}:${port}`;
const home = mkdtempSync(join(tmpdir(), 'tars-phone-host-'));
process.env.TARS_HOME = home;
mkdirSync(join(home, 'data'));

// Load host modules only after isolating the workspace, including import-time paths.
const {
    GatewayServer,
    approvePairing,
    createPairingInvite,
    listGatewayDevices,
    listPendingPairings,
    resolveWebRoot,
    revokeGatewayDevice
} = await import('../../src/gateway/index.js');
const { companionRoutes, companionTurn } = await import('../../src/companion/host.js');
const { Harness } = await import('../../src/harness/harness.js');
const { Supervisor } = await import('../../src/harness/supervisor.js');
const { Diagnostics } = await import('../../src/gateway/diagnostics.js');
const { RealtimeSessions } = await import('../../src/realtime/session.js');
const { simulatedVoice } = await import('./duplex.js');
const webRoot = resolveWebRoot();
if (!webRoot) throw new Error('Run npm run build:web first');

const heard: string[] = [];
async function run(
    text: string,
    emit: (event: TarsEvent) => unknown,
    _session: string,
    _attachments: unknown,
    _status: unknown,
    { files }: EngineRunOptions
) {
    heard.push(files?.length ? `${text} [${files.map((file) => file.name).join(', ')}]` : text);
    const content = `The host heard: ${text}`;
    await emit({ type: 'text', role: 'assistant', content });
    await emit({ type: 'done' });
    return content;
}
const engine = {
    run,
    turnContext: () => '',
    compressSession: async () => false,
    refreshSystemInstruction: () => undefined,
    executeApproved: async () => ({ text: 'Done.', failed: false }),
    appendExchange: async () => undefined
};
const sessions = {
    load: async () => 'shared-session',
    save: async () => undefined,
    updateUsage: async () => undefined,
    touchActivity: async () => undefined,
    needsCompression: () => false,
    recordCompression: async () => undefined
};
const harness = new Harness(new Supervisor(engine as never, sessions as never), engine as never);
const options = { home, harness, model: 'Local', listWorkers: async () => [] };
const diagnostics = new Diagnostics(home);
const realtime = new RealtimeSessions(home, () => () => {});
const voice = await simulatedVoice(home);
const gateway = new GatewayServer({
    home,
    diagnostics,
    webRoot,
    hostName: 'Basecamp',
    port: 0,
    allowedHosts: [address],
    run: companionTurn(options),
    turnLog: harness.log,
    onApproval: (id, decision) => harness.decide(id, decision, 'app'),
    stream: realtime,
    handle: companionRoutes(options, { realtime, diagnostics })
});
const { port: inner } = await gateway.start();

// The private HTTPS proxy in front of the gateway, like Tailscale Serve.
const seen = { documents: 0, proofs: 0 };
const headers = (incoming: IncomingMessage) => ({
    ...incoming.headers,
    'x-forwarded-proto': 'https'
});
const pair = (name: string) => ({
    cert: readFileSync(join(folder, `${name}.pem`)),
    key: readFileSync(join(folder, `${name}.key`))
});
const open = new Set<Socket>();
const note = (what: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${what}`);
const proxy = createSecureServer(pair('first'), (incoming, outgoing) => {
    if (incoming.url === '/') seen.documents++;
    if (incoming.url === '/v2/pair/proof') seen.proofs++;
    const call = forward(
        {
            host: '127.0.0.1',
            port: inner,
            path: incoming.url,
            method: incoming.method,
            headers: headers(incoming)
        },
        (answer) => {
            note(`${incoming.method} ${incoming.url?.split('?')[0]} ${answer.statusCode}`);
            outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(outgoing);
        }
    );
    call.on('error', (error) => {
        note(`${incoming.method} ${incoming.url?.split('?')[0]} failed: ${error.message}`);
        outgoing.destroy();
    });
    incoming.pipe(call);
});
// Tailscale never closes an idle connection. Node's five seconds would: the phone reuses a
// connection that was idle for less than ten without looking, and does not retry.
proxy.keepAliveTimeout = 120_000;
proxy.on('connection', (socket) => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
});
proxy.on('upgrade', (incoming, socket, head) => {
    const target = connect(inner, '127.0.0.1', () => {
        const lines = Object.entries(headers(incoming)).map(([name, value]) => `${name}: ${value}`);
        target.write(`GET ${incoming.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
        target.write(head);
        socket.pipe(target).pipe(socket);
    });
    for (const side of [target, socket]) {
        side.on('error', () => {
            target.destroy();
            socket.destroy();
        });
    }
});

const commands: Record<string, () => unknown> = {
    '/invite': () => {
        const { code, fingerprint } = createPairingInvite(home);
        return { url: origin, code, fingerprint };
    },
    '/approve': () => {
        const waiting = listPendingPairings(home);
        for (const { id } of waiting) approvePairing(home, id);
        return { approved: waiting.length };
    },
    '/revoke': () => {
        const devices = listGatewayDevices(home);
        for (const { id } of devices) revokeGatewayDevice(home, id);
        return { revoked: devices.length };
    },
    /** What Tailscale does about every two months: a new trusted certificate with a new key. */
    '/renew': () => {
        proxy.setSecureContext(pair('second'));
        for (const socket of open) socket.destroy();
        return { renewed: true };
    },
    '/state': () => ({
        ...seen,
        heard,
        devices: listGatewayDevices(home).map((device) => device.name),
        frames: voice.frames(),
        listening: voice.connected()
    })
};
const control = createServer((incoming, outgoing) => {
    const command = commands[incoming.url ?? ''];
    try {
        outgoing.writeHead(command ? 200 : 404, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify(command?.() ?? {}));
    } catch (error) {
        outgoing.end(JSON.stringify({ error: String(error) }));
    }
});
// Loopback only. The emulator reaches it as 10.0.2.2.
proxy.listen(Number(port), '127.0.0.1');
control.listen(Number(port) + 1, '127.0.0.1');
await Promise.all([once(proxy, 'listening'), once(control, 'listening')]);
console.log(`Phone host ready at ${origin}`);

async function stop() {
    control.close();
    proxy.close();
    for (const socket of open) socket.destroy();
    realtime.stop();
    await gateway.stop();
    await voice.close();
    harness.stop();
    diagnostics.close();
    rmSync(home, { recursive: true, force: true });
    process.exit(0);
}
process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
