import { requireNativeModule } from 'expo';

export type Identity = { origin: string; fingerprint: string };
export type ReminderStatus = 'off' | 'on' | 'blocked' | 'paused';

/** The native side of the app. Credentials stay there: no call returns a token or a TLS key. */
export type Companion = {
    readonly supportsUpdates: boolean;
    readonly supportsReminders: boolean;
    updates(): void;
    /** The paired host's address, or null before pairing. */
    saved(): Promise<string | null>;
    inspect(url: string, expected: string): Promise<Identity>;
    start(code: string, name: string): Promise<string>;
    claim(): Promise<boolean>;
    /** Opens the verified conversation. Resolves when it closes, with a reason unless the owner closed it. */
    open(): Promise<string | null>;
    /** An empty string means the owner chose to type the code. */
    scan(): Promise<string | null>;
    forget(): Promise<void>;
    lastIssue(): Promise<string | null>;
    reminderStatus(): Promise<ReminderStatus>;
    setReminders(enabled: boolean): Promise<ReminderStatus>;
};

export default requireNativeModule<Companion>('TarsCompanion');
