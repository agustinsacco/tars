const invalidPhoto = 'Cannot read this photo. Choose a still JPEG, PNG or WebP image.';

// Bound the original raster before asking the browser to allocate a decoder surface.
function dimensions(view: DataView) {
    const u32 = (i: number) => view.getUint32(i);
    const u16 = (i: number) => view.getUint16(i);
    const byte = (i: number) => view.getUint8(i);
    const tag = (i: number) => String.fromCharCode(byte(i), byte(i + 1), byte(i + 2), byte(i + 3));
    if (u32(0) === 0x89504e47 && u32(4) === 0x0d0a1a0a && tag(12) === 'IHDR') {
        // PNG: acTL before IDAT would make this an animation.
        for (let i = 8; i + 8 <= view.byteLength; i += 12 + u32(i)) {
            if (tag(i + 4) === 'acTL') break;
            if (tag(i + 4) === 'IDAT') return { width: u32(16), height: u32(20), png: true };
        }
    } else if (u16(0) === 0xffd8) {
        // JPEG: skip metadata segments to find the start-of-frame marker.
        for (let i = 2; byte(i++) === 0xff;) {
            while (byte(i) === 0xff) i++;
            const marker = byte(i++);
            if (marker >= 0xc0 && marker <= 0xc2)
                return { width: u16(i + 5), height: u16(i + 3), png: false };
            if (marker === 0xda || marker === 0xd9 || u16(i) < 2) break;
            i += u16(i);
        }
    } else if (tag(0) === 'RIFF' && tag(8) === 'WEBP') {
        // Extended WebP declares a canvas in addition to the actual VP8/VP8L frame.
        let canvasWidth = 0,
            canvasHeight = 0;
        for (let i = 12; i + 8 <= view.byteLength;) {
            const chunk = tag(i);
            const size = view.getUint32(i + 4, true);
            if (chunk === 'VP8X') {
                if (canvasWidth || byte(i + 8) & 2) break;
                canvasWidth = 1 + (view.getUint32(i + 12, true) & 0xffffff);
                canvasHeight = 1 + (view.getUint32(i + 15, true) & 0xffffff);
            }
            if (chunk === 'VP8 ' || chunk === 'VP8L') {
                let width, height;
                if (chunk === 'VP8 ') {
                    width = view.getUint16(i + 14, true) & 0x3fff;
                    height = view.getUint16(i + 16, true) & 0x3fff;
                } else {
                    const bits = view.getUint32(i + 9, true);
                    width = 1 + (bits & 0x3fff);
                    height = 1 + ((bits >>> 14) & 0x3fff);
                }
                if (canvasWidth && (width !== canvasWidth || height !== canvasHeight)) break;
                return { width, height, png: false };
            }
            i += 8 + size + (size & 1);
        }
    }
    throw new Error(invalidPhoto);
}

export async function encodePhoto(file: File): Promise<Blob> {
    let header;
    try {
        header = dimensions(new DataView(await file.slice(0, 512 * 1024).arrayBuffer()));
    } catch {
        throw new Error(invalidPhoto);
    }
    const { width, height, png } = header;
    if (!width || !height || Math.max(width, height) > 8192 || width * height > 24_000_000)
        throw new Error('Choose a photo up to 24 megapixels and 8192 pixels on either side.');

    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => {
        throw new Error(invalidPhoto);
    });
    const canvas = document.createElement('canvas');
    try {
        // EXIF orientation can interchange width and height. Only canvas pixels leave the device.
        if (bitmap.width * bitmap.height !== width * height) throw new Error(invalidPhoto);
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Cannot process this photo. Try a smaller image.');
        let scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
        for (let attempt = 0; attempt < 5; attempt++, scale *= 0.75) {
            canvas.width = Math.max(1, Math.round(bitmap.width * scale));
            canvas.height = Math.max(1, Math.round(bitmap.height * scale));
            if (!png) {
                context.fillStyle = 'white';
                context.fillRect(0, 0, canvas.width, canvas.height);
            }
            context.imageSmoothingQuality = 'high';
            context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise<Blob | null>((resolve) =>
                canvas.toBlob(resolve, png ? 'image/png' : 'image/jpeg', 0.87)
            );
            if (!blob?.size) throw new Error(invalidPhoto);
            if (blob.size <= 2 * 1024 * 1024) return blob;
        }
        throw new Error('Cannot reduce this photo to 2 MiB. Choose a smaller image.');
    } finally {
        bitmap.close();
        canvas.width = canvas.height = 0;
    }
}
