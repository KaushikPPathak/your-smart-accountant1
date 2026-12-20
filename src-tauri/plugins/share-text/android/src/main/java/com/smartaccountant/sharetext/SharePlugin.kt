package com.smartaccountant.sharetext

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class ShareTextArgs {
    var text: String? = null
}

@InvokeArg
class ShareFileArgs {
    var text: String? = null
    var filePath: String? = null
    var fileName: String? = null
}

@InvokeArg
class OpenFileArgs {
    var title: String? = null
    var filePath: String? = null
    var fileName: String? = null
    var mime: String? = null
}

@InvokeArg
class SaveToDownloadsArgs {
    var filePath: String? = null
    var fileName: String? = null
    var mime: String? = null
    /** Sub-folder under Download, e.g. "Your Mehtaji/Acme/Reports". Empty means Download itself. */
    var folder: String? = null
    /** Replace the file this app saved earlier with the same name, instead of adding "name (1)". */
    var overwrite: Boolean? = null
}

@InvokeArg
class ShareFilesArgs {
    var title: String? = null
    var filePaths: Array<String>? = null
    var fileNames: Array<String>? = null
}

@TauriPlugin
class SharePlugin(private val activity: Activity) : Plugin(activity) {

    /** Opens WhatsApp with the text; falls back to the system share sheet if WhatsApp is missing. */
    @Command
    fun shareText(invoke: Invoke) {
        val args = invoke.parseArgs(ShareTextArgs::class.java)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, args.text ?: "")
        }
        launch(send, invoke)
    }

    /** Opens WhatsApp with the text and a PDF attached; falls back to the share sheet. */
    @Command
    fun shareFile(invoke: Invoke) {
        val args = invoke.parseArgs(ShareFileArgs::class.java)
        val source = File(args.filePath ?: "")
        if (!source.exists()) {
            invoke.reject("The statement PDF was not found on this phone.")
            return
        }

        // Copy into the app's cache folder, which the FileProvider exposes (see share_paths.xml).
        val dir = File(activity.cacheDir, "share").apply { mkdirs() }
        val safeName = (args.fileName ?: "statement.pdf").replace(Regex("[^A-Za-z0-9._ -]"), "_")
        val target = File(dir, safeName)
        source.copyTo(target, overwrite = true)

        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.sharetext.fileprovider", target)
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "application/pdf"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_TEXT, args.text ?: "")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        launch(send, invoke)
    }

    /**
     * Shares one or more files through the system share sheet (Drive, Files,
     * email, WhatsApp, ...). Used for backups, which are not WhatsApp messages.
     */
    @Command
    fun shareFiles(invoke: Invoke) {
        val args = invoke.parseArgs(ShareFilesArgs::class.java)
        val paths = args.filePaths ?: emptyArray()
        val names = args.fileNames ?: emptyArray()
        if (paths.isEmpty() || paths.size != names.size) {
            invoke.reject("Nothing to share.")
            return
        }
        val dir = File(activity.cacheDir, "share").apply { mkdirs() }
        val uris = ArrayList<Uri>()
        for (i in paths.indices) {
            val source = File(paths[i])
            if (!source.exists()) {
                invoke.reject("A backup file was not found on this phone.")
                return
            }
            val safeName = names[i].replace(Regex("[^A-Za-z0-9._ -]"), "_")
            val target = File(dir, safeName)
            source.copyTo(target, overwrite = true)
            uris.add(FileProvider.getUriForFile(activity, "${activity.packageName}.sharetext.fileprovider", target))
        }
        val send = if (uris.size == 1) {
            Intent(Intent.ACTION_SEND).apply {
                type = mimeFor(names[0])
                putExtra(Intent.EXTRA_STREAM, uris[0])
            }
        } else {
            Intent(Intent.ACTION_SEND_MULTIPLE).apply {
                type = "*/*"
                putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
            }
        }
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            activity.startActivity(Intent.createChooser(send, args.title ?: "Share backup"))
        } catch (e: ActivityNotFoundException) {
            invoke.reject("No app can receive the backup on this phone.")
            return
        }
        invoke.resolve()
    }

    /**
     * Copies a saved export into the public Downloads folder (Files app → Download →
     * Your Mehtaji) so the user can find it without the app. Needs Android 10+.
     */
    @Command
    fun saveToDownloads(invoke: Invoke) {
        val args = invoke.parseArgs(SaveToDownloadsArgs::class.java)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            invoke.reject("Saving to Downloads needs Android 10 or newer.")
            return
        }
        val source = File(args.filePath ?: "")
        if (!source.exists()) {
            invoke.reject("The file was not found on this phone.")
            return
        }
        val name = (args.fileName ?: source.name).replace(Regex("[\\\\/:*?\"<>|]"), "_")
        val folder = (args.folder ?: "Your Mehtaji").replace(Regex("[\\\\:*?\"<>|]"), "_").trim('/')
        // An empty folder means the Downloads root itself (no sub-folder).
        val relativePath = if (folder.isEmpty()) "Download/" else "Download/$folder"
        val displayPath = if (folder.isEmpty()) "Downloads/$name" else "Downloads/$folder/$name"
        val resolver = activity.contentResolver
        // Overwrite the file this app saved under the same name, so repeated saves (the books
        // copy) do not pile up as "name (1)". If the app may not change it, save a new copy.
        if (args.overwrite == true) {
            val existing = findDownload(resolver, name, relativePath)
            if (existing != null) {
                try {
                    // Read the new data first: opening the old copy for writing empties it, so a
                    // failed read must never happen after that point.
                    val bytes = source.readBytes()
                    resolver.openOutputStream(existing, "wt")?.use { out -> out.write(bytes) }
                        ?: throw IllegalStateException("No output stream")
                    val ret = JSObject()
                    ret.put("displayPath", displayPath)
                    invoke.resolve(ret)
                    return
                } catch (e: Exception) {
                    // Not ours to change (for example after a reinstall): fall through and add a copy.
                }
            }
        }
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, args.mime ?: mimeFor(name))
            put(MediaStore.Downloads.RELATIVE_PATH, relativePath)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        if (uri == null) {
            invoke.reject("Could not create the file in Downloads.")
            return
        }
        try {
            resolver.openOutputStream(uri)?.use { out -> source.inputStream().use { it.copyTo(out) } }
                ?: throw IllegalStateException("No output stream")
            val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(uri, done, null, null)
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            invoke.reject("Could not write the file to Downloads: ${e.message}")
            return
        }
        val ret = JSObject()
        ret.put("displayPath", displayPath)
        invoke.resolve(ret)
    }

    /** The Downloads entry with this name in this folder, if one exists. */
    private fun findDownload(resolver: android.content.ContentResolver, name: String, relativePath: String): Uri? {
        val selection = "${MediaStore.Downloads.DISPLAY_NAME} = ? AND ${MediaStore.Downloads.RELATIVE_PATH} = ?"
        resolver.query(
            MediaStore.Downloads.EXTERNAL_CONTENT_URI,
            arrayOf(MediaStore.Downloads._ID),
            selection,
            arrayOf(name, relativePath),
            null,
        )?.use { c ->
            if (c.moveToFirst()) return android.content.ContentUris.withAppendedId(MediaStore.Downloads.EXTERNAL_CONTENT_URI, c.getLong(0))
        }
        return null
    }

    /**
     * Opens a saved file in a viewer app chosen by the user (PDF reader, Sheets, Word...).
     * The viewer runs as a separate screen, so Back returns to Your Mehtaji.
     */
    @Command
    fun openFile(invoke: Invoke) {
        val args = invoke.parseArgs(OpenFileArgs::class.java)
        val source = File(args.filePath ?: "")
        if (!source.exists()) {
            invoke.reject("The file was not found on this phone.")
            return
        }
        val dir = File(activity.cacheDir, "share").apply { mkdirs() }
        val name = args.fileName ?: source.name
        val safeName = name.replace(Regex("[^A-Za-z0-9._ -]"), "_")
        val target = File(dir, safeName)
        source.copyTo(target, overwrite = true)

        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.sharetext.fileprovider", target)
        val view = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, args.mime ?: mimeFor(name))
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            activity.startActivity(Intent.createChooser(view, args.title ?: "Open file"))
        } catch (e: ActivityNotFoundException) {
            invoke.reject("No app on this phone can open this file. Use Share instead.")
            return
        }
        invoke.resolve()
    }

    private fun mimeFor(name: String): String = when {
        name.endsWith(".pdf", ignoreCase = true) -> "application/pdf"
        name.endsWith(".xls", ignoreCase = true) -> "application/vnd.ms-excel"
        name.endsWith(".csv", ignoreCase = true) -> "text/csv"
        name.endsWith(".doc", ignoreCase = true) -> "application/msword"
        name.endsWith(".docx", ignoreCase = true) -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        name.endsWith(".json", ignoreCase = true) -> "application/json"
        name.endsWith(".xlsx", ignoreCase = true) -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        else -> "application/octet-stream"
    }

    private fun launch(send: Intent, invoke: Invoke) {
        try {
            activity.startActivity(Intent(send).setPackage("com.whatsapp"))
        } catch (e: ActivityNotFoundException) {
            try {
                activity.startActivity(Intent.createChooser(send, "Share statement"))
            } catch (e2: ActivityNotFoundException) {
                invoke.reject("No app can receive the message on this phone.")
                return
            }
        }
        invoke.resolve()
    }
}
