import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChatIcon } from './ChatIcon';
import { Icon } from './ui';

export function CopyButton({ text, code }: { text: () => string; code?: boolean }) {
    const [feedback, setFeedback] = useState('');
    const label = code ? 'Copy code' : 'Copy message';
    useEffect(() => {
        if (!feedback) return;
        const timer = setTimeout(() => setFeedback(''), 2200);
        return () => clearTimeout(timer);
    }, [feedback]);
    async function copy() {
        try {
            await navigator.clipboard.writeText(text());
            setFeedback('Copied');
        } catch {
            setFeedback('Copy failed');
        }
    }
    return (
        <button
            type="button"
            className="icon chatCopy"
            aria-label={label}
            title={label}
            onClick={copy}
        >
            {feedback === 'Copied' ? <Icon name="ok" /> : <ChatIcon name="copy" />}
            <span role="status">{feedback}</span>
        </button>
    );
}

function CodeBlock({ children }: { children?: ReactNode }) {
    const block = useRef<HTMLPreElement>(null);
    return (
        <div className="chatCode">
            <CopyButton code text={() => block.current!.textContent.replace(/\n$/, '')} />
            <pre ref={block} tabIndex={0}>
                {children}
            </pre>
        </div>
    );
}

const components: Components = {
    pre: CodeBlock,
    table: ({ children }) => (
        <div className="chatTable" tabIndex={0}>
            <table>{children}</table>
        </div>
    ),
    img: ({ alt }) => <span className="sub">{alt || 'Image omitted'}</span>,
    a: ({ children, href }) =>
        href ? (
            <a href={href} title={href} target="_blank" rel="noopener noreferrer nofollow">
                {children}
            </a>
        ) : (
            <>{children}</>
        )
};

// Assistant output is untrusted. Never resolve relative links against the companion host.
function safeUrl(value: string, key: string) {
    if (key !== 'href' || !/^https?:\/\//i.test(value)) return;
    try {
        const url = new URL(value);
        if (!url.username && !url.password) return url.href;
    } catch {
        // Incomplete links can occur while a reply is streaming.
    }
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
    return (
        <div className="chatMarkdown">
            <ReactMarkdown
                skipHtml
                urlTransform={safeUrl}
                components={components}
                remarkPlugins={[remarkGfm]}
            >
                {text}
            </ReactMarkdown>
        </div>
    );
});
