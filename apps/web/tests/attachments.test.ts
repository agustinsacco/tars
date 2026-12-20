import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { prepareAttachments } from '../src/attachments.ts';
import { readDocx } from '../src/attachment-docx.ts';
import { encodePhoto } from '../src/attachment-photo.ts';

const MiB = 1024 * 1024;
const text = (data: string, name = 'notes.txt') => new File([data], name);

test('prepareAttachments preserves UTF-8, line endings and selection order, returning only new files', async () => {
    const existing = await prepareAttachments([text('keep me')], []);
    const files = [
        text('# café 📆\r\n', 'agenda.MD'),
        text('a,b\n1,2', 'data.csv'),
        text('throw Error()', 'test.ts')
    ];
    const added = await prepareAttachments(files, existing);
    assert.deepEqual(
        added,
        await Promise.all(
            files.map(async (file) => ({
                name: file.name,
                mime: 'text/plain',
                data: Buffer.from(await file.arrayBuffer()).toString('base64')
            }))
        )
    );
    assert.equal(existing.length, 1);
    assert.deepEqual(await prepareAttachments([], added), []);
    await assert.rejects(prepareAttachments([...files, text('5')], existing), /4 files/);
});

test('prepareAttachments counts decoded bytes, including padded base64 in the draft, without truncation', async () => {
    const existing = await prepareAttachments([text('💬')], []);
    const fit = text('é'.repeat((65536 - 4) / 2));
    const added = await prepareAttachments([fit], existing);
    assert.equal(Buffer.from(added[0].data, 'base64').length, 65532);
    await assert.rejects(prepareAttachments([fit, text('!')], existing), /64 KiB/);
    await assert.rejects(prepareAttachments([text('é'.repeat(32769))], []), /64 KiB/);
    const image = (size: number) => ({
        name: 'big.png',
        mime: 'image/png',
        data: Buffer.alloc(size).toString('base64')
    });
    const almostFull = [image(2 * MiB), image(2 * MiB - 1)];
    assert.equal((await prepareAttachments([text('a')], almostFull)).length, 1);
    await assert.rejects(prepareAttachments([text('é')], almostFull), /4 MiB/);
});

test('prepareAttachments rejects unsafe names, unsupported files, invalid UTF-8 and binary contents', async () => {
    for (const name of [
        'private/notes.txt',
        'private\\notes.txt',
        'bad\n.txt',
        'a'.repeat(117) + '.txt',
        '\u202etxt.pdf'
    ])
        await assert.rejects(prepareAttachments([text('x', name)], []), /Rename/);
    await assert.rejects(prepareAttachments([text('x', 'clip.mp4')], []), /Choose/);
    await assert.rejects(prepareAttachments([text('')], []), /empty/);
    await assert.rejects(prepareAttachments([text(' \n\t')], []), /No readable/);
    await assert.rejects(prepareAttachments([text('x\0y')], []), /binary/);
    await assert.rejects(
        prepareAttachments([new File([Uint8Array.of(0xff)], 'bad.txt')], []),
        /UTF-8/
    );
});

test('prepareAttachments preflights the entire selection before opening files', async () => {
    const file = (size: number) =>
        ({
            name: 'file.pdf',
            type: 'application/pdf',
            size,
            arrayBuffer: () => assert.fail('unexpected read')
        }) as File;
    await assert.rejects(prepareAttachments([file(16 * MiB + 1)], []), /16 MiB/);
    await assert.rejects(
        prepareAttachments([file(16 * MiB), file(16 * MiB), file(1)], []),
        /32 MiB/
    );
});

test('encodePhoto refuses forged formats and extreme raster dimensions before decoding', async () => {
    await assert.rejects(encodePhoto(text('<svg/>', 'fake.jpg')), /Cannot read/);
    const png = Buffer.from(
        '89504e470d0a1a0a0000000d49484452ffffffff000000020806000000000000000000000049444154',
        'hex'
    );
    await assert.rejects(encodePhoto(new File([png], 'huge.png')), /megapixels/);
});

test('readDocx rejects unsafe XML and bounds real expansion even with a forged ZIP entry size', () => {
    const archive = (xml: string) => zipSync({ 'word/document.xml': strToU8(xml) });
    const read = (bytes: Uint8Array) =>
        readDocx(bytes, () => assert.fail('unexpected document text'));
    assert.throws(() => read(archive('<!DOCTYPE doc><doc/>')), /Cannot read/);
    assert.throws(() => read(archive('<x/>'.repeat(50_001))), /too complex/);
    const huge = archive('x'.repeat(MiB + 1));
    assert.throws(() => read(huge), /too complex/);
    new DataView(huge.buffer).setUint32(22, 16, true);
    assert.throws(() => read(huge), /too complex/);
});
