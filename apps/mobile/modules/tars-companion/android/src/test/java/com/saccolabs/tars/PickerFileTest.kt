package com.saccolabs.tars

import java.io.EOFException
import org.junit.Assert.*
import org.junit.Test

class PickerFileTest {
    private val jpeg = byteArrayOf(-1, -40, -1, 1, 2)

    @Test fun onlyCameraInputRequestsCapture() {
        assertEquals(PickerSource.CAMERA, PickerSource.from(arrayOf("image/*"), true))
        assertEquals(PickerSource.LIBRARY, PickerSource.from(arrayOf("image/*"), false))
        assertEquals(PickerSource.FILES, PickerSource.from(arrayOf(".pdf,.txt,.docx"), false))
        assertEquals(PickerSource.FILES, PickerSource.from(arrayOf("application/pdf", "text/plain"), false))
        assertNull(PickerSource.from(arrayOf(".pdf"), true))
        assertNull(PickerSource.from(arrayOf("image/*", "text/plain"), true))
        assertNull(PickerSource.from(arrayOf("audio/*"), false))
        assertNull(PickerSource.from(arrayOf("*/*"), false))
    }

    @Test fun rejectsLocalOrAmbiguousAuthoritiesAndExcessSelections() {
        val app = "com.saccolabs.tars.preview"
        assertTrue(externalContent("content", "media", app))
        for (scheme in listOf(null, "file", "https", "android.resource", "data")) {
            assertFalse(externalContent(scheme, "media", app))
        }
        for (authority in listOf(null, "", app, "$app.picker", "0@$app.picker", "%70icker", "media/..")) {
            assertFalse(externalContent("content", authority, app))
        }
        assertFalse(validPickCount(0, true))
        assertTrue(validPickCount(1, false))
        assertFalse(validPickCount(2, false))
        assertTrue(validPickCount(4, true))
        assertFalse(validPickCount(5, true))
    }

    @Test fun snapshotsOnlyRecognizedFilesAndSafeBasenames() {
        fun snapshot(name: String, data: ByteArray, source: PickerSource = PickerSource.FILES) =
            PickerFile.snapshot(name, data.size.toLong(), MAX_PICK_BYTES, source, data.inputStream())
        assertEquals("image/jpeg", snapshot("photo.JPG", jpeg, PickerSource.LIBRARY).mime)
        assertEquals("application/pdf", snapshot("memo.pdf", "%PDF-1.5".toByteArray()).mime)
        assertEquals(DOCX, snapshot("memo.docx", byteArrayOf(80, 75, 3, 4)).mime)
        for (name in listOf("note.txt", "code.py", "table.csv")) {
            assertEquals("text/plain", snapshot(name, "café".toByteArray()).mime)
        }
        for (name in listOf("../note.txt", "a\\b.txt", "a\nb.txt", "x".repeat(117) + ".txt", "a.exe", "a.pdf", "a.docx", "a.jpg")) {
            assertThrows(IllegalArgumentException::class.java) { snapshot(name, "x".toByteArray()) }
        }
        assertThrows(IllegalArgumentException::class.java) { snapshot("a.txt", byteArrayOf(0)) }
        assertThrows(IllegalArgumentException::class.java) { snapshot("a.txt", byteArrayOf(2), PickerSource.LIBRARY) }
    }

    @Test fun enforcesSourceAndRemainingBudgetsEvenWhenProvidersMisreportLengths() {
        fun read(size: Long, remaining: Int = MAX_PICK_BYTES) =
            PickerFile.snapshot("photo.jpg", size, remaining, PickerSource.LIBRARY, jpeg.inputStream())
        assertEquals(5, read(5, 5).size)
        assertThrows(EOFException::class.java) { read(6) }
        assertThrows(IllegalArgumentException::class.java) { read(4) }
        assertThrows(IllegalArgumentException::class.java) { read(5, 4) }
        assertThrows(IllegalArgumentException::class.java) { read(16L * 1024 * 1024 + 1) }
        assertThrows(IllegalArgumentException::class.java) { read(Long.MAX_VALUE) }
        assertThrows(IllegalArgumentException::class.java) { read(-1) }
    }

    @Test fun cameraOutputIsSeekableThenImmutableAndRevocableForOpenHandles() {
        val file = PickerFile.camera()
        file.write(3, 2, jpeg.copyOfRange(3, 5))
        file.write(0, 3, jpeg)
        file.seal()
        assertThrows(IllegalArgumentException::class.java) { file.write(0, 1, byteArrayOf(1)) }
        val result = ByteArray(5)
        assertEquals(5, file.read(0, 5, result))
        assertArrayEquals(jpeg, result)
        assertEquals(2, file.read(3, 5, result))
        assertEquals(0, file.read(5, 5, result))
        file.discard()
        assertEquals(0, file.read(0, 5, result))
    }

    @Test fun cameraRejectsEmptySpoofedAndPartialOversizeResults() {
        assertThrows(IllegalArgumentException::class.java) { PickerFile.camera().seal() }
        val spoofed = PickerFile.camera()
        spoofed.write(0, 3, byteArrayOf(1, 2, 3))
        assertThrows(IllegalArgumentException::class.java) { spoofed.seal() }
        val file = PickerFile.camera()
        file.write(0, jpeg.size, jpeg)
        assertThrows(IllegalArgumentException::class.java) { file.write(MAX_SOURCE_BYTES.toLong(), 1, jpeg) }
        assertThrows(IllegalArgumentException::class.java) { file.seal() }
    }
}
