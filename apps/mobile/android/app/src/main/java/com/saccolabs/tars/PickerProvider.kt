package com.saccolabs.tars

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.MatrixCursor
import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.os.ProxyFileDescriptorCallback
import android.os.storage.StorageManager
import android.provider.OpenableColumns.DISPLAY_NAME
import android.provider.OpenableColumns.SIZE
import android.system.ErrnoException
import android.system.OsConstants
import java.io.FileNotFoundException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/** Seekable camera output and WebView input without a cache file, media-store entry or filesystem path. */
class PickerProvider : ContentProvider() {
    companion object {
        private val files = ConcurrentHashMap<Uri, PickerFile>()
        private val io by lazy { Handler(HandlerThread("picker-files").apply { start() }.looper) }

        internal fun publish(context: Context, file: PickerFile): Uri {
            val uri = Uri.Builder().scheme("content").authority("${context.packageName}.picker")
                .appendPath("${UUID.randomUUID()}.${file.name.substringAfterLast('.')}").build()
            files[uri] = file
            return uri
        }

        internal fun discard(uri: Uri) { files.remove(uri)?.discard() }
    }

    override fun onCreate() = true
    override fun getType(uri: Uri) = files[uri]?.mime

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       selectionArgs: Array<out String>?, sortOrder: String?): MatrixCursor? {
        val file = files[uri] ?: return null
        val columns = (projection ?: arrayOf(DISPLAY_NAME, SIZE)).filter { it == DISPLAY_NAME || it == SIZE }
        return MatrixCursor(columns.toTypedArray(), 1).apply {
            addRow(columns.map { if (it == DISPLAY_NAME) file.name else file.size })
        }
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val file = files[uri] ?: throw FileNotFoundException()
        val storage = checkNotNull(context?.getSystemService(StorageManager::class.java))
        return storage.openProxyFileDescriptor(ParcelFileDescriptor.parseMode(mode), object : ProxyFileDescriptorCallback() {
            override fun onGetSize() = file.size.toLong()
            override fun onRead(offset: Long, size: Int, data: ByteArray) = file.read(offset, size, data)
            override fun onWrite(offset: Long, size: Int, data: ByteArray) = try {
                file.write(offset, size, data)
            } catch (_: IllegalArgumentException) {
                throw ErrnoException("write", OsConstants.EACCES)
            }
            override fun onFsync() {}
            override fun onRelease() {}
        }, io)
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
}
