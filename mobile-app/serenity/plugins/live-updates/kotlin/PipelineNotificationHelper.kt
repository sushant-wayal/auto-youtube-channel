package com.dashboard.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

data class LivePipelineUpdate(
    val runId: String,
    val attempt: Int,
    val seqTs: Long,
    val status: String,
    val videoId: String,
    val videoTitle: String,
    val pct: Int,
    val stageId: String,
    val stageLabel: String,
    val activity: String,
    val completedUnits: Int = 0,
    val totalUnits: Int = 0
)

object PipelineNotificationHelper {
    private const val TAG = "SerenityLiveNotif"
    const val CHANNEL_ID = "pipeline-live-progress"
    private const val CHANNEL_NAME = "Pipeline Live Progress"
    private const val CHANNEL_DESC = "Ongoing YouTube video generation progress and stage updates"
    private const val NOTIFICATION_ID = 4100
    private const val PREFS_NAME = "serenity_pipeline_live_notif"
    private const val KEY_TRACKED_RUN_IDS = "tracked_run_ids"
    private const val DEEP_LINK_SCHEME = "exp+dashboard-app"
    private const val SANDSTONE_HEX = "#C8B29B"
    private const val CHIP_BRONZE_HEX = "#5C4632"

    private val TERMINAL_STATUSES = setOf("success", "failure", "partial_failure", "cancelled")

    fun notificationTag(runId: String): String = "pipeline:$runId"

    fun isTerminalStatus(status: String): Boolean = TERMINAL_STATUSES.contains(status.lowercase())

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return

        // Android 16 Live Updates require channel importance > IMPORTANCE_MIN
        val channel = NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = CHANNEL_DESC
            setSound(null, null)
            enableVibration(false)
            enableLights(false)
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        manager.createNotificationChannel(channel)
    }

    fun parseFromDataMap(data: Map<String, String>): LivePipelineUpdate? {
        var resolved: JSONObject? = null

        val directType = data["type"]
        if (directType == "pipeline_progress") {
            resolved = JSONObject()
            for ((k, v) in data) resolved.put(k, v)
        } else {
            // Expo Push API wraps custom `data` as a JSON string inside `body`
            val bodyStr = data["body"]
            if (!bodyStr.isNullOrBlank()) {
                try {
                    val parsed = JSONObject(bodyStr)
                    if (parsed.optString("type") == "pipeline_progress") {
                        resolved = parsed
                    }
                } catch (_: Exception) {
                    return null
                }
            }
        }

        val json = resolved ?: return null
        val runId = json.optString("runId", "").trim()
        if (runId.isEmpty()) return null

        val status = json.optString("status", "running").trim().lowercase()
        val pct = json.optDouble("pct", 0.0).toInt().coerceIn(0, 100)
        val attempt = json.optInt("attempt", 1).coerceAtLeast(1)
        val seqTs = json.optLong("seqTs", System.currentTimeMillis())

        return LivePipelineUpdate(
            runId = runId,
            attempt = attempt,
            seqTs = seqTs,
            status = status,
            videoId = json.optString("videoId", runId),
            videoTitle = json.optString("videoTitle", "YouTube Video").ifBlank { "YouTube Video" },
            pct = pct,
            stageId = json.optString("stageId", ""),
            stageLabel = json.optString("stageLabel", "Processing").ifBlank { "Processing" },
            activity = json.optString("activity", ""),
            completedUnits = json.optInt("completedUnits", 0).coerceAtLeast(0),
            totalUnits = json.optInt("totalUnits", 0).coerceAtLeast(0)
        )
    }

    fun handleUpdate(context: Context, update: LivePipelineUpdate, force: Boolean = false): Boolean {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val runKey = "run:${update.runId}"
        val prevJson = prefs.getString(runKey, null)?.let {
            try { JSONObject(it) } catch (_: Exception) { null }
        }

        if (prevJson != null) {
            val prevAttempt = prevJson.optInt("attempt", 0)
            val prevSeqTs = prevJson.optLong("seqTs", 0L)
            val prevTerminal = prevJson.optBoolean("terminal", false)
            val prevHash = prevJson.optString("hash", "")

            if (update.attempt < prevAttempt) return false
            if (update.attempt == prevAttempt && update.seqTs < prevSeqTs) return false
            if (update.attempt == prevAttempt && prevTerminal && !isTerminalStatus(update.status)) {
                return false
            }

            val nextHash = "${update.status}|${update.pct}|${update.stageLabel}|${update.videoTitle}|${update.completedUnits}/${update.totalUnits}"
            if (!force && update.attempt == prevAttempt && prevHash == nextHash && !isTerminalStatus(update.status)) {
                return false
            }
        }

        val managerCompat = NotificationManagerCompat.from(context)
        val tag = notificationTag(update.runId)

        if (isTerminalStatus(update.status)) {
            managerCompat.cancel(tag, NOTIFICATION_ID)
            saveState(prefs, update, terminal = true)
            removeTrackedRunId(prefs, update.runId)
            return true
        }

        if (!managerCompat.areNotificationsEnabled()) {
            Log.d(TAG, "Notifications disabled by user; skipping post for run ${update.runId}")
            return false
        }

        ensureChannel(context)

        val notification = buildOngoingNotification(context, update)
        if (Build.VERSION.SDK_INT >= 36) {
            try {
                val promotable = notification.hasPromotableCharacteristics()
                Log.d(TAG, "API 36 notification posted for run ${update.runId} (promotable=$promotable, pct=${update.pct}%)")
            } catch (_: Throwable) {
                // Diagnostic only; never block notification posting
            }
        }

        return try {
            managerCompat.notify(tag, NOTIFICATION_ID, notification)
            saveState(prefs, update, terminal = false)
            addTrackedRunId(prefs, update.runId)
            true
        } catch (e: SecurityException) {
            Log.w(TAG, "POST_NOTIFICATIONS not granted: ${e.message}")
            false
        }
    }

    private fun buildOngoingNotification(context: Context, update: LivePipelineUpdate): Notification {
        val safePct = update.pct.coerceIn(0, 99)
        val safeTitle = update.videoTitle.trim().ifBlank { "YouTube Video" }.take(100)
        val safeStage = update.stageLabel.trim().ifBlank { "Processing" }.take(60)

        val deepLinkUri = Uri.parse("$DEEP_LINK_SCHEME://pipeline?runId=${Uri.encode(update.runId)}")
        val tapIntent = Intent(Intent.ACTION_VIEW, deepLinkUri, context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("screen", "Pipeline")
            putExtra("targetScreen", "Pipeline")
            putExtra("runId", update.runId)
            putExtra("videoId", update.videoId)
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            update.runId.hashCode(),
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.notification_icon)
            .setColor(Color.parseColor(CHIP_BRONZE_HEX))
            .setContentTitle("$safePct% · $safeTitle")
            .setContentText("Current stage: $safeStage")
            .setSubText("Serenity")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setAutoCancel(false)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(pendingIntent)

        if (Build.VERSION.SDK_INT >= 36) {
            // Keep short critical text <= 8 chars so SystemUI never clips the status bar pill
            val chipText = if (update.totalUnits > 1 && update.completedUnits in 0..update.totalUnits) {
                val candidate = "$safePct%·${update.completedUnits}/${update.totalUnits}"
                if (candidate.length <= 8) candidate else "$safePct%"
            } else {
                "$safePct%"
            }
            // Android 16+ Live Update: ProgressStyle + requestPromotedOngoing (no custom RemoteViews, no setColorized)
            val progressStyle = NotificationCompat.ProgressStyle()
                .setProgress(safePct)
                .setProgressSegments(
                    listOf(
                        NotificationCompat.ProgressStyle.Segment(100)
                            .setColor(Color.parseColor(SANDSTONE_HEX))
                    )
                )
            builder
                .setStyle(progressStyle)
                .setShortCriticalText(chipText)
                .setRequestPromotedOngoing(true)
        } else {
            // Android < 36 compatibility ongoing progress bar
            builder
                .setProgress(100, safePct, false)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
        }

        return builder.build()
    }

    fun reconcileActiveRunIds(context: Context, activeRunIds: Set<String>): Int {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val tracked = prefs.getStringSet(KEY_TRACKED_RUN_IDS, emptySet())?.toSet() ?: emptySet()
        val managerCompat = NotificationManagerCompat.from(context)
        var removed = 0

        for (runId in tracked) {
            if (!activeRunIds.contains(runId)) {
                managerCompat.cancel(notificationTag(runId), NOTIFICATION_ID)
                removeTrackedRunId(prefs, runId)
                removed++
            }
        }
        return removed
    }

    fun clearAll(context: Context): Int {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val tracked = prefs.getStringSet(KEY_TRACKED_RUN_IDS, emptySet())?.toSet() ?: emptySet()
        val managerCompat = NotificationManagerCompat.from(context)
        for (runId in tracked) {
            managerCompat.cancel(notificationTag(runId), NOTIFICATION_ID)
        }
        prefs.edit().remove(KEY_TRACKED_RUN_IDS).apply()
        return tracked.size
    }

    fun getCapabilities(context: Context): Map<String, Any> {
        val notificationsEnabled = NotificationManagerCompat.from(context).areNotificationsEnabled()
        val promotionSupported = Build.VERSION.SDK_INT >= 36
        var canPostPromoted = false

        if (promotionSupported) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            canPostPromoted = try {
                nm?.canPostPromotedNotifications() ?: false
            } catch (_: Throwable) {
                false
            }
        }

        return mapOf(
            "notificationsEnabled" to notificationsEnabled,
            "promotionSupported" to promotionSupported,
            "canPostPromotedNotifications" to canPostPromoted,
            "sdkInt" to Build.VERSION.SDK_INT
        )
    }

    fun openPromotionSettings(context: Context): Boolean {
        return try {
            val intent = if (Build.VERSION.SDK_INT >= 36) {
                Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                }
            } else {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                }
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            true
        } catch (_: Exception) {
            try {
                val fallback = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(fallback)
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    private fun saveState(prefs: android.content.SharedPreferences, update: LivePipelineUpdate, terminal: Boolean) {
        val json = JSONObject().apply {
            put("attempt", update.attempt)
            put("seqTs", update.seqTs)
            put("terminal", terminal)
            put("hash", "${update.status}|${update.pct}|${update.stageLabel}|${update.videoTitle}|${update.completedUnits}/${update.totalUnits}")
        }
        prefs.edit().putString("run:${update.runId}", json.toString()).apply()
    }

    private fun addTrackedRunId(prefs: android.content.SharedPreferences, runId: String) {
        val next = prefs.getStringSet(KEY_TRACKED_RUN_IDS, emptySet())?.toMutableSet() ?: mutableSetOf()
        if (next.add(runId)) {
            prefs.edit().putStringSet(KEY_TRACKED_RUN_IDS, next).apply()
        }
    }

    private fun removeTrackedRunId(prefs: android.content.SharedPreferences, runId: String) {
        val next = prefs.getStringSet(KEY_TRACKED_RUN_IDS, emptySet())?.toMutableSet() ?: mutableSetOf()
        if (next.remove(runId)) {
            prefs.edit().putStringSet(KEY_TRACKED_RUN_IDS, next).apply()
        }
    }
}
