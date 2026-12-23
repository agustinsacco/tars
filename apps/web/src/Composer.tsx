import {
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
    type RefObject
} from 'react';
import { useConnection, type Attachment } from './api';
import { prepareAttachments } from './attachments';
import { ChatIcon } from './ChatIcon';
import type { Conversation } from './conversation';
import { Icon, IconButton, Sheet } from './ui';

function Preview({ file, close }: { file: Attachment; close: () => void }) {
    return (
        <div
            onKeyDown={(event) => {
                if (event.key === 'Escape') event.stopPropagation();
            }}
        >
            <Sheet title={file.name} close={close}>
                <div className="eyebrow label">
                    Ready to send · {Math.ceil((file.data.length * 0.75) / 1024)} KiB
                </div>
                {file.mime === 'text/plain' ? (
                    <pre className="chatFileText">
                        {new TextDecoder().decode(
                            Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0))
                        )}
                    </pre>
                ) : (
                    <img
                        className="chatPreview"
                        src={`data:${file.mime};base64,${file.data}`}
                        alt={file.name}
                    />
                )}
                <p className="sub">
                    This is the prepared content your model will receive. The original file stays on
                    your device.
                </p>
            </Sheet>
        </div>
    );
}

const pickers = [
    { icon: 'camera', label: 'Take a photo', accept: 'image/*' },
    { icon: 'photo', label: 'Choose photos', accept: 'image/*' },
    {
        icon: 'file',
        label: 'Choose files',
        accept: '.pdf,.docx,.txt,.md,.csv,.tsv,.json,.xml,.yaml,.yml,.log,.html,.css,.js,.jsx,.ts,.tsx,.py,.rb,.go,.rs,.kt,.java,.swift,.sql,.sh,.c,.h,.cpp'
    }
] as const;

export function Composer({
    chat,
    field,
    name,
    actions,
    start,
    checkingVoice,
    privateMode
}: {
    chat: Conversation;
    field: RefObject<HTMLTextAreaElement | null>;
    name: string;
    actions: () => void;
    start: () => void;
    checkingVoice: boolean;
    privateMode: boolean;
}) {
    const { draft, setDraft, attachments, setAttachments, id, voice } = chat;
    const { online } = useConnection();
    const [menu, setMenu] = useState(false);
    const [preview, setPreview] = useState<Attachment>();
    const [preparing, setPreparing] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [issue, setIssue] = useState('');
    const inputs = useRef<HTMLInputElement[]>([]);
    const ready = !!draft.trim() || !!attachments.length;
    const disabled = !!id || preparing || !online;

    useLayoutEffect(() => {
        const input = field.current!;
        function resize() {
            input.style.height = 'auto';
            input.style.height = `${input.scrollHeight}px`;
        }
        resize();
        window.addEventListener('resize', resize);
        return () => window.removeEventListener('resize', resize);
    }, [draft, field]);

    async function add(files: File[]) {
        if (!files.length || preparing) return;
        const input = field.current!;
        setIssue('');
        setPreparing(true);
        try {
            const added = await prepareAttachments(files, attachments);
            // A scope change or logout unmounts this composer while a file may still be decoding.
            if (input.isConnected) setAttachments((current) => [...current, ...added]);
        } catch (error) {
            setIssue(error instanceof Error ? error.message : 'Could not attach this file.');
        } finally {
            setPreparing(false);
        }
    }

    const receive = useEffectEvent((files: FileList) => void add(Array.from(files)));
    useEffect(() => {
        function over(event: DragEvent) {
            if (!event.dataTransfer?.types.includes('Files')) return;
            event.preventDefault();
            if (!document.querySelector('dialog[open]')) setDragging(true);
        }
        function leave(event: DragEvent) {
            if (!event.relatedTarget) setDragging(false);
        }
        function drop(event: DragEvent) {
            setDragging(false);
            if (!event.dataTransfer?.files.length) return;
            event.preventDefault();
            if (!document.querySelector('dialog[open]')) receive(event.dataTransfer.files);
        }
        function paste(event: ClipboardEvent) {
            if (
                !event.clipboardData?.files.length ||
                document.querySelector('dialog[open]') ||
                event.target instanceof HTMLInputElement
            )
                return;
            event.preventDefault();
            receive(event.clipboardData.files);
        }
        window.addEventListener('dragover', over);
        window.addEventListener('dragleave', leave);
        window.addEventListener('drop', drop);
        window.addEventListener('paste', paste);
        return () => {
            window.removeEventListener('dragover', over);
            window.removeEventListener('dragleave', leave);
            window.removeEventListener('drop', drop);
            window.removeEventListener('paste', paste);
        };
    }, []);

    return (
        <>
            <form
                className="chatComposer"
                onSubmit={(e) => {
                    e.preventDefault();
                    if (!ready || disabled) return;
                    setIssue('');
                    void chat.send(draft);
                }}
            >
                {dragging && <div className="chatDrop mid">Drop files to attach</div>}
                {issue && (
                    <div className="notice between" role="alert">
                        {issue}
                        <IconButton
                            name="x"
                            label="Dismiss attachment error"
                            onClick={() => setIssue('')}
                        />
                    </div>
                )}
                {(!!attachments.length || preparing) && (
                    <div className="chatFiles flex" aria-label="Attachments" role="group">
                        {attachments.map((file, index) => (
                            <span className="chatFile flex" key={index} title={file.name}>
                                <button
                                    type="button"
                                    className="flex chatInspect"
                                    aria-label={`Preview ${file.name}`}
                                    onClick={() => setPreview(file)}
                                >
                                    {file.mime.startsWith('image/') ? (
                                        <img
                                            src={`data:${file.mime};base64,${file.data}`}
                                            width="30"
                                            height="30"
                                            alt=""
                                        />
                                    ) : (
                                        <ChatIcon name="file" />
                                    )}
                                    <span className="truncate">{file.name}</span>
                                </button>
                                <IconButton
                                    name="x"
                                    label={`Remove ${file.name}`}
                                    disabled={preparing}
                                    onClick={() => {
                                        setAttachments((current) =>
                                            current.filter((_, i) => i !== index)
                                        );
                                        setIssue('');
                                    }}
                                />
                            </span>
                        ))}
                        {preparing && <small role="status">Preparing files…</small>}
                    </div>
                )}
                <textarea
                    ref={field}
                    rows={1}
                    maxLength={32000}
                    aria-label={`Message ${name}`}
                    aria-describedby="chatKeys"
                    placeholder={`Ask ${name}…`}
                    value={draft}
                    autoComplete="off"
                    spellCheck={!privateMode}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                        if (
                            e.key !== 'Enter' ||
                            e.shiftKey ||
                            e.nativeEvent.isComposing ||
                            e.keyCode === 229
                        )
                            return;
                        e.preventDefault();
                        e.currentTarget.form!.requestSubmit();
                    }}
                />
                <div className="chatTools flex">
                    <IconButton name="plus" label="Quick actions" onClick={actions} />
                    <button
                        type="button"
                        className="icon"
                        aria-label="Add to message"
                        title="Add to message"
                        aria-haspopup="dialog"
                        disabled={preparing}
                        onClick={() => setMenu(true)}
                    >
                        <ChatIcon name="attach" />
                    </button>
                    <span className="grow" />
                    <span id="chatKeys">Enter to send · Shift + Enter for a new line</span>
                    {(ready || preparing) && (
                        <IconButton
                            type="submit"
                            name="send"
                            label="Send message"
                            className="primary"
                            disabled={disabled}
                        />
                    )}
                    {!preparing && (!ready || (!privateMode && !attachments.length)) && (
                        <IconButton
                            name="mic"
                            label={!privateMode ? 'Start voice conversation' : 'Talk'}
                            aria-describedby={!privateMode ? 'voiceNotice' : undefined}
                            className={ready ? 'signal' : 'primary'}
                            onClick={start}
                            aria-busy={checkingVoice}
                            disabled={disabled || checkingVoice}
                        />
                    )}
                </div>
            </form>
            {pickers.map(({ icon, label, accept }, index) => (
                <input
                    key={icon}
                    hidden
                    type="file"
                    aria-label={label}
                    accept={accept}
                    ref={(input) => {
                        if (input) inputs.current[index] = input;
                    }}
                    capture={icon === 'camera' ? 'environment' : undefined}
                    multiple={icon !== 'camera'}
                    onChange={(e) => {
                        void add(Array.from(e.target.files || []));
                        e.target.value = '';
                    }}
                />
            ))}
            {preview && <Preview file={preview} close={() => setPreview(undefined)} />}
            {menu && (
                <div
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') event.stopPropagation();
                    }}
                >
                    <Sheet title="Add to message" close={() => setMenu(false)}>
                        <div className="cell">
                            {pickers.map(({ icon, label }, index) => (
                                <button
                                    key={icon}
                                    className="row"
                                    onClick={() => {
                                        inputs.current[index].click();
                                        setMenu(false);
                                    }}
                                >
                                    <span className="tile">
                                        <ChatIcon name={icon} />
                                    </span>
                                    <b className="grow">{label}</b>
                                    <Icon name="go" />
                                </button>
                            ))}
                            <button
                                className="row"
                                disabled={disabled}
                                onClick={() => {
                                    setMenu(false);
                                    void voice.begin('dictation');
                                }}
                            >
                                <span className="tile">
                                    <Icon name="mic" />
                                </span>
                                <b className="grow">Dictate a message</b>
                                <Icon name="go" />
                            </button>
                        </div>
                        <p>
                            Up to 4 files · 4 MiB total. Photos are resized. Only text is sent from
                            PDF, DOCX, text and code files.
                        </p>
                    </Sheet>
                </div>
            )}
        </>
    );
}
