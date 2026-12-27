package st.cubityfir.flare.push

import android.content.Context

/**
 * What the native side needs without the JS runtime (when a push arrives with the app
 * closed): the server, the app's session token and a few settings. Private to the app.
 */
class FlareStore(context: Context) {
  private val prefs = context.applicationContext.getSharedPreferences("flare", Context.MODE_PRIVATE)

  var baseUrl: String?
    get() = prefs.getString("baseUrl", null)
    set(v) = prefs.edit().putString("baseUrl", v).apply()

  /** The bearer token from /auth/mobile/token. Null when signed out. */
  var sessionToken: String?
    get() = prefs.getString("sessionToken", null)
    set(v) = prefs.edit().putString("sessionToken", v).apply()

  var deviceName: String?
    get() = prefs.getString("deviceName", null)
    set(v) = prefs.edit().putString("deviceName", v).apply()

  var fcmToken: String?
    get() = prefs.getString("fcmToken", null)
    set(v) {
      // Versions before `registeredToken` only kept this one, which was the registered one.
      val old = fcmToken
      if (old != v && registeredToken == null) registeredToken = old
      prefs.edit().putString("fcmToken", v).apply()
    }

  /**
   * The token Flare last accepted for this phone. After Google swaps the token, Flare needs this
   * one to know it's still the same phone, however long it takes to get the news through.
   */
  var registeredToken: String?
    get() = prefs.getString("registeredToken", null)
    set(v) = prefs.edit().putString("registeredToken", v).apply()

  /** Raise the alarm volume to full while an urgent alert plays, then put it back. */
  var overrideVolume: Boolean
    get() = prefs.getBoolean("overrideVolume", true)
    set(v) = prefs.edit().putBoolean("overrideVolume", v).apply()

  /** The alarm volume to go back to, while an urgent alert has it raised. */
  var restoreAlarmVolume: Int?
    get() = prefs.getInt("restoreAlarmVolume", -1).takeIf { it >= 0 }
    set(v) = prefs.edit().putInt("restoreAlarmVolume", v ?: -1).apply()

  val signedIn: Boolean
    get() = !baseUrl.isNullOrEmpty() && !sessionToken.isNullOrEmpty()
}
