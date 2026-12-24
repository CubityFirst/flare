package st.cubityfir.flare.push

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import android.os.PowerManager
import android.util.Log
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch

/**
 * Plays alert sounds. Notification channels are silent, so Flare can play each message's own
 * sound (built-in or uploaded) and choose the audio stream:
 *
 * - Normal and high priority play as notifications: they follow the notification volume,
 *   stay silent in silent/vibrate mode and are muted by Do Not Disturb.
 * - Urgent alerts play as alarms: they follow the alarm volume, which silent mode doesn't
 *   touch, and Do Not Disturb lets alarms through by default. With "override volume" on,
 *   the alarm volume is raised to full while the alert plays, then restored.
 *
 * All state lives on one thread of its own. Callers only post to it, so Acknowledge never waits,
 * whatever a sound is doing. Downloads run elsewhere, so they don't hold that thread up either.
 */
object AlertPlayer {
  private const val TAG = "FlareAlertPlayer"
  /** How long an urgent alert keeps looping unless it's acknowledged or dismissed first. */
  private const val URGENT_LOOP_MS = 15_000L
  /** How long a custom sound may take to download before a built-in one plays instead. */
  private const val DOWNLOAD_WAIT_MS = 3_000L
  /** The longest a request is expected to live. Uploaded sounds that aren't looped may run a while. */
  private const val WAKE_LOCK_MS = 60_000L
  const val PREVIEW_TAG = "preview"

  private class Request(
    val app: Context,
    val slug: String?,
    val url: String?,
    val urgent: Boolean,
    val tag: String?,
    val wakeLock: PowerManager.WakeLock,
  ) {
    /** Opens when the caller no longer has to keep the process alive for this sound. */
    val released = CountDownLatch(1)
  }

  private val thread = Handler(HandlerThread("FlareAlertPlayer").apply { start() }.looper)

  // Only touched on `thread`.
  private var player: MediaPlayer? = null
  private var current: Request? = null
  /** Waiting for its custom sound to download. */
  private var waiting: Request? = null
  /** Set while AlertSoundService is running. */
  private var holding: Context? = null

  private val builtins = mapOf(
    "flare" to R.raw.flare_sound_flare,
    "chime" to R.raw.flare_sound_chime,
    "blip" to R.raw.flare_sound_blip,
    "pulse" to R.raw.flare_sound_pulse,
    "cascade" to R.raw.flare_sound_cascade,
    "klaxon" to R.raw.flare_sound_klaxon,
    "siren" to R.raw.flare_sound_siren,
  )

  /** Where a custom sound is cached, by URL. */
  private fun cacheFile(context: Context, url: String): File {
    val dir = File(context.cacheDir, "flare-sounds").apply { mkdirs() }
    val hash = MessageDigest.getInstance("SHA-256").digest(url.toByteArray()).joinToString("") { "%02x".format(it) }
    return File(dir, hash.take(32))
  }

  /**
   * Starts a sound, unless a real urgent alert is ringing and this isn't one. Returns at once.
   * A background caller should wait for the latch (briefly, in practice): until it opens, only
   * the caller keeps the process from being frozen.
   */
  fun play(context: Context, slug: String?, url: String?, urgent: Boolean, tag: String?): CountDownLatch? {
    if (slug == "none") return null
    val app = context.applicationContext
    val wakeLock = app.getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "flare:alert-sound")
      .apply { acquire(WAKE_LOCK_MS) }
    val request = Request(app, slug, url, urgent, tag, wakeLock)
    thread.post { accept(request) }
    return request.released
  }

  /** Stops the sound, or keeps it from starting, if it belongs to this notification. */
  fun stopIfTag(tag: String?) {
    if (tag == null) return
    thread.post {
      if (waiting?.tag == tag) dropWaiting()
      if (current?.tag == tag) stopCurrent()
      releaseProcessIfIdle()
    }
  }

  /** Puts the alarm volume back if the process died while an urgent alert had it raised. */
  fun recoverVolume(context: Context) {
    val app = context.applicationContext
    thread.post { if (current == null) restoreVolume(app) }
  }

  private fun isAlert(r: Request?) = r != null && r.urgent && r.tag != PREVIEW_TAG

  private fun accept(r: Request) {
    if (!isAlert(r) && (isAlert(current) || isAlert(waiting))) {
      finish(r)
      return
    }
    if (holdProcess(r.app)) r.released.countDown()
    dropWaiting()

    val file = r.url?.let { cacheFile(r.app, it) }
    if (file == null || file.length() > 0) {
      start(r, file)
      return
    }
    // Whatever is playing carries on until the download is in or has taken too long. A late
    // download still lands in the cache for the next repeat.
    waiting = r
    fun begin(sound: File?) {
      if (waiting !== r) return // acknowledged, dismissed or replaced meanwhile
      waiting = null
      start(r, sound)
    }
    thread.postDelayed({ begin(null) }, DOWNLOAD_WAIT_MS)
    Thread {
      val ok = Api.download(r.app, r.url, file)
      thread.post { begin(if (ok) file else null) }
    }.start()
  }

  private fun start(r: Request, file: File?) {
    stopCurrent()
    current = r
    if (r.urgent) raiseVolume(r.app)
    try {
      startPlayer(r, file)
    } catch (e: Exception) {
      Log.w(TAG, "Couldn't play alert sound", e)
      failed(r, file)
    }
  }

  private fun startPlayer(r: Request, file: File?) {
    val mp = MediaPlayer()
    player = mp
    mp.setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(if (r.urgent) AudioAttributes.USAGE_ALARM else AudioAttributes.USAGE_NOTIFICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build(),
    )
    if (file != null) {
      mp.setDataSource(r.app, Uri.fromFile(file))
    } else {
      val resId = builtins[r.slug ?: ""] ?: builtins[if (r.urgent) "klaxon" else "flare"]!!
      r.app.resources.openRawResourceFd(resId).use { fd -> mp.setDataSource(fd.fileDescriptor, fd.startOffset, fd.length) }
    }
    mp.isLooping = r.urgent
    // These arrive on this same thread, since it created the player.
    mp.setOnCompletionListener { if (current === r) stopAndRelease() }
    mp.setOnErrorListener { _, what, extra ->
      Log.w(TAG, "Playback error $what/$extra")
      if (current === r) failed(r, file)
      true
    }
    mp.prepare()
    mp.start()
    if (r.urgent) thread.postDelayed({ if (current === r) stopAndRelease() }, URGENT_LOOP_MS)
  }

  /** A custom sound that won't play is forgotten, and a built-in one plays instead. */
  private fun failed(r: Request, file: File?) {
    if (file == null) {
      stopAndRelease()
      return
    }
    file.delete()
    releasePlayer()
    try {
      startPlayer(r, null)
    } catch (e: Exception) {
      Log.w(TAG, "Couldn't play the built-in sound", e)
      stopAndRelease()
    }
  }

  private fun stopAndRelease() {
    stopCurrent()
    releaseProcessIfIdle()
  }

  private fun stopCurrent() {
    val r = current ?: return
    current = null
    releasePlayer()
    if (r.urgent) restoreVolume(r.app)
    finish(r)
  }

  private fun releasePlayer() {
    player?.let {
      try {
        it.stop()
      } catch (_: Exception) {
      }
      it.release()
    }
    player = null
  }

  private fun dropWaiting() {
    waiting?.let { finish(it) }
    waiting = null
  }

  private fun finish(r: Request) {
    r.released.countDown()
    if (r.wakeLock.isHeld) r.wakeLock.release()
  }

  /** False if Android won't let the service start, so the caller has to stay around instead. */
  private fun holdProcess(app: Context): Boolean =
    try {
      (app.startService(Intent(app, AlertSoundService::class.java)) != null).also { if (it) holding = app }
    } catch (e: Exception) {
      Log.i(TAG, "Can't hold the process with a service: ${e.message}")
      false
    }

  private fun releaseProcessIfIdle() {
    if (current != null || waiting != null) return
    holding?.let { it.stopService(Intent(it, AlertSoundService::class.java)) }
    holding = null
  }

  private fun raiseVolume(app: Context) {
    val store = FlareStore(app)
    if (!store.overrideVolume) return
    try {
      val audio = app.getSystemService(AudioManager::class.java)
      val volume = audio.getStreamVolume(AudioManager.STREAM_ALARM)
      val max = audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)
      if (volume >= max) return
      // Saved to disk first: if the process dies mid-alert, the next start puts it back.
      store.restoreAlarmVolume = volume
      audio.setStreamVolume(AudioManager.STREAM_ALARM, max, 0)
    } catch (e: SecurityException) {
      Log.w(TAG, "Couldn't raise the alarm volume", e)
    }
  }

  private fun restoreVolume(app: Context) {
    val store = FlareStore(app)
    val volume = store.restoreAlarmVolume ?: return
    store.restoreAlarmVolume = null
    try {
      val audio = app.getSystemService(AudioManager::class.java)
      // If it's no longer at full, the user changed it during the alert: leave their choice.
      if (audio.getStreamVolume(AudioManager.STREAM_ALARM) == audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)) {
        audio.setStreamVolume(AudioManager.STREAM_ALARM, volume, 0)
      }
    } catch (e: SecurityException) {
      Log.w(TAG, "Couldn't restore the alarm volume", e)
    }
  }
}
