package st.cubityfir.flare.push

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * Keeps an urgent alert repeating on the phone when the server's repeats stop arriving
 * (no signal, airplane mode, FCM delays).
 *
 * Every urgent push, from the server or from here, sets a local alarm for `retry` seconds plus
 * a grace period. The server's next repeat normally lands first and pushes the alarm back, so
 * the alarm only fires when a repeat is missing. When it fires, the phone asks Flare whether
 * the alert is still open: if Flare says it's closed (acknowledged elsewhere, cancelled,
 * expired) the notification is cleared; if Flare can't be reached, the phone rings anyway and
 * schedules the next one, up to the alert's expiry.
 *
 * Pressing Acknowledge stops local repeats even if the acknowledgement can't reach Flare yet:
 * the user has clearly seen the alert. The server keeps repeating until it hears about it.
 */
object LocalRepeat {
  private const val TAG = "FlareLocalRepeat"
  const val ACTION = "st.cubityfir.flare.push.LOCAL_REPEAT"
  const val EXTRA_PAYLOAD = "payload"
  /** How long past the server's schedule to wait before assuming its repeat isn't coming. */
  private const val GRACE_MS = 20_000L

  /** Alerts closed on this phone. A check already under way when that happened must not ring. */
  private val closed = ConcurrentHashMap.newKeySet<String>()

  fun isClosed(receipt: String) = receipt in closed

  /** One alarm per alert: the data URI makes the PendingIntent unique to the receipt. */
  private fun intent(context: Context, receipt: String) =
    Intent(context, LocalRepeatReceiver::class.java)
      .setAction(ACTION)
      .setData(Uri.parse("flare-repeat://${Uri.encode(receipt)}"))

  fun schedule(context: Context, p: FlareNotifier.Payload, raw: String) {
    val receipt = p.receipt ?: return
    closed.remove(receipt)
    val retry = p.retry ?: return
    val expireAt = p.expireAt ?: return
    if (p.deliveryId == null) return
    val at = System.currentTimeMillis() + retry * 1000L + GRACE_MS
    if (at >= expireAt) {
      cancel(context, receipt)
      return
    }

    val pi = PendingIntent.getBroadcast(
      context,
      0,
      intent(context, receipt).putExtra(EXTRA_PAYLOAD, raw),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val am = context.getSystemService(AlarmManager::class.java)
    val exact = Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am.canScheduleExactAlarms()
    try {
      if (exact) {
        // An alarm clock alarm fires on time and wakes the phone fully, even in Doze, which is
        // what an urgent alert needs. Tapping the alarm in the status bar opens the alert.
        am.setAlarmClock(AlarmManager.AlarmClockInfo(at, FlareNotifier.openIntent(context, p)), pi)
      } else {
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
      }
    } catch (e: SecurityException) {
      Log.w(TAG, "Exact alarm not allowed; falling back to an inexact one", e)
      am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
    }
  }

  fun cancel(context: Context, receipt: String) {
    closed.add(receipt)
    val pi = PendingIntent.getBroadcast(
      context,
      0,
      intent(context, receipt),
      PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
    ) ?: return
    context.getSystemService(AlarmManager::class.java).cancel(pi)
    pi.cancel()
  }
}

class LocalRepeatReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != LocalRepeat.ACTION) return
    val raw = intent.getStringExtra(LocalRepeat.EXTRA_PAYLOAD) ?: return
    val p = try {
      FlareNotifier.Payload.parse(raw)
    } catch (e: Exception) {
      return
    }
    val receipt = p.receipt ?: return
    val deliveryId = p.deliveryId ?: return

    val pending = goAsync()
    Thread {
      try {
        if (!FlareStore(context).signedIn) return@Thread
        if (System.currentTimeMillis() >= (p.expireAt ?: 0)) return@Thread

        val (status, item) = Api.getJson(context, "/api/feed/${Uri.encode(deliveryId)}")
        val r = item?.optJSONObject("receipt")
        val closed = when {
          status == 404 -> true
          status == 200 && r == null -> true
          r != null -> r.optBoolean("acknowledged") || r.optBoolean("cancelled") || r.optBoolean("expired")
          else -> false
        }
        if (closed) {
          FlareNotifier.dismiss(context, p.tag)
          FlarePushModule.emitMessage(JSONObject().put("type", "closed").put("receipt", receipt).toString())
          return@Thread
        }
        // Acknowledged here while we were asking.
        if (LocalRepeat.isClosed(receipt)) return@Thread

        val next = JSONObject(raw)
          .put("attempt", p.attempt + 1)
          .put("ts", System.currentTimeMillis())
          .put("local", true)
          .put("offline", status == -1)
        // Shows the notification, plays the sound and schedules the next local repeat.
        FlareNotifier.handle(context, next.toString(), background = true)
      } catch (e: Exception) {
        Log.w("FlareLocalRepeat", "Local repeat failed", e)
      } finally {
        pending.finish()
      }
    }.start()
  }
}
