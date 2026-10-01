package com.stitch.mobile.media

import android.Manifest
import android.content.ContentValues
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.MimeTypeMap
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.util.concurrent.Executors

/**
 * `StitchMedia`: files saved onto the phone itself. Contract: src/bridge/files.ts.
 *  - `saveToDevice`: streams a URL (the PC's authenticated media URL, `/api/f/<mediaKey>/…`) or a file of this app into
 *    the phone's shared storage — pictures in Pictures/Stitch, videos in Movies/Stitch, audio in Music/Stitch, anything
 *    else in Download/Stitch. Android 10+: MediaStore (no permission; the entry stays pending until it's complete);
 *    Android 7–9: the public folder + a media scan, with WRITE_EXTERNAL_STORAGE (asked the first time). Progress
 *    arrives as `saveProgress` events ({ id, loaded, total }).
 *  - `toJpeg`: a picture the PC can't import (HEIC/HEIF from the gallery) re-encoded as a JPEG in the app's cache.
 * Traffic follows the process's network binding (StitchNet), like the WebView's.
 */
@CapacitorPlugin(
    name = "StitchMedia",
    permissions = [Permission(alias = "storage", strings = [Manifest.permission.WRITE_EXTERNAL_STORAGE])]
)
class StitchMediaPlugin : Plugin() {
    private val io = Executors.newFixedThreadPool(2)

    @PluginMethod
    fun saveToDevice(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "storageAnswered")
            return
        }
        save(call)
    }

    @PermissionCallback
    private fun storageAnswered(call: PluginCall) {
        if (getPermissionState("storage") == PermissionState.GRANTED) save(call)
        else call.reject("Stitch needs permission to save files on this phone.", "PERMISSION")
    }

    private fun save(call: PluginCall) {
        val url = call.getString("url")
        val path = call.getString("path")?.removePrefix("file://")
        if (url.isNullOrEmpty() && path.isNullOrEmpty()) return call.reject("Nothing to save")
        val id = call.getString("id") ?: ""
        val name = cleanName(call.getString("name") ?: "Stitch")
        val mime = call.getString("mime")?.takeIf { it.contains('/') } ?: mimeFor(name)
        io.execute {
            try {
                val res = if (!url.isNullOrEmpty()) fromUrl(url, id, name, mime)
                else File(path!!).let { f -> FileInputStream(f).use { write(it, f.length(), id, name, mime) } }
                call.resolve(res)
            } catch (e: Exception) {
                call.reject(e.message ?: "Couldn't save the file", "SAVE", e)
            }
        }
    }

    private fun fromUrl(src: String, id: String, name: String, mime: String): JSObject {
        val conn = URL(src).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 60_000
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IOException(
                    when (code) {
                        404 -> "Your PC doesn't have that file any more."
                        401, 403 -> "Your PC refused the download ($code)."
                        else -> "The download failed ($code)."
                    }
                )
            }
            return conn.inputStream.use { write(it, conn.contentLengthLong, id, name, mime) }
        } finally {
            conn.disconnect()
        }
    }

    /** Pictures / Movies / Music / Download, by type. */
    private fun folderFor(mime: String): String = when {
        mime.startsWith("image/") -> Environment.DIRECTORY_PICTURES
        mime.startsWith("video/") -> Environment.DIRECTORY_MOVIES
        mime.startsWith("audio/") -> Environment.DIRECTORY_MUSIC
        else -> Environment.DIRECTORY_DOWNLOADS
    }

    private fun write(input: InputStream, total: Long, id: String, name: String, mime: String): JSObject {
        val dir = folderFor(mime)
        val rel = "$dir/Stitch"
        val out = JSObject()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val volume = MediaStore.VOLUME_EXTERNAL_PRIMARY
            val collection = when (dir) {
                Environment.DIRECTORY_PICTURES -> MediaStore.Images.Media.getContentUri(volume)
                Environment.DIRECTORY_MOVIES -> MediaStore.Video.Media.getContentUri(volume)
                Environment.DIRECTORY_MUSIC -> MediaStore.Audio.Media.getContentUri(volume)
                else -> MediaStore.Downloads.getContentUri(volume)
            }
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, mime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, rel)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = resolver.insert(collection, values) ?: throw IOException("Android wouldn't make the file in $rel.")
            try {
                (resolver.openOutputStream(uri) ?: throw IOException("Android wouldn't open the file in $rel.")).use { copy(input, it, total, id) }
                resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
            } catch (e: Exception) {
                // Only the unfinished entry this call made.
                try {
                    resolver.delete(uri, null, null)
                } catch (_: Exception) {
                }
                throw e
            }
            out.put("uri", uri.toString())
            out.put("name", displayName(uri) ?: name)
        } else {
            @Suppress("DEPRECATION")
            val folder = File(Environment.getExternalStoragePublicDirectory(dir), "Stitch")
            if (!folder.isDirectory && !folder.mkdirs()) throw IOException("Couldn't make the folder $rel.")
            val file = freeFile(folder, name)
            try {
                FileOutputStream(file).use { copy(input, it, total, id) }
            } catch (e: Exception) {
                file.delete()
                throw e
            }
            MediaScannerConnection.scanFile(context, arrayOf(file.absolutePath), arrayOf(mime), null)
            out.put("uri", Uri.fromFile(file).toString())
            out.put("name", file.name)
        }
        out.put("folder", rel)
        return out
    }

    private fun copy(input: InputStream, out: OutputStream, total: Long, id: String) {
        val buf = ByteArray(256 * 1024)
        var done = 0L
        var last = 0L
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            done += n
            val now = System.currentTimeMillis()
            if (id.isNotEmpty() && now - last > 150) {
                last = now
                notifyListeners("saveProgress", JSObject().put("id", id).put("loaded", done).put("total", total))
            }
        }
        if (total > 0 && done < total) throw IOException("The download stopped early — is your PC still reachable?")
        if (id.isNotEmpty()) notifyListeners("saveProgress", JSObject().put("id", id).put("loaded", done).put("total", if (total > 0) total else done))
    }

    private fun displayName(uri: Uri): String? = try {
        context.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    } catch (_: Exception) {
        null
    }

    /** "name.ext", or "name (2).ext" … when taken (Android 9 and older; MediaStore numbers duplicates itself). */
    private fun freeFile(dir: File, name: String): File {
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var f = File(dir, name)
        var i = 2
        while (f.exists()) f = File(dir, "$stem ($i)$ext").also { i++ }
        return f
    }

    private fun cleanName(raw: String): String {
        val n = raw.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]+"), " ").replace(Regex("\\s+"), " ").trim().trimEnd('.', ' ')
        return n.take(150).ifEmpty { "Stitch" }
    }

    private fun mimeFor(name: String): String {
        val ext = name.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    @PluginMethod
    fun toJpeg(call: PluginCall) {
        val data = call.getString("data") ?: return call.reject("No picture")
        val quality = (call.getInt("quality") ?: 92).coerceIn(50, 100)
        io.execute {
            try {
                val bytes = Base64.decode(data, Base64.DEFAULT)
                val bmp: Bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    // ImageDecoder reads HEIF and applies the EXIF orientation.
                    ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { d, _, _ -> d.allocator = ImageDecoder.ALLOCATOR_SOFTWARE }
                } else {
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IOException("This phone can't read that picture.")
                }
                val dir = File(context.cacheDir, "stitch-convert")
                dir.mkdirs()
                // Earlier conversions of this app (already uploaded).
                dir.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 3_600_000 }?.forEach { it.delete() }
                val f = File(dir, "${System.currentTimeMillis()}.jpg")
                FileOutputStream(f).use { if (!bmp.compress(Bitmap.CompressFormat.JPEG, quality, it)) throw IOException("Couldn't write the JPEG.") }
                val res = JSObject().put("path", f.absolutePath).put("width", bmp.width).put("height", bmp.height)
                bmp.recycle()
                call.resolve(res)
            } catch (e: Exception) {
                call.reject(e.message ?: "Couldn't convert that picture", "CONVERT", e)
            }
        }
    }
}
