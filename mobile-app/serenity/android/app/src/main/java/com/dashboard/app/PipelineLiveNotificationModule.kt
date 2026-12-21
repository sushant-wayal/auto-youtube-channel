package com.dashboard.app

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap

class PipelineLiveNotificationModule(
    private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "PipelineLiveNotification"

    @ReactMethod
    fun syncPipeline(payload: ReadableMap, promise: Promise) {
        try {
            val runId = if (payload.hasKey("runId") && !payload.isNull("runId")) {
                payload.getString("runId")?.trim().orEmpty()
            } else ""
            if (runId.isEmpty()) {
                promise.resolve(false)
                return
            }

            val update = LivePipelineUpdate(
                runId = runId,
                attempt = if (payload.hasKey("attempt") && !payload.isNull("attempt")) payload.getInt("attempt") else 1,
                seqTs = if (payload.hasKey("seqTs") && !payload.isNull("seqTs")) payload.getDouble("seqTs").toLong() else System.currentTimeMillis(),
                status = payload.getString("status") ?: "running",
                videoId = payload.getString("videoId") ?: runId,
                videoTitle = payload.getString("videoTitle") ?: "YouTube Video",
                pct = if (payload.hasKey("pct") && !payload.isNull("pct")) payload.getDouble("pct").toInt() else 0,
                stageId = payload.getString("stageId") ?: "",
                stageLabel = payload.getString("stageLabel") ?: "Processing",
                activity = payload.getString("activity") ?: "",
                completedUnits = if (payload.hasKey("completedUnits") && !payload.isNull("completedUnits")) payload.getInt("completedUnits") else 0,
                totalUnits = if (payload.hasKey("totalUnits") && !payload.isNull("totalUnits")) payload.getInt("totalUnits") else 0
            )

            val force = payload.hasKey("force") && !payload.isNull("force") && payload.getBoolean("force")
            val updated = PipelineNotificationHelper.handleUpdate(reactContext, update, force)
            promise.resolve(updated)
        } catch (e: Exception) {
            promise.reject("SYNC_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun reconcileActiveRunIds(runIds: ReadableArray, promise: Promise) {
        try {
            val active = mutableSetOf<String>()
            for (i in 0 until runIds.size()) {
                val id = runIds.getString(i)?.trim()
                if (!id.isNullOrEmpty()) active.add(id)
            }
            val removed = PipelineNotificationHelper.reconcileActiveRunIds(reactContext, active)
            promise.resolve(removed)
        } catch (e: Exception) {
            promise.reject("RECONCILE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun getCapabilities(promise: Promise) {
        try {
            val caps = PipelineNotificationHelper.getCapabilities(reactContext)
            val map = Arguments.createMap().apply {
                putBoolean("notificationsEnabled", caps["notificationsEnabled"] as? Boolean ?: false)
                putBoolean("promotionSupported", caps["promotionSupported"] as? Boolean ?: false)
                putBoolean("canPostPromotedNotifications", caps["canPostPromotedNotifications"] as? Boolean ?: false)
                putInt("sdkInt", caps["sdkInt"] as? Int ?: 0)
            }
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("CAPABILITIES_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun openPromotionSettings(promise: Promise) {
        promise.resolve(PipelineNotificationHelper.openPromotionSettings(reactContext))
    }

    @ReactMethod
    fun clearAll(promise: Promise) {
        try {
            promise.resolve(PipelineNotificationHelper.clearAll(reactContext))
        } catch (e: Exception) {
            promise.reject("CLEAR_ERROR", e.message, e)
        }
    }
}
