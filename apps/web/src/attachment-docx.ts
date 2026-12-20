import { Unzip, UnzipInflate } from 'fflate';

const xmlLimit = 1024 * 1024;
const invalid = 'Cannot read this DOCX. Export the document as UTF-8 text.';
const tooLarge = 'This DOCX is too complex. Send a smaller excerpt or export as text.';

function documentXml(data: Uint8Array) {
    const output = new Uint8Array(xmlLimit);
    let length = 0;
    let entries = 0;
    let found = false;
    let complete = false;
    const archive = new Unzip((file) => {
        if (++entries > 512) throw new Error(tooLarge);
        // Never inflate images, relationships, macros, or other archive members.
        if (file.name !== 'word/document.xml') return;
        if (found) throw new Error(invalid);
        found = true;
        if (file.originalSize !== undefined && file.originalSize > xmlLimit)
            throw new Error(tooLarge);
        file.ondata = (error, chunk, final) => {
            if (error) throw error;
            if (length + chunk.length > xmlLimit) throw new Error(tooLarge);
            output.set(chunk, length);
            length += chunk.length;
            if (final) complete = file.originalSize === undefined || length === file.originalSize;
        };
        file.start();
    });
    archive.register(UnzipInflate);
    // Bound each inflate operation even if the ZIP lies about the expanded size.
    for (let i = 0; i < data.length; i += 1024)
        archive.push(data.subarray(i, i + 1024), i + 1024 >= data.length);
    if (!complete) throw new Error(invalid);
    return new TextDecoder('utf-8', { fatal: true }).decode(output.subarray(0, length));
}

export function readDocx(data: Uint8Array, append: (text: string) => void) {
    let xml: string;
    try {
        xml = documentXml(data);
    } catch (error) {
        if (error instanceof Error && error.message === tooLarge) throw error;
        throw new Error(invalid);
    }
    if (/<!DOCTYPE|<\?xml-stylesheet/i.test(xml)) throw new Error(invalid);
    // Also bound DOM allocation for dense XML with very little readable text.
    let tags = 0;
    for (let i = xml.indexOf('<'); i !== -1; i = xml.indexOf('<', i + 1)) {
        if (++tags > 50_000) throw new Error(tooLarge);
    }
    const document = new DOMParser().parseFromString(xml, 'application/xml');
    const root = document.documentElement;
    const ns = root.namespaceURI;
    if (
        root.localName !== 'document' ||
        document.querySelector('parsererror') ||
        (ns !== 'http://schemas.openxmlformats.org/wordprocessingml/2006/main' &&
            ns !== 'http://purl.oclc.org/ooxml/wordprocessingml/main')
    )
        throw new Error(invalid);
    const body = root.getElementsByTagNameNS(ns, 'body')[0];
    if (!body) throw new Error(invalid);
    let paragraph = false;
    for (const node of body.getElementsByTagNameNS(ns, '*')) {
        switch (node.localName) {
            case 'p':
                if (paragraph) append('\n');
                paragraph = true;
                break;
            case 't':
                if (node.childElementCount) throw new Error(invalid);
                append(node.textContent ?? '');
                break;
            case 'tab':
                append('\t');
                break;
            case 'br':
            case 'cr':
                append('\n');
                break;
        }
    }
}
