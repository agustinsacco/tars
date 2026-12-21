import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { mobile, preview } from './api';

interface InstallPrompt extends Event {
    prompt(): Promise<unknown>;
}
const Install = createContext<(() => void) | null>(null);

export function InstallProvider({ children }: { children: ReactNode }) {
    const [prompt, setPrompt] = useState<InstallPrompt>();
    useEffect(() => {
        if (preview || mobile || !window.isSecureContext) return;
        if (import.meta.env.PROD && 'serviceWorker' in navigator) {
            // Let updates activate normally, never reload a live conversation.
            void navigator.serviceWorker
                .register('/sw.js', { updateViaCache: 'none' })
                .catch(() => {
                    console.warn('Tars offline launch is unavailable.');
                });
        }
        function offer(event: Event) {
            event.preventDefault();
            setPrompt(event as InstallPrompt);
        }
        const clear = () => setPrompt(undefined);
        window.addEventListener('beforeinstallprompt', offer);
        window.addEventListener('appinstalled', clear);
        // The native WebView forbids manifest loads and handles installation separately.
        const manifest = document.createElement('link');
        manifest.rel = 'manifest';
        manifest.href = '/manifest.webmanifest';
        document.head.append(manifest);
        return () => {
            manifest.remove();
            window.removeEventListener('beforeinstallprompt', offer);
            window.removeEventListener('appinstalled', clear);
        };
    }, []);
    function install() {
        setPrompt(undefined);
        void prompt?.prompt().catch(() => console.warn('Use your browser menu to install Tars.'));
    }
    return <Install.Provider value={prompt ? install : null}>{children}</Install.Provider>;
}

export function InstallButton() {
    const install = useContext(Install);
    return (
        install && (
            <button className="soft" type="button" onClick={install}>
                Install Tars
            </button>
        )
    );
}
