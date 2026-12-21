package com.dashboard.app

import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService

/**
 * Intercepts data-only `pipeline_progress` FCM payloads and updates the Android
 * Live Update notification natively without waking the JS runtime.
 * All other notifications delegate unchanged to ExpoFirebaseMessagingService.
 */
class SerenityMessagingService : ExpoFirebaseMessagingService() {
    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        val liveUpdate = PipelineNotificationHelper.parseFromDataMap(remoteMessage.data)
        if (liveUpdate != null) {
            PipelineNotificationHelper.handleUpdate(applicationContext, liveUpdate)
            return
        }
        super.onMessageReceived(remoteMessage)
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
    }
}
