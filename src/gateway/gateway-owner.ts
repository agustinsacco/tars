import {
    GatewayStore,
    gatewayDatabasePath,
    type GatewayDevice,
    type PairingInvite,
    type PendingPairing
} from './gateway-store.js';

/**
 * Owner-local gateway administration for the TUI and CLI. Authority comes from filesystem access:
 * these functions open the owner-only gateway database directly (0600 file in a 0700 directory
 * owned by the current user). A running gateway sees approvals on the next claim poll and fences
 * revoked devices within about a second. None of these operations is reachable over HTTP except
 * device listing and revocation by an already enrolled device.
 */
function withStore<T>(home: string, action: (store: GatewayStore) => T): T {
    const store = new GatewayStore(gatewayDatabasePath(home));
    try {
        return action(store);
    } finally {
        store.close();
    }
}

/** Creates a two-minute, single-use pairing code. Older unconsumed codes stop working. */
export function createPairingInvite(home: string): PairingInvite {
    return withStore(home, (store) => store.createInvite());
}

/** Fingerprint the owner compares with the one the app shows from `GET /v2/hello`. */
export function getGatewayFingerprint(home: string): string {
    return withStore(home, (store) => store.fingerprint());
}

/** Pairings that used a valid code and wait for the owner. The app shows the same `id`. */
export function listPendingPairings(home: string): PendingPairing[] {
    return withStore(home, (store) => store.listPendingPairings());
}

/** Approves a pending pairing; the app's next claim receives its device token. */
export function approvePairing(home: string, pairingId: string): void {
    withStore(home, (store) => store.decidePairing(pairingId, 'approve'));
}

export function declinePairing(home: string, pairingId: string): void {
    withStore(home, (store) => store.decidePairing(pairingId, 'decline'));
}

export function listGatewayDevices(home: string): GatewayDevice[] {
    return withStore(home, (store) => store.listDevices());
}

/** Revokes a device token. Returns false when the device is unknown or already revoked. */
export function revokeGatewayDevice(home: string, deviceId: string): boolean {
    return withStore(home, (store) => store.revokeDevice(deviceId));
}
