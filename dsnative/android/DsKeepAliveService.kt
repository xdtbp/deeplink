package dev.mygo

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * 后台任务保活前台服务：流式生成、附件上传/下载期间保持进程与通知常驻，
 * 避免退到后台后被系统挂起或结束。任务全部结束后由 DsNativePlugin 停止。
 */
class DsKeepAliveService : Service() {
    companion object {
        const val REASON = "dev.mygo.dskeepalive.reason"
        private const val CHANNEL = "ds.keepAlive"
        private const val ID = 0x64736b61 // "dska" 标识，避免与框架通知冲突
        /** 服务被系统超时/用户划掉任务而停止时，通知插件释放对应唤醒锁。 */
        var onSystemStop: (() -> Unit)? = null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val nm = getSystemService(NotificationManager::class.java)
        val appName = applicationInfo.loadLabel(packageManager).toString()
        if (nm != null && nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, appName, NotificationManager.IMPORTANCE_LOW)
            )
        }
        val text = intent?.getStringExtra(REASON)?.takeIf { it.isNotBlank() }
            ?: applicationInfo.loadLabel(packageManager).toString()
        val open = Intent(this, MyGoActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(appName)
            .setContentText(text)
            .setContentIntent(
                PendingIntent.getActivity(this, ID, open, PendingIntent.FLAG_IMMUTABLE)
            )
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(ID, notification)
            }
        } catch (_: Exception) {
            // 系统不允许在后台启动前台服务时直接退出，插件仍保留普通唤醒锁
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        onSystemStop?.invoke()
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        onSystemStop?.invoke()
        stopSelf()
    }

    override fun onDestroy() {
        super.onDestroy()
    }
}
