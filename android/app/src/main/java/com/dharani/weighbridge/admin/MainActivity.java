package com.dharani.weighbridge.admin;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final String CHANNEL_ID = "dharani_vehicle_alerts";
    private static final String CHANNEL_NAME = "Vehicle Entry & Exit Alerts";
    private static final int REQUEST_POST_NOTIFICATIONS = 1001;
    private boolean jsInterfaceRegistered = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createVehicleAlertChannel();
        requestNotificationPermissionIfNeeded();
        registerNativeNotifierInterface();
    }

    @Override
    public void onStart() {
        super.onStart();
        registerNativeNotifierInterface();
    }

    private void registerNativeNotifierInterface() {
        if (jsInterfaceRegistered || this.bridge == null) {
            return;
        }
        WebView webView = this.bridge.getWebView();
        if (webView != null) {
            webView.addJavascriptInterface(new NativeNotifierBridge(), "DharaniNativeNotifier");
            jsInterfaceRegistered = true;
        }
    }

    private void createVehicleAlertChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) {
                return;
            }
            NotificationChannel existing = manager.getNotificationChannel(CHANNEL_ID);
            if (existing != null) {
                return;
            }
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Real-time heads-up alerts when vehicles enter or exit mill premises");
            channel.enableVibration(true);
            channel.setVibrationPattern(new long[]{0, 180, 90, 180});
            channel.enableLights(true);
            AudioAttributes audioAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            channel.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), audioAttrs);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(channel);
        }
    }

    private boolean isNotificationPermissionGranted() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return true;
        }
        return ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED;
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !isNotificationPermissionGranted()) {
            ActivityCompat.requestPermissions(
                this,
                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                REQUEST_POST_NOTIFICATIONS
            );
        }
    }

    private void dispatchVehicleNotification(String alertId, String title, String body, String direction) {
        if (!isNotificationPermissionGranted()) {
            return;
        }
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) {
            return;
        }
        createVehicleAlertChannel();

        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 0, launchIntent, pendingFlags);

        String safeTitle = (title != null && !title.trim().isEmpty())
            ? title
            : ("OUT".equalsIgnoreCase(direction) ? "Vehicle Exited" : "Vehicle Entered");
        String safeBody = (body != null && !body.trim().isEmpty())
            ? body
            : "Gate activity recorded at Dharani Cotton Mills";

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(getApplicationInfo().icon)
            .setContentTitle(safeTitle)
            .setContentText(safeBody)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setDefaults(Notification.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(contentIntent);

        int notifId = (alertId != null && !alertId.isEmpty())
            ? (alertId.hashCode() & 0x7fffffff)
            : (int) (System.currentTimeMillis() & 0x7fffffff);

        try {
            manager.notify(notifId, builder.build());
        } catch (SecurityException ignored) {
            // Permission may have been revoked between check and notify
        }
    }

    private class NativeNotifierBridge {
        @JavascriptInterface
        public boolean hasNotificationPermission() {
            return isNotificationPermissionGranted();
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            runOnUiThread(() -> requestNotificationPermissionIfNeeded());
        }

        @JavascriptInterface
        public void showVehicleNotification(String alertId, String title, String body, String direction) {
            runOnUiThread(() -> dispatchVehicleNotification(alertId, title, body, direction));
        }
    }
}
