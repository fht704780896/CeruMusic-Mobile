package com.ceru.music.mobile;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.lang.ref.WeakReference;

/**
 * 原生播放器：静态 ExoPlayer 实例跨 Activity 重建继续出声。
 * 只负责实际播放，通知/MediaSession/歌词仍由 MediaPlaybackService 处理，
 * 因此这里刻意不创建 Media3 MediaSession，媒体按钮继续交给 JS 侧。
 */
@CapacitorPlugin(name = "NativePlayer")
public class NativePlayerPlugin extends Plugin {
    private static final long PROGRESS_INTERVAL_MS = 500L;
    private static final Object LOCK = new Object();
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());

    private static ExoPlayer player;
    private static volatile String currentId = "";
    private static String pendingFallbackUrl;
    private static long pendingPositionMs;
    private static float pendingVolume = 1f;
    private static float pendingRate = 1f;
    private static boolean pendingPlaying = true;
    private static boolean fallbackUsed;
    private static boolean listenerAttached;
    private static WeakReference<NativePlayerPlugin> activePlugin = new WeakReference<NativePlayerPlugin>(null);

    private final Player.Listener listener = new Player.Listener() {
        @Override
        public void onIsPlayingChanged(boolean isPlaying) {
            emitState();
        }

        @Override
        public void onPlaybackStateChanged(int playbackState) {
            emitState();
            if (playbackState == Player.STATE_ENDED) {
                JSObject payload = new JSObject();
                payload.put("id", currentId);
                NativePlayerPlugin plugin = activePlugin.get();
                if (plugin != null) plugin.notifyListeners("ended", payload);
            }
        }

        @Override
        public void onPlayerError(PlaybackException error) {
            synchronized (LOCK) {
                // 主地址失败时静默回退一次；只有最终失败才向 JS 报 error。
                if (pendingFallbackUrl != null && !fallbackUsed && player != null) {
                    fallbackUsed = true;
                    applyMedia(pendingFallbackUrl);
                    return;
                }
            }
            JSObject payload = new JSObject();
            payload.put("id", currentId);
            payload.put("message", error.getMessage() == null ? "playback error" : error.getMessage());
            NativePlayerPlugin plugin = activePlugin.get();
            if (plugin != null) plugin.notifyListeners("error", payload);
        }
    };

    private static final Runnable PROGRESS_RUNNER = new Runnable() {
        @Override
        public void run() {
            NativePlayerPlugin plugin = activePlugin.get();
            ExoPlayer target = player;
            if (plugin != null && target != null && target.isPlaying()) {
                JSObject payload = new JSObject();
                payload.put("id", currentId);
                payload.put("positionMs", target.getCurrentPosition());
                payload.put("durationMs", durationMs(target));
                plugin.notifyListeners("progress", payload);
            }
            MAIN_HANDLER.postDelayed(this, PROGRESS_INTERVAL_MS);
        }
    };

    @Override
    public void load() {
        synchronized (LOCK) {
            activePlugin = new WeakReference<>(this);
            if (player != null && !listenerAttached) {
                player.addListener(listener);
                listenerAttached = true;
            }
            MAIN_HANDLER.removeCallbacks(PROGRESS_RUNNER);
            MAIN_HANDLER.post(PROGRESS_RUNNER);
        }
        super.load();
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject result = new JSObject();
        result.put("available", true);
        call.resolve(result);
    }

    @PluginMethod
    public void load(PluginCall call) {
        JSObject data = call.getData();
        String url = data.optString("url", "");
        if (url.isEmpty()) {
            call.reject("missing url");
            return;
        }
        String fallback = data.optString("fallbackUrl", "");
        synchronized (LOCK) {
            ensurePlayerLocked();
            currentId = data.optString("id", "");
            pendingFallbackUrl = fallback.isEmpty() ? null : fallback;
            pendingPositionMs = longOption(data, "positionMs", 0L);
            pendingVolume = clampVolume((float) doubleOption(data, "volume", 1.0));
            pendingRate = (float) doubleOption(data, "playbackRate", 1.0);
            if (pendingRate <= 0f) pendingRate = 1f;
            pendingPlaying = data.optBoolean("playing", true);
            fallbackUsed = false;
            applyMedia(url);
            JSObject result = new JSObject();
            result.put("durationMs", player == null ? 0L : durationMs(player));
            call.resolve(result);
        }
    }

    @PluginMethod
    public void play(PluginCall call) {
        synchronized (LOCK) {
            pendingPlaying = true;
            if (player != null) player.setPlayWhenReady(true);
        }
        emitState();
        call.resolve();
    }

    @PluginMethod
    public void pause(PluginCall call) {
        synchronized (LOCK) {
            pendingPlaying = false;
            if (player != null) player.setPlayWhenReady(false);
        }
        emitState();
        call.resolve();
    }

    @PluginMethod
    public void seek(PluginCall call) {
        long position = longOption(call.getData(), "positionMs", 0L);
        synchronized (LOCK) {
            pendingPositionMs = position;
            if (player != null) player.seekTo(position);
        }
        call.resolve();
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        float volume = clampVolume((float) doubleOption(call.getData(), "volume", 1.0));
        synchronized (LOCK) {
            pendingVolume = volume;
            if (player != null) player.setVolume(volume);
        }
        call.resolve();
    }

    @PluginMethod
    public void setPlaybackRate(PluginCall call) {
        float rate = (float) doubleOption(call.getData(), "rate", 1.0);
        if (rate <= 0f) rate = 1f;
        synchronized (LOCK) {
            pendingRate = rate;
            if (player != null) player.setPlaybackParameters(new PlaybackParameters(rate));
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        synchronized (LOCK) {
            if (player != null) {
                if (listenerAttached) {
                    player.removeListener(listener);
                    listenerAttached = false;
                }
                player.release();
                player = null;
            }
            currentId = "";
            pendingFallbackUrl = null;
            pendingPositionMs = 0L;
            fallbackUsed = false;
            activePlugin.clear();
        }
        MAIN_HANDLER.removeCallbacks(PROGRESS_RUNNER);
        call.resolve();
    }

    @PluginMethod
    public void getState(PluginCall call) {
        JSObject result = new JSObject();
        ExoPlayer target = player;
        if (target == null) {
            result.put("playing", false);
            result.put("positionMs", 0L);
            result.put("durationMs", 0L);
            result.put("loading", false);
            result.put("bufferMs", 0L);
        } else {
            int state = target.getPlaybackState();
            result.put("playing", target.isPlaying());
            result.put("positionMs", target.getCurrentPosition());
            result.put("durationMs", durationMs(target));
            result.put("loading", state == Player.STATE_BUFFERING || state == Player.STATE_IDLE);
            result.put("bufferMs", Math.max(0L, target.getBufferedPosition() - target.getCurrentPosition()));
        }
        call.resolve(result);
    }

    @Override
    protected void handleOnDestroy() {
        synchronized (LOCK) {
            if (activePlugin.get() == this) {
                activePlugin.clear();
                if (player != null && listenerAttached) {
                    player.removeListener(listener);
                    listenerAttached = false;
                }
            }
        }
        // Activity 重建不能释放播放器，这里只摘掉旧 Bridge 的监听器。
        super.handleOnDestroy();
    }

    private void ensurePlayerLocked() {
        if (player == null) {
            Context context = getContext();
            android.content.Context app = context == null ? null : context.getApplicationContext();
            player = new ExoPlayer.Builder(app == null ? context : app).build();
        }
        if (!listenerAttached) {
            player.addListener(listener);
            listenerAttached = true;
        }
        activePlugin = new WeakReference<>(this);
    }

    /** 调用方持有 LOCK；回退重试时不重新生成状态，只换 MediaItem。 */
    private static void applyMedia(String url) {
        ExoPlayer target = player;
        if (target == null) return;
        target.setMediaItem(MediaItem.fromUri(url));
        target.prepare();
        target.seekTo(pendingPositionMs);
        target.setVolume(pendingVolume);
        target.setPlaybackParameters(new PlaybackParameters(pendingRate));
        target.setPlayWhenReady(pendingPlaying);
    }

    private static void emitState() {
        NativePlayerPlugin plugin = activePlugin.get();
        ExoPlayer target = player;
        if (plugin == null || target == null) return;
        int state = target.getPlaybackState();
        JSObject payload = new JSObject();
        payload.put("id", currentId);
        payload.put("playing", target.isPlaying());
        payload.put("loading", state == Player.STATE_BUFFERING || state == Player.STATE_IDLE);
        payload.put("positionMs", target.getCurrentPosition());
        payload.put("durationMs", durationMs(target));
        plugin.notifyListeners("stateChanged", payload);
    }

    private static long durationMs(Player target) {
        long duration = target.getDuration();
        return duration == C.TIME_UNSET ? 0L : duration;
    }

    private static float clampVolume(float value) {
        if (Float.isNaN(value)) return 1f;
        if (value < 0f) return 0f;
        return Math.min(value, 1f);
    }

    private static double doubleOption(JSObject data, String key, double fallback) {
        Object value = data.opt(key);
        if (value instanceof Number) return ((Number) value).doubleValue();
        return fallback;
    }

    private static long longOption(JSObject data, String key, long fallback) {
        return (long) doubleOption(data, key, fallback);
    }
}
