package st.cubityfir.flare.push

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Receives Flare's data-only FCM messages, even when the app is closed, and shows them.
 * Firebase hands messages over one at a time on a background thread, so this returns quickly: the
 * sound plays on its own (see AlertSoundService) and never holds up the next message.
 */
class FlareMessagingService : FirebaseMessagingService() {
  override fun onMessageReceived(message: RemoteMessage) {
    val raw = message.data["flare"] ?: return
    FlareNotifier.handle(applicationContext, raw, background = true)
  }

  /** Google rotated this phone's token: tell Flare straight away, app open or not. */
  override fun onNewToken(token: String) {
    FlareStore(this).fcmToken = token
    FlarePushModule.emitToken(token)
    Api.registerDevice(applicationContext, token)
  }
}
