const paths = {
    panel: 'M3 4h18v16H3zM9 4v16',
    panelRight: 'M3 4h18v16H3zM15 4v16',
    talk: 'M21 11a9 9 0 0 1-9 9H4l1.6-3.6A9 9 0 1 1 21 11M8 11h.1m3.9 0h.1m3.9 0h.1',
    plan: 'M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M8 14h3m2 0h3m-8 3h3',
    inbox: 'M3 14l3-10h12l3 10v6H3zM3 14h5l2 3h4l2-3h5',
    settings: 'M4 6h6m4 0h6M4 12h11m4 0h1M4 18h2m4 0h10M10 4h4v4h-4zM15 10h4v4h-4zM6 16h4v4H6z',
    mic: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v4',
    plus: 'M12 5v14M5 12h14',
    go: 'M9 6l6 6-6 6',
    back: 'M15 6l-6 6 6 6',
    send: 'M12 20V4m-7 7 7-7 7 7',
    x: 'M6 6l12 12M6 18 18 6',
    ok: 'M4 12l5 5L20 6',
    wave: 'M3 10v4m4-9v14m5-17v20m5-16v12m4-8v4',
    host: 'M3 4h18v7H3zM3 14h18v6H3zM6 7h2m-2 10h2',
    memory: 'M12 3a5 5 0 1 1 0 10 5 5 0 0 1 0-10M8 10a5 5 0 1 0 4 8 5 5 0 1 0 4-8',
    browser: 'M3 4h18v16H3zM3 9h18M6 6.5h.1m3 0h.1',
    shield: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 12l3 3 5-6',
    stop: 'M6 6h12v12H6z',
    pulse: 'M2 12h5l3-8 4 16 3-8h5',
    moon: 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12',
    link: 'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
    terminal: 'M4 6l6 6-6 6m8 0h8',
    refresh: 'M20 10a8 8 0 1 0-2 8m2-14v6h-6',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0m-9-5v5l4 2',
    mute: 'M3 3l18 18M5 11a7 7 0 0 0 12 5m2-4v-1M9 5a3 3 0 0 1 6 0v6M12 18v4',
    star: 'M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6z',
    edit: 'M4 20l4-1L21 6l-3-3L5 16zM14 7l3 3'
};
import { useEffect, useRef, type ReactNode, type ButtonHTMLAttributes } from 'react';
import logo from './mark.webp';

export type SymbolName = keyof typeof paths;
export function Icon({ name }: { name: SymbolName }) {
    return (
        <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d={paths[name]} />
        </svg>
    );
}
export function Brand() {
    return (
        <span className="flex brand">
            <img alt="" src={logo} />
            TARS
        </span>
    );
}
export function IconButton({
    name,
    label,
    className = '',
    ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { name: SymbolName; label: string }) {
    return (
        <button
            type="button"
            className={`icon ${className}`}
            aria-label={label}
            title={label}
            {...rest}
        >
            <Icon name={name} />
        </button>
    );
}
export function Tile({ name, signal }: { name: SymbolName; signal?: boolean }) {
    return (
        <span className={`tile ${signal ? 'signal' : ''}`}>
            <Icon name={name} />
        </span>
    );
}
export function Row({
    icon,
    title,
    detail,
    signal,
    onClick,
    checked,
    disabled
}: {
    icon: SymbolName;
    title: string;
    detail?: string;
    signal?: boolean;
    onClick?: () => void;
    checked?: boolean;
    disabled?: boolean;
}) {
    const content = (
        <>
            <Tile name={icon} signal={signal} />
            <span className="grow">
                <b>{title}</b>
                {detail && <span className="sub">{detail}</span>}
            </span>
        </>
    );
    if (!onClick) return <div className="row">{content}</div>;
    return (
        <button
            type="button"
            className="row"
            onClick={onClick}
            disabled={disabled}
            role={checked !== undefined ? 'switch' : undefined}
            aria-checked={checked}
        >
            {content}
            {checked === undefined ? (
                <Icon name="go" />
            ) : (
                <span className={`switch ${checked ? 'yes' : ''}`} />
            )}
        </button>
    );
}
export function Sheet({
    title,
    children,
    close
}: {
    title: string;
    children: ReactNode;
    close: () => void;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const el = ref.current!;
        el.showModal();
        return () => el.close();
    }, []);
    return (
        <dialog
            ref={ref}
            className="sheet stack"
            aria-label={title}
            onCancel={close}
            onClick={(e) => {
                if (e.target === e.currentTarget) {
                    const r = e.currentTarget.getBoundingClientRect();
                    if (
                        e.clientX < r.left ||
                        e.clientX > r.right ||
                        e.clientY < r.top ||
                        e.clientY > r.bottom
                    )
                        close();
                }
            }}
        >
            <div className="between">
                <h2>{title}</h2>
                <IconButton name="x" label="Close" onClick={close} />
            </div>
            {children}
        </dialog>
    );
}
export function Problem({ error, retry }: { error: Error | null; retry?: () => void }) {
    if (!error) return null;
    return (
        <div className="notice" role="alert">
            {error.message}{' '}
            {retry && (
                <button type="button" onClick={retry}>
                    <b>Retry</b>
                </button>
            )}
        </div>
    );
}
export function Loading({
    query
}: {
    query: {
        error: Error | null;
        isPending: boolean;
        fetchStatus?: string;
        refetch: () => unknown;
    };
}) {
    if (query.isPending && (query.fetchStatus === 'paused' || query.fetchStatus === 'idle'))
        return (
            <p role="status" className="sub">
                Waiting for a connection…
            </p>
        );
    return query.isPending ? (
        <p className="sub loadingSignal" role="status">
            <span aria-hidden="true">
                <i />
                <i />
                <i />
            </span>{' '}
            Loading…
        </p>
    ) : (
        <Problem error={query.error} retry={query.refetch} />
    );
}
export function Select({
    label,
    value,
    options,
    onChange
}: {
    label: string;
    value: string;
    options: string[];
    onChange: (v: string) => void;
}) {
    return (
        <label className="field">
            {label}
            <select value={value} onChange={(e) => onChange(e.target.value)}>
                {[...new Set([value, ...options])].map((v) => (
                    <option key={v} value={v}>
                        {v || 'Not set'}
                    </option>
                ))}
            </select>
        </label>
    );
}
