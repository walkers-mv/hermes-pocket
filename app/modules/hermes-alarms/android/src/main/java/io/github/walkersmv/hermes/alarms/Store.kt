package io.github.walkersmv.hermes.alarms

import java.io.File

/**
 * The armed set on disk: one JSON file in app-private no-backup storage (so a restored
 * backup on a new phone can't ring stale alarms). Text included (it must show offline).
 * Writes go to a temp file and are renamed into place, so a crash never leaves half a file.
 * Callers hold [Store.LOCK]: the module, the alarm receiver and the re-arm receiver all run
 * in the app's one process.
 */
class Store(private val file: File) {
  fun load(): ArmedSet = Plan.decode(if (file.exists()) runCatching { file.readText() }.getOrNull() else null)

  fun save(set: ArmedSet) {
    if (set.items.isEmpty()) {
      clear()
      return
    }
    file.parentFile?.mkdirs()
    val tmp = File(file.parentFile, file.name + ".tmp")
    tmp.writeText(Plan.encode(set))
    if (!tmp.renameTo(file)) {
      file.delete()
      tmp.renameTo(file)
    }
  }

  fun clear() {
    file.delete()
  }

  /** Put one item back (R3: it fired but could not be shown; it is reported missed later). */
  fun put(item: AlarmItem) {
    val set = load()
    save(set.copy(items = set.items.filter { it.key != item.key } + item))
  }

  /** Remove one key (it fired). Returns the removed item, or null if it wasn't armed. */
  fun take(key: String): AlarmItem? {
    val set = load()
    val hit = set.items.firstOrNull { it.key == key } ?: return null
    save(set.copy(items = set.items.filter { it.key != key }))
    return hit
  }

  companion object {
    val LOCK = Any()
    const val DIR = "hermes-alarms"
    const val NAME = "armed.json"
    const val NOT_SHOWN = "not-shown.json"
  }
}

/** R3: the not-shown counter, next to the armed set (no-backup storage). Callers hold [Store.LOCK]. */
class NotShownStore(private val file: File) {
  fun load(): NotShown = Plan.decodeNotShown(if (file.exists()) runCatching { file.readText() }.getOrNull() else null)

  fun add(n: Int, at: Long) {
    if (n <= 0) return
    val cur = load()
    file.parentFile?.mkdirs()
    file.writeText(Plan.encodeNotShown(NotShown(cur.count + n, at)))
  }

  fun clear() {
    file.delete()
  }
}
