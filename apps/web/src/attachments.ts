import type { Attachment } from './api';

const MiB = 1024 * 1024;
const textLimit =
    'Documents can contain up to 64 KiB of UTF-8 text combined. Send a smaller excerpt.';
const totalLimit =
    'Attachments must fit within 4 MiB combined. Remove a file or use smaller photos.';
const textFile =
    /\.(txt|text|md|markdown|mdx|csv|tsv|log|jsonl?|ya?ml|toml|ini|xml|html?|css|s[ac]ss|[cm]?[jt]sx?|py|rb|rs|go|java|kt|swift|[ch](pp)?|cs|php|sql|sh|bash|zsh|ps1|lua|r|diff|patch)$/i;

function format(file: File): 'photo' | 'pdf' | 'docx' | 'text' {
    if (/\.(jpe?g|png|webp)$/i.test(file.name) || /^image\/(jpeg|png|webp)$/.test(file.type))
        return 'photo';
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') return 'pdf';
    if (
        /\.docx$/i.test(file.name) ||
        file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    )
        return 'docx';
    if (textFile.test(file.name) || /^text\/(plain|markdown|csv)$/.test(file.type)) return 'text';
    throw new Error('Choose a JPEG, PNG, WebP, PDF, DOCX or UTF-8 text file.');
}

function base64(bytes: Uint8Array) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 16384)
        binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return btoa(binary);
}

async function documentBytes(
    file: File,
    kind: 'pdf' | 'docx' | 'text',
    textBudget: number,
    totalBudget: number
) {
    const remaining = Math.min(textBudget, totalBudget);
    const overflow = textBudget <= totalBudget ? textLimit : totalLimit;
    if (remaining <= 0 || (kind === 'text' && file.size > remaining)) throw new Error(overflow);
    const source = new Uint8Array(
        await file.arrayBuffer().catch(() => {
            throw new Error('Cannot open this file. Save a local copy and try again.');
        })
    );
    const output = new Uint8Array(remaining);
    const encoder = new TextEncoder();
    let length = 0;
    let hasText = false;
    function append(text: string) {
        const { read, written } = encoder.encodeInto(text, output.subarray(length));
        if (read !== text.length) throw new Error(overflow);
        if (/(?![\n\r\t])\p{Cc}/u.test(text))
            throw new Error('The file contains binary data. Export it as UTF-8 text.');
        length += written;
        hasText ||= /\S/.test(text);
    }
    if (kind === 'pdf') {
        const { readPdf } = await import('./attachment-pdf');
        await readPdf(source, append);
    } else if (kind === 'docx') {
        const { readDocx } = await import('./attachment-docx');
        readDocx(source, append);
    } else {
        let text: string;
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(source);
        } catch {
            throw new Error('Cannot read this file as UTF-8. Export it as UTF-8 text.');
        }
        append(text);
    }
    if (!hasText)
        throw new Error('No readable text found. For scans, attach photos of the pages instead.');
    return output.subarray(0, length);
}

/** Prepare only this selection, accounting for files already in the draft. */
export async function prepareAttachments(
    files: File[],
    existing: Attachment[]
): Promise<Attachment[]> {
    if (existing.length + files.length > 4) throw new Error('Attach up to 4 files per message.');
    let sourceBytes = 0;
    const selection = files.map((file) => {
        const { name, size } = file;
        if (
            !name.trim() ||
            name === '.' ||
            name === '..' ||
            name.length > 120 ||
            /[/\\\p{Cc}\p{Bidi_Control}]/u.test(name)
        )
            throw new Error(
                'Rename the file using up to 120 characters without paths or control characters.'
            );
        if (!size) throw new Error('Cannot attach an empty file.');
        sourceBytes += size;
        if (size > 16 * MiB || sourceBytes > 32 * MiB)
            throw new Error('Choose files up to 16 MiB each and 32 MiB per selection.');
        return { file, kind: format(file) };
    });

    let total = 4 * MiB;
    let text = 64 * 1024;
    for (const { mime, data } of existing) {
        const size = (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
        total -= size;
        if (mime === 'text/plain') text -= size;
    }

    const added: Attachment[] = [];
    // Decode serially: do not keep several full-size camera bitmaps alive at once.
    for (const { file, kind } of selection) {
        if (total <= 0) throw new Error(totalLimit);
        let mime = 'text/plain';
        let bytes: Uint8Array;
        if (kind === 'photo') {
            const { encodePhoto } = await import('./attachment-photo');
            const photo = await encodePhoto(file);
            if (photo.size > total) throw new Error(totalLimit);
            mime = photo.type;
            bytes = new Uint8Array(await photo.arrayBuffer());
        } else {
            bytes = await documentBytes(file, kind, text, total);
            text -= bytes.length;
        }
        total -= bytes.length;
        added.push({ name: file.name, mime, data: base64(bytes) });
    }
    return added;
}
