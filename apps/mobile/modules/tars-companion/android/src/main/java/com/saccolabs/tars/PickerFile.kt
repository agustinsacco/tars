package com.saccolabs.tars

import java.io.DataInputStream
import java.io.InputStream

internal const val MAX_PICK_COUNT = 4
internal const val MAX_SOURCE_BYTES = 16 * 1024 * 1024
internal const val MAX_PICK_BYTES = 32 * 1024 * 1024
internal const val DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

internal enum class PickerSource {
    CAMERA, LIBRARY, FILES;

    companion object {
        fun from(accept: Array<String>, capture: Boolean): PickerSource? {
            val types = accept.flatMap { it.split(',') }.map { it.trim().lowercase() }
            return when {
                types == listOf("image/*") -> if (capture) CAMERA else LIBRARY
                capture -> null
                types.any { it in setOf(".pdf", ".txt", ".docx", "application/pdf", "text/plain", DOCX) } -> FILES
                else -> null
            }
        }
    }
}

internal fun validPickCount(count: Int, multiple: Boolean) = count in 1..(if (multiple) MAX_PICK_COUNT else 1)

internal fun externalContent(scheme: String?, authority: String?, packageName: String): Boolean =
    scheme == "content" && authority != null && authority.matches(Regex("[A-Za-z0-9_.-]+")) &&
        authority != packageName && !authority.startsWith("$packageName.")

// Source limits precede web image resizing and document extraction. Never trust a provider's
// declared length alone, or give WebView a second chance to read different content from it.
internal class PickerFile private constructor(val name: String, val mime: String, capacity: Int) {
    private var bytes = ByteArray(capacity)
    private var writable = true
    @Volatile var size = 0
        private set

    @Synchronized fun write(offset: Long, count: Int, input: ByteArray): Int {
        require(writable)
        if (count !in 0..input.size || offset !in 0L..(bytes.size - count).toLong()) {
            discard() // An oversized camera output must not turn into a truncated, apparently valid JPEG.
            throw IllegalArgumentException()
        }
        input.copyInto(bytes, offset.toInt(), 0, count)
        size = maxOf(size, offset.toInt() + count)
        return count
    }

    @Synchronized fun read(offset: Long, count: Int, output: ByteArray): Int {
        if (offset !in 0L until size.toLong()) return 0
        val length = minOf(count, size - offset.toInt())
        bytes.copyInto(output, 0, offset.toInt(), offset.toInt() + length)
        return length
    }

    @Synchronized fun discard() {
        writable = false
        bytes = byteArrayOf()
        size = 0
    }

    @Synchronized fun seal() {
        writable = false
        require(size > 0)
        fun starts(vararg signature: Int) = size >= signature.size &&
            signature.indices.all { bytes[it] == signature[it].toByte() }
        require(when (mime) {
            "image/jpeg" -> starts(0xff, 0xd8, 0xff)
            "image/png" -> starts(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10)
            "image/webp" -> starts(0x52, 0x49, 0x46, 0x46) && size >= 12 && String(bytes, 8, 4) == "WEBP"
            "application/pdf" -> starts(0x25, 0x50, 0x44, 0x46, 0x2d)
            DOCX -> starts(0x50, 0x4b, 3, 4)
            else -> 0.toByte() !in bytes
        })
    }

    companion object {
        fun camera() = PickerFile("camera.jpg", "image/jpeg", MAX_SOURCE_BYTES)

        fun snapshot(name: String, size: Long, remaining: Int, source: PickerSource, input: InputStream): PickerFile {
            require(size in 1L..minOf(MAX_SOURCE_BYTES, remaining).toLong())
            require(name.length in 1..120 && name.none { it == '/' || it == '\\' || it.isISOControl() })
            val mime = when (name.substringAfterLast('.', "").lowercase()) {
                "jpg", "jpeg" -> "image/jpeg"
                "webp" -> "image/webp"
                "png" -> "image/png"
                "pdf" -> "application/pdf"
                "docx" -> DOCX
                "txt", "md", "csv", "tsv", "json", "xml", "yaml", "yml", "log", "html", "css", "js", "jsx",
                "ts", "tsx", "py", "rb", "go", "rs", "kt", "java", "swift", "sql", "sh", "c", "h", "cpp" -> "text/plain"
                else -> throw IllegalArgumentException()
            }
            require(source == PickerSource.FILES || (source == PickerSource.LIBRARY && mime.startsWith("image/")))
            return PickerFile(name, mime, size.toInt()).apply {
                DataInputStream(input).readFully(bytes)
                require(input.read() == -1)
                this.size = bytes.size
                seal()
            }
        }
    }
}
