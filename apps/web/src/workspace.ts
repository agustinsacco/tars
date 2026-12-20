import { mobile, type WebSession } from './api';

// No attachment bytes, sent messages, voice transcripts or private-mode state.
export interface Workspace {
    draft: string;
    chat: boolean;
    pending?: string;
    audio?: import('./voice').AudioPrefs;
}

declare global {
    interface Window {
        __TARS_WORKSPACE__?: Workspace;
    }
}

function key(deviceId: string) {
    return `tars.workspace.${deviceId}`;
}
export function clearWorkspace(session: WebSession) {
    try {
        ('trusted' in session ? localStorage : sessionStorage).removeItem(key(session.deviceId));
    } catch {
        // The device gate is removed separately even with restricted storage.
    }
}
export function readWorkspace(deviceId?: string, trusted = false): Workspace {
    try {
        const data = mobile
            ? window.__TARS_WORKSPACE__
            : deviceId &&
              JSON.parse(
                  (trusted ? localStorage : sessionStorage).getItem(key(deviceId)) || 'null'
              );
        if (data && typeof data.draft === 'string' && data.draft.length <= 32000)
            return {
                draft: data.draft,
                chat: data.chat === true,
                pending:
                    typeof data.pending === 'string' && /^[a-f0-9-]{36}$/i.test(data.pending)
                        ? data.pending
                        : undefined
            };
    } catch {
        // Never block access to the host on local storage.
    }
    return { draft: '', chat: false };
}
export function writeWorkspace(data: Workspace, deviceId?: string, trusted = false) {
    try {
        const value = { ...data, draft: data.draft.slice(0, 32000) };
        if (mobile) {
            window.__TARS_WORKSPACE__ = value;
            window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'workspace', value }));
        } else if (deviceId) {
            (trusted ? localStorage : sessionStorage).setItem(key(deviceId), JSON.stringify(value));
        }
    } catch {
        // A restricted browser keeps the draft in memory only.
    }
}
