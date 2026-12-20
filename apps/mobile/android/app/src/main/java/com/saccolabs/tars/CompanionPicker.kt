package com.saccolabs.tars

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.Process
import android.provider.MediaStore
import android.provider.OpenableColumns.DISPLAY_NAME
import android.provider.OpenableColumns.SIZE
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import android.widget.Toast
import java.util.concurrent.Executor

internal class CompanionPicker private constructor(
    private val activity: Activity,
    private val workers: Executor,
    private val source: PickerSource,
    private val multiple: Boolean,
    private var callback: ValueCallback<Array<Uri>>?
) {
    companion object {
        const val REQUEST = 2
        private const val CAMERA_GRANTS = Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION

        fun create(activity: Activity, workers: Executor, params: FileChooserParams,
                   callback: ValueCallback<Array<Uri>>): CompanionPicker? {
            val source = PickerSource.from(params.acceptTypes, params.isCaptureEnabled) ?: return null
            val multiple = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
            if (!multiple && params.mode != FileChooserParams.MODE_OPEN) return null
            return CompanionPicker(activity, workers, source, multiple, callback)
        }
    }

    private enum class Phase { INTERRUPT, PERMISSION, LAUNCH, PICKING, RESULT, READING, DONE }
    private var phase = Phase.INTERRUPT
    private var camera: PickerFile? = null
    private var selection = emptyList<Uri>()
    private val cancellation = CancellationSignal()
    private val published = mutableListOf<Uri>()
    val pending get() = phase != Phase.DONE
    val external get() = phase == Phase.PERMISSION || phase == Phase.PICKING

    fun start() {
        if (phase != Phase.INTERRUPT) return
        if (source == PickerSource.CAMERA && activity.checkSelfPermission(Manifest.permission.CAMERA) != PERMISSION_GRANTED) {
            phase = Phase.PERMISSION
            runCatching { activity.requestPermissions(arrayOf(Manifest.permission.CAMERA), REQUEST) }.onFailure { cancel() }
        } else {
            phase = Phase.LAUNCH
            resume()
        }
    }

    fun permissionResult(granted: Boolean) {
        if (phase != Phase.PERMISSION) return
        if (granted && activity.checkSelfPermission(Manifest.permission.CAMERA) == PERMISSION_GRANTED) phase = Phase.LAUNCH
        else cancel()
    }

    // Android can deliver results before onResume and before the pinned host has been reverified.
    fun result(code: Int, data: Intent?) {
        if (phase != Phase.PICKING) return
        if (code != Activity.RESULT_OK) return cancel()
        try {
            if (source == PickerSource.CAMERA) {
                revokeCamera()
                checkNotNull(camera).seal() // Ignore all camera-supplied URIs, thumbnails and extras.
            } else {
                val clips = data?.clipData
                selection = if (clips == null) listOf(checkNotNull(data?.data)) else {
                    require(validPickCount(clips.itemCount, multiple))
                    List(clips.itemCount) { checkNotNull(clips.getItemAt(it).uri) }
                }
                require(selection.distinct().size == selection.size)
            }
            phase = Phase.RESULT
        } catch (_: Exception) { invalidSelection() }
    }

    fun resume() {
        when (phase) {
            Phase.LAUNCH -> try {
                val intent = intent()
                phase = Phase.PICKING
                activity.startActivityForResult(intent, REQUEST)
            } catch (_: Exception) {
                cancel()
                Toast.makeText(activity, "Could not open the picker.", Toast.LENGTH_SHORT).show()
            }
            Phase.RESULT -> if (source == PickerSource.CAMERA) complete() else {
                phase = Phase.READING
                workers.execute {
                    val files = runCatching { snapshots() }.getOrNull()
                    activity.runOnUiThread {
                        if (phase != Phase.READING) return@runOnUiThread
                        if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread cancel()
                        if (files == null) return@runOnUiThread invalidSelection()
                        for (file in files) published += PickerProvider.publish(activity, file)
                        complete()
                    }
                }
            }
            else -> Unit
        }
    }

    private fun intent(): Intent {
        if (source == PickerSource.CAMERA) {
            val file = PickerFile.camera()
            camera = file
            val uri = PickerProvider.publish(activity, file)
            published += uri
            return Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                clipData = ClipData.newRawUri("camera", uri)
                addFlags(CAMERA_GRANTS)
            }
        }
        if (source == PickerSource.LIBRARY && Build.VERSION.SDK_INT >= 33) {
            return Intent(MediaStore.ACTION_PICK_IMAGES).apply {
                type = "image/*"
                if (multiple) putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MAX_PICK_COUNT)
            }
        }
        return Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
            type = if (source == PickerSource.LIBRARY) "image/*" else "*/*"
            if (source == PickerSource.FILES) putExtra(Intent.EXTRA_MIME_TYPES, arrayOf(
                "text/*", "application/pdf", DOCX, "application/json", "application/xml", "application/javascript",
                "application/octet-stream", "image/jpeg", "image/png", "image/webp"
            ))
        }
    }

    private fun snapshots(): List<PickerFile> {
        var remaining = MAX_PICK_BYTES
        val resolver = activity.contentResolver
        return selection.map { selected ->
            cancellation.throwIfCanceled()
            val uri = Uri.parse(selected.toString())
            require(externalContent(uri.scheme, uri.encodedAuthority, activity.packageName))
            require(activity.checkUriPermission(uri, Process.myPid(), Process.myUid(),
                Intent.FLAG_GRANT_READ_URI_PERMISSION) == PERMISSION_GRANTED)
            val provider = activity.packageManager.resolveContentProvider(checkNotNull(uri.authority), 0)
            require(provider?.applicationInfo?.uid != Process.myUid())
            val (name, size) = checkNotNull(resolver.query(uri, arrayOf(DISPLAY_NAME, SIZE), null, null, null, cancellation)).use {
                require(it.moveToFirst())
                it.getString(it.getColumnIndexOrThrow(DISPLAY_NAME)) to it.getLong(it.getColumnIndexOrThrow(SIZE))
            }
            checkNotNull(resolver.openAssetFileDescriptor(uri, "r", cancellation)).use { descriptor ->
                descriptor.createInputStream().use { input ->
                    cancellation.setOnCancelListener { runCatching { input.close() } }
                    try {
                        PickerFile.snapshot(name, size, remaining, source, input).also { remaining -= it.size }
                    } finally { cancellation.setOnCancelListener(null) }
                }
            }
        }
    }

    private fun revokeCamera() {
        if (camera != null) runCatching { activity.revokeUriPermission(published.single(), CAMERA_GRANTS) }
    }

    private fun invalidSelection() {
        cancel()
        Toast.makeText(activity, "Choose up to four supported files, 16 MB each and 32 MB total.", Toast.LENGTH_LONG).show()
    }

    private fun complete() {
        phase = Phase.DONE
        val result = callback
        callback = null
        runCatching { result?.onReceiveValue(published.toTypedArray()) }.onFailure { cancel() }
    }

    fun cancel(rendererGone: Boolean = false) {
        cancellation.cancel()
        revokeCamera()
        published.forEach(PickerProvider::discard)
        published.clear()
        camera = null
        phase = Phase.DONE
        val result = callback
        callback = null
        if (!rendererGone) runCatching { result?.onReceiveValue(null) }
    }
}
