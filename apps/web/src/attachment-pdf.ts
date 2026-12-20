import { getDocument, PDFWorker, PasswordException } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';

function unreadable(error: unknown): never {
    if (error instanceof PasswordException) throw new Error('Unlock this PDF before attaching it.');
    throw new Error('Cannot read this PDF. Try exporting it as text.');
}

async function extract(data: Uint8Array, worker: PDFWorker, append: (text: string) => void) {
    // Data only: no URL, resource servers, rendering, forms or scripting layer.
    const task = getDocument({
        data,
        worker,
        verbosity: 0,
        stopAtErrors: true,
        useWorkerFetch: false,
        useWasm: false,
        disableFontFace: true,
        disableWorkerRendering: true,
        enableXfa: false,
        maxImageSize: 0
    });
    const pdf = await task.promise.catch(unreadable);
    if (pdf.numPages > 100) throw new Error('Choose a PDF with up to 100 pages.');
    let count = 0;
    for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i).catch(unreadable);
        if (i > 1) append('\n');
        const stream: ReadableStream<TextContent> = page.streamTextContent();
        const reader = stream.getReader();
        while (true) {
            const { value, done } = await reader.read().catch(unreadable);
            if (done) break;
            for (const item of value.items) {
                if (++count > 100_000)
                    throw new Error('This PDF is too complex. Send a smaller excerpt.');
                if ('str' in item) {
                    append(item.str);
                    if (item.hasEOL) append('\n');
                }
            }
        }
        page.cleanup();
    }
    await task.destroy();
}

export async function readPdf(data: Uint8Array, append: (text: string) => void) {
    // Supply a real, per-file worker port: never fall back to parsing on the UI thread.
    const port = new Worker(workerUrl, { type: 'module' });
    const worker = PDFWorker.create({ port, verbosity: 0 });
    let timeout: number | undefined;
    try {
        const failed = new Promise<never>((_, reject) => {
            port.onerror = () =>
                reject(new Error('Could not start the PDF reader. Reload and try again.'));
            timeout = window.setTimeout(
                () => reject(new Error('PDF processing timed out. Send a smaller excerpt.')),
                15_000
            );
        });
        await Promise.race([extract(data, worker, append), failed]);
    } finally {
        window.clearTimeout(timeout);
        worker.destroy();
        port.terminate();
    }
}
