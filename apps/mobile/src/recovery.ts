// The launcher retries verification only. Never replay the request that failed.
export function recovery(status: string | null, attempt: number) {
    const delays = [2500, 5000, 10000, 20000, 30000];
    const messages: Record<string, string> = {
        AUTH: 'The host declined this phone. Your pairing is saved. Check its device access on the host before pairing again.',
        NETWORK: 'Cannot reach Tars. Check your private network. Your pairing is saved.',
        IDENTITY:
            'Could not verify that this is your host. Your pairing is saved. Check that the host is running and up to date, then retry.',
        LOCKED: 'Unlock your phone and try again. Your pairing is saved.',
        VERIFY: 'Could not verify this phone. Check the host and try again.'
    };
    return {
        message: status ? (messages[status] ?? status) : '',
        delay:
            status === 'NETWORK' || (status === 'AUTH' && attempt === 0)
                ? (delays[attempt] ?? 0)
                : 0
    };
}

export function readInvite(raw: string) {
    const invalid = Error('Scan a Tars invite or enter the host and code manually.');
    let invite;
    try {
        invite = JSON.parse(raw);
    } catch {
        throw invalid;
    }
    if (
        !invite ||
        ![invite.url, invite.code, invite.fingerprint].every(
            (value) => typeof value === 'string' && value.trim() && value.length <= 512
        ) ||
        !/^https:\/\//i.test(invite.url) ||
        invite.code.length > 256 ||
        invite.fingerprint.length > 256
    )
        throw invalid;
    return {
        url: String(invite.url),
        code: String(invite.code),
        fingerprint: String(invite.fingerprint)
    };
}
