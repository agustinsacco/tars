import type { AttachmentContext } from '../types/index.js';

/**
 * Common message structure across all channels
 */
export interface ChannelMessage {
    /** ID on the platform, when it has one. */
    id?: string;
    content: string;
    /** Text of the earlier message the sender replied to, with the platform's Reply. */
    replyTo?: string;
    senderId: string;
    senderName: string;
    channelId: string;
    attachments?: AttachmentContext[];
    metadata?: Record<string, unknown>;
    reply: (content: string, attachments?: string[]) => Promise<void>;
    /** Called with the error text whenever routing reports an error for this message. */
    reportError?: (message: string) => void;
    startTyping: () => void;
    stopTyping: () => void;
}

/**
 * Interface for communication platforms (Discord, etc.)
 */
export interface CommunicationChannel {
    readonly id: string;
    readonly isEnabled: boolean;
    /**
     * Whether inbound messages are the owner's own activity. Defaults to true. A channel that sets
     * false never becomes the notification target and never delays owner-priority work.
     */
    readonly tracksActivity?: boolean;

    /**
     * Initialize and connect to the platform
     */
    start(): Promise<void>;

    /**
     * Disconnect from the platform
     */
    stop(): Promise<void>;

    /**
     * Send a proactive notification to the user
     */
    notify(content: string, attachments?: string[]): Promise<void>;

    /**
     * Start a transient status notification that later status updates may edit.
     */
    sendStatus(content: string): Promise<void>;

    /**
     * Edit the last proactive status notification in-place.
     * Returns false if there is no message to edit or the edit failed (e.g. rate-limited).
     */
    editStatus(content: string): Promise<boolean>;

    /**
     * Clear the tracked status message (e.g. on new user prompt).
     */
    clearStatus(): void;

    /**
     * Register a callback for incoming messages
     */
    onMessage(handler: (message: ChannelMessage) => Promise<void>): void;
}
