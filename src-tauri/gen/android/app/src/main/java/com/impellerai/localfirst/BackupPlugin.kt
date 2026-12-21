package com.impellerai.localfirst

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.util.UUID
import kotlin.concurrent.thread

@TauriPlugin
class BackupPlugin(private val host: Activity) : Plugin(host) {
  private external fun writeArchive(fd: Int): Int

  @Command
  fun saveBackup(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = "application/octet-stream"
      putExtra(Intent.EXTRA_TITLE, "Impeller-${UUID.randomUUID()}.jsonl")
    }
    try {
      startActivityForResult(invoke, intent, "documentChosen")
    } catch (_: Exception) {
      invoke.resolveObject("picker")
    }
  }

  @ActivityCallback
  fun documentChosen(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode == Activity.RESULT_CANCELED) {
      invoke.resolveObject("cancelled")
      return
    }
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null ||
        uri.scheme != "content" || uri.authority == "${host.packageName}.fileprovider" ||
        !DocumentsContract.isDocumentUri(host, uri)) {
      invoke.resolveObject("permission")
      return
    }
    thread(name = "backup-export") {
      val status = try {
        writeDocument(uri)
      } catch (_: SecurityException) {
        "permission"
      } catch (e: ErrnoException) {
        if (e.errno == OsConstants.ENOSPC) "space" else "backup_failed"
      } catch (_: Exception) {
        "backup_failed"
      }
      if (status != "saved") {
        // Only the new document returned by ACTION_CREATE_DOCUMENT is eligible.
        val removed = runCatching {
          DocumentsContract.deleteDocument(host.contentResolver, uri)
        }.getOrDefault(false)
        if (!removed) {
          invoke.resolveObject("partial_file")
          return@thread
        }
      }
      invoke.resolveObject(status)
    }
  }

  private fun writeDocument(uri: Uri): String {
    val output = host.contentResolver.openFileDescriptor(uri, "wt") ?: return "backup_failed"
    output.use {
      val fd = it.fileDescriptor
      val status = when (writeArchive(ParcelFileDescriptor.dup(fd).detachFd())) {
        0 -> "saved"
        2 -> "space"
        3 -> "permission"
        else -> "backup_failed"
      }
      if (status != "saved") {
        it.closeWithError("Incomplete backup")
      } else if (OsConstants.S_ISREG(Os.fstat(fd).st_mode)) {
        Os.fsync(fd)
      }
      return status
    }
  }
}
