package st.cubityfir.flare.push

import android.app.Service
import android.content.Intent
import android.os.IBinder

/**
 * Runs while an alert sound plays, and does nothing else. A process with a started service isn't
 * "cached", so Android doesn't freeze it halfway through a sound, and the push or alarm that
 * brought the alert can finish straight away. (Holding those open instead would delay the next
 * push, and the broadcast behind the Acknowledge button.)
 */
class AlertSoundService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_NOT_STICKY
}
