package com.example.localreader

import android.app.Activity
import android.app.AlertDialog
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.view.WindowInsets
import android.widget.LinearLayout
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import kotlin.concurrent.thread

class MainActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var tts: TextToSpeech
    private var ttsReady = false
    private var ttsChinese = false
    private var ttsState = "initializing" // initializing / success / error
    private var ttsError = ""
    private var pendingSpeak: (() -> Unit)? = null
    private var ttsGeneration = 0  // 重试初始化时作废旧实例的回调
    // 系统语音引擎是否真的支持语速/音调：默认先按支持处理，检测完再纠正页面控件。
    private var capRate = true
    private var capPitch = true
    private var capDone = false
    private var capRunning = false
    private var capStep = 0
    private var capMethod = "pending"
    private val capHandled = HashSet<String>()
    private val capFiles = HashMap<String, File>()
    // 锁屏后 CPU 休眠会让系统 TTS 的下一句接不上，朗读期间持有一份部分唤醒锁。
    private var ttsWakeLock: PowerManager.WakeLock? = null
    private lateinit var statusSpacer: View
    private var pendingCover: ByteArray? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    // 系统媒体会话：让朗读像媒体一样出现在通知栏/锁屏，并接受耳机、蓝牙、系统媒体键的播放/暂停。
    private var mediaSession: MediaSession? = null
    private var mediaReceiver: BroadcastReceiver? = null
    private var mediaPlaying = false
    private var mediaTitle = "本地阅读器"
    private var mediaChannelReady = false
    private var audioFocusRequest: AudioFocusRequest? = null
    private var audioFocusHeld = false

    private fun defaultStatusBarHeight(): Int {
        val id = resources.getIdentifier("status_bar_height", "dimen", "android")
        return if (id > 0) resources.getDimensionPixelSize(id) else 0
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Android 15 默认 edge-to-edge，给 WebView 自己 setPadding 不再可靠：
        // 用真实的原生占位条占掉状态栏高度，页面永远从状态栏下方开始。
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = ColorDrawable(Color.parseColor("#14161A"))
        }
        statusSpacer = View(this).apply {
            setBackgroundColor(Color.parseColor("#14161A"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, defaultStatusBarHeight()
            )
        }
        root.addView(statusSpacer)
        webView = WebView(this)
        webView.setBackgroundColor(Color.parseColor("#14161A"))
        root.addView(webView, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f
        ))
        setContentView(root)

        root.setOnApplyWindowInsetsListener { view, insets ->
            val top = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                @Suppress("DEPRECATION")
                insets.getInsets(WindowInsets.Type.statusBars()).top
            } else {
                @Suppress("DEPRECATION")
                insets.systemWindowInsetTop
            }
            val cutout = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                insets.displayCutout?.safeInsetTop ?: 0
            } else 0
            val height = maxOf(top, cutout, defaultStatusBarHeight())
            val params = statusSpacer.layoutParams
            if (params.height != height) {
                params.height = height
                statusSpacer.layoutParams = params
            }
            insets
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            window.statusBarColor = Color.parseColor("#14161A")
        }
        // 让状态栏图标在深色背景上清晰可见（深色主题）
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility =
                window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv()
        }

        val webSettings = webView.settings
        webSettings.javaScriptEnabled = true
        webSettings.domStorageEnabled = true
        webSettings.databaseEnabled = true
        webSettings.allowFileAccess = true
        webSettings.allowContentAccess = true
        // file:// 页面需要跨域访问电脑上的 8766（朗读 / 同步代理）
        @Suppress("DEPRECATION")
        webSettings.allowUniversalAccessFromFileURLs = true
        webSettings.mediaPlaybackRequiresUserGesture = false
        webSettings.cacheMode = WebSettings.LOAD_NO_CACHE

        webView.addJavascriptInterface(TtsBridge(), "AndroidTTS")
        webView.addJavascriptInterface(ThemeBridge(), "ReaderTheme")
        webView.addJavascriptInterface(MediaBridge(), "AndroidMedia")
        webView.addJavascriptInterface(CoverBridge(), "ReaderCover")
        webView.addJavascriptInterface(ScreenBridge(), "ReaderScreen")
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val image = params?.acceptTypes?.any { it.startsWith("image/") } == true
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    type = if (image) "image/*" else "*/*"
                    addCategory(Intent.CATEGORY_OPENABLE)
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params?.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                }
                try {
                    startActivityForResult(Intent.createChooser(intent, if (image) "选择封面" else "选择书籍"), 1001)
                } catch (_: Exception) {
                    fileCallback = null
                    callback?.onReceiveValue(null)
                }
                return true
            }
        }

        webView.loadUrl("file:///android_asset/reader/index.html")

        initAndroidTts()
        initMediaSession()
    }

    // ---- 系统媒体会话：朗读像媒体一样受通知栏/锁屏/耳机键控制 ----
    private fun initMediaSession() {
        mediaSession = MediaSession(this, "LocalReaderMedia").apply {
            // MediaSession 回调：系统按 PlaybackState 把 PLAY_PAUSE 切换键拆成 onPlay/onPause，
            // 这里统一切到 JS（具体是播放还是暂停由 JS 侧按当前状态决定）。
            // 另有一部分设备只发 KEYCODE_MEDIA_BUTTON 广播不走回调，由下面的 receiver 兜底。
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() { toggleTtsFromMedia() }
                override fun onPause() { toggleTtsFromMedia() }
                override fun onStop() { toggleTtsFromMedia() }
                // 耳机/车机的「下一首/上一首」当作倍速 +0.1x / -0.1x
                override fun onSkipToNext() { adjustRateFromMedia(10) }
                override fun onSkipToPrevious() { adjustRateFromMedia(-10) }
            })
            setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS)
        }
        playbackToken = mediaSession?.sessionToken
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                when (intent?.action) {
                    // 通知栏上的播放/暂停按钮：状态以 JS 为准，无条件切换。
                    MEDIA_TOGGLE_ACTION -> toggleTtsFromMedia()
                    // 耳机线控 / 蓝牙 / 系统媒体键的直接广播（部分设备不经过 MediaSession 回调）。
                    Intent.ACTION_MEDIA_BUTTON -> {
                        val key = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
                        } else {
                            @Suppress("DEPRECATION")
                            intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT) as? KeyEvent
                        }
                        if (key != null && key.action == KeyEvent.ACTION_DOWN && key.repeatCount == 0) {
                            when (key.keyCode) {
                                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK,
                                KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE -> toggleTtsFromMedia()
                                KeyEvent.KEYCODE_MEDIA_NEXT -> adjustRateFromMedia(10)
                                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> adjustRateFromMedia(-10)
                            }
                        }
                    }
                }
            }
        }
        mediaReceiver = receiver
        val filter = IntentFilter(MEDIA_TOGGLE_ACTION)
        filter.addAction(Intent.ACTION_MEDIA_BUTTON)
        filter.priority = 1000
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(receiver, filter)
        }
        createMediaChannel()
    }

    private fun createMediaChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || mediaChannelReady) return
        val ch = NotificationChannel(
            MEDIA_CHANNEL, "朗读控制", NotificationManager.IMPORTANCE_LOW
        ).apply { description = "锁屏和通知栏控制朗读播放/暂停" }
        getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
        mediaChannelReady = true
    }

    private var lastMediaToggleAt = 0L
    private fun toggleTtsFromMedia() {
        // 同一次按键可能同时走 MediaSession 回调和 MEDIA_BUTTON 广播，
        // 300ms 内只放行一次，避免连续切换两次等于没按。
        val now = System.currentTimeMillis()
        if (now - lastMediaToggleAt < 300) return
        lastMediaToggleAt = now
        notifyJs("window.readerToggleTtsPlayPause && window.readerToggleTtsPlayPause()")
    }

    private var lastMediaRateAt = 0L
    private fun adjustRateFromMedia(delta: Int) {
        // 与播放/暂停同样去重：同一次「下一首」可能既走回调又走广播，
        // 不去重会一次跳两格（+0.2x）。300ms 内只放行一次。
        val now = System.currentTimeMillis()
        if (now - lastMediaRateAt < 300) return
        lastMediaRateAt = now
        notifyJs("window.readerAdjustRateFromMedia && window.readerAdjustRateFromMedia($delta)")
    }

    // 朗读时持有「长期媒体焦点」：车机/蓝牙耳机（如九号电动车仪表）检测「正在播放的内容」
    // 依赖音频焦点类型。原来用 TRANSIENT_MAY_DUCK（临时音、可被压低），系统会把它当成导航
    // 提示音而不是主媒体，车机音乐卡片就不显示、也不接管播放/暂停键。改成 AUDIOFOCUS_GAIN
    // 后朗读被当作一段正在播放的媒体，车机才能识别并控制。
    private fun requestAudioFocus() {
        if (audioFocusHeld) return
        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener { /* 朗读由用户控制，焦点丢失不自动暂停 */ }
                .build()
            audioFocusRequest = req
            am.requestAudioFocus(req)
        } else {
            @Suppress("DEPRECATION")
            am.requestAudioFocus(null, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
        }
        audioFocusHeld = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }

    private fun abandonAudioFocus() {
        if (!audioFocusHeld) return
        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
        } else {
            @Suppress("DEPRECATION")
            am.abandonAudioFocus(null)
        }
        audioFocusRequest = null
        audioFocusHeld = false
    }

    private fun syncMediaSession() {
        val session = mediaSession ?: return
        // 车机/车载 AVRCP 常要求 position 与 metadata 里的 duration 是有效值，
        // 否则判为「无正在播放内容」。朗读没有确切时长，给一个占位时长（1 小时）
        // 和明确 position=0，让车机把它当成一段真实媒体显示并接管播放键。
        val placeholderDuration = 60 * 60 * 1000L
        val state = PlaybackState.Builder()
            .setActions(
                PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
                    PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP or
                    PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS
            )
            .setState(
                if (mediaPlaying) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
                0L, 1.0f
            )
            .build()
        session.setPlaybackState(state)
        val metaBuilder = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, mediaTitle)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, "本地阅读器")
            .putLong(MediaMetadata.METADATA_KEY_DURATION, placeholderDuration)
        // 显式传入 APK 当前图标作为媒体封面，绕过 SystemUI 对旧应用图标的顽固缓存
        loadAppIconBitmap(this)?.let { bmp ->
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bmp)
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, bmp)
        }
        session.setMetadata(metaBuilder.build())
        session.isActive = true
        if (mediaPlaying) requestAudioFocus() else abandonAudioFocus()
    }

    // 朗读期间把媒体通知提升为前台服务：进程保持前台优先级，WebView 的 JS 不被系统冻结，
    // 「读完一句→现取下一句」的链路在后台也能继续，不必靠大批量预取硬撑。
    // Service 和 Activity 同一个进程，不额外开进程、不额外吃内存，只有这一条常驻通知。
    private fun postMediaNotification() {
        playbackTitle = mediaTitle
        playbackPlaying = mediaPlaying
        try {
            val intent = Intent(this, PlaybackForegroundService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent)
            else startService(intent)
        } catch (e: Exception) {
            // 个别机型拒绝提升前台服务时退回普通通知，媒体键（MediaSession）照常可用
            postMediaNotificationFallback()
        }
    }

    private fun postMediaNotificationFallback() {
        try {
            NotificationManagerCompat.from(this).notify(MEDIA_NOTIFICATION_ID, buildMediaNotification(this))
        } catch (e: Exception) { /* ignore */ }
    }

    companion object {
        const val MEDIA_CHANNEL = "reader_playback"
        const val MEDIA_NOTIFICATION_ID = 2026
        const val MEDIA_TOGGLE_ACTION = "com.example.localreader.TOGGLE_TTS"
        const val REQ_POST_NOTIFICATIONS = 2002
        // 同进程静态引用：Service 构建通知时读当前媒体态和 MediaSession token
        @JvmStatic var playbackTitle: String = "本地阅读器"
        @JvmStatic var playbackPlaying: Boolean = false
        @JvmStatic var playbackToken: MediaSession.Token? = null
        @Volatile private var cachedAppIcon: Bitmap? = null

        @JvmStatic
        fun loadAppIconBitmap(context: Context): Bitmap? {
            cachedAppIcon?.let { return it }
            return try {
                val drawable = ContextCompat.getDrawable(context, R.mipmap.ic_launcher) ?: return null
                val size = 256
                val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(bmp)
                drawable.setBounds(0, 0, size, size)
                drawable.draw(canvas)
                cachedAppIcon = bmp
                bmp
            } catch (e: Exception) {
                null
            }
        }

        // 媒体通知构建（Activity 回退路径和前台服务共用同一份）
        @JvmStatic
        fun buildMediaNotification(context: Context): Notification {
            val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else PendingIntent.FLAG_UPDATE_CURRENT
            val togglePi = PendingIntent.getBroadcast(
                context, 0, Intent(MEDIA_TOGGLE_ACTION).setPackage(context.packageName), piFlags
            )
            val openPi = PendingIntent.getActivity(
                context, 0,
                Intent(context, MainActivity::class.java).apply {
                    setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                }, piFlags
            )
            val playing = playbackPlaying
            val action = if (playing) {
                Notification.Action(R.drawable.ic_media_pause, "暂停", togglePi)
            } else {
                Notification.Action(R.drawable.ic_media_play, "播放", togglePi)
            }
            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(context, MEDIA_CHANNEL)
            } else {
                @Suppress("DEPRECATION") Notification.Builder(context)
            }
            builder.setSmallIcon(R.drawable.ic_media_note)
                .setContentTitle(playbackTitle)
                .setContentText(if (playing) "正在朗读" else "已暂停")
                .setContentIntent(openPi)
                .setOngoing(playing)
                .setOnlyAlertOnce(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .addAction(action)
            loadAppIconBitmap(context)?.let { builder.setLargeIcon(it) }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && playbackToken != null) {
                builder.setStyle(
                    Notification.MediaStyle()
                        .setMediaSession(playbackToken)
                        .setShowActionsInCompactView(0)
                )
            }
            return builder.build()
        }
    }

    // 手机端「不熄屏」开关：页面勾选后给 Activity 窗口加 FLAG_KEEP_SCREEN_ON，
    // 屏幕就不会因超时自动熄灭；按电源键仍可正常锁屏，关掉开关恢复系统默认。
    inner class ScreenBridge {
        @JavascriptInterface
        fun setKeepAwake(enabled: Boolean) {
            runOnUiThread {
                try {
                    val flag = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                    if (enabled) window.addFlags(flag) else window.clearFlags(flag)
                } catch (e: Exception) { /* ignore */ }
            }
        }
    }

    inner class MediaBridge {
        @JavascriptInterface
        fun update(mode: String, title: String) {
            runOnUiThread {
                val stopped = mode == "stop"
                mediaPlaying = mode == "play"
                mediaTitle = if (title.isBlank()) "本地阅读器" else title
                // 锁屏续读覆盖所有朗读方式：预合成音频走 WebView 的 <audio>，不经过系统 TTS，
                // 所以唤醒锁挂在页面共用的媒体状态上——开始/继续朗读时拿锁，暂停/停止时释放。
                if (mediaPlaying) acquireTtsWakeLock() else releaseTtsWakeLock()
                if (stopped) {
                    mediaSession?.isActive = false
                    abandonAudioFocus()
                    playbackPlaying = false
                    // 停掉前台服务（否则进程会一直被当成前台，白白占优先级）
                    try {
                        stopService(Intent(this@MainActivity, PlaybackForegroundService::class.java))
                    } catch (e: Exception) { /* ignore */ }
                    try {
                        NotificationManagerCompat.from(this@MainActivity).cancel(MEDIA_NOTIFICATION_ID)
                    } catch (e: Exception) { /* ignore */ }
                    return@runOnUiThread
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                ) {
                    try {
                        requestPermissions(
                            arrayOf(android.Manifest.permission.POST_NOTIFICATIONS),
                            REQ_POST_NOTIFICATIONS
                        )
                    } catch (e: Exception) { /* ignore */ }
                }
                syncMediaSession()
                postMediaNotification()
            }
        }
    }

    private fun initAndroidTts() {
        ttsGeneration += 1
        val generation = ttsGeneration
        capDone = false
        capRunning = false
        capStep = 0
        capHandled.clear()
        capFiles.clear()
        ttsState = "initializing"
        ttsReady = false
        ttsChinese = false
        ttsError = ""
        tts = TextToSpeech(this) { status ->
            if (generation != ttsGeneration) return@TextToSpeech
            if (status != TextToSpeech.SUCCESS) {
                ttsState = "error"
                ttsReady = false
                ttsError = when (status) {
                    TextToSpeech.ERROR_NOT_INSTALLED_YET -> "中文语音数据还在下载，请稍后再试"
                    TextToSpeech.ERROR_SERVICE -> "系统语音服务不可用，请检查系统文字转语音设置"
                    TextToSpeech.ERROR_NETWORK -> "系统语音需要联网下载语音数据"
                    else -> "系统语音初始化失败（$status）"
                }
                notifyJs("window.readerAndroidTtsError && window.readerAndroidTtsError(${JSONObject.quote(ttsError)})")
                return@TextToSpeech
            }
            ttsState = "success"
            ttsReady = true
            if (::tts.isInitialized) {
                // 中文离线语音包没装时朗读会直接失败，提前探测并让页面提示用户去装。
                val lang = tts.isLanguageAvailable(Locale.CHINA)
                ttsChinese = lang == TextToSpeech.LANG_AVAILABLE ||
                        lang == TextToSpeech.LANG_COUNTRY_AVAILABLE ||
                        lang == TextToSpeech.LANG_COUNTRY_VAR_AVAILABLE
                if (ttsChinese) tts.setLanguage(Locale.CHINA)
            }
            notifyJs("window.readerAndroidTtsReady && window.readerAndroidTtsReady()")
            // 页面在初始化完成前点了朗读：就绪后自动补播，避免无声。
            pendingSpeak?.let { action ->
                pendingSpeak = null
                runOnUiThread(action)
            }
        }
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}

            override fun onDone(utteranceId: String?) {
                notifyDone(utteranceId)
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                notifyDone(utteranceId)
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                notifyDone(utteranceId)
            }
        })
    }

    private fun notifyJs(js: String) {
        webView.post { webView.evaluateJavascript(js, null) }
    }

    private fun coverNotice(text: String) = runOnUiThread {
        android.widget.Toast.makeText(this, text, android.widget.Toast.LENGTH_SHORT).show()
    }

    // 只接受阅读器生成的 JPEG。由用户在系统选择器中指定输出位置。
    inner class CoverBridge {
        @JavascriptInterface
        fun saveJpeg(filename: String, base64: String) {
            if (base64.length !in 4..1048576 || !base64.startsWith("/9j/")) {
                coverNotice("封面图片无效")
                return
            }
            val bytes = try { android.util.Base64.decode(base64, android.util.Base64.DEFAULT) }
                catch (_: IllegalArgumentException) { coverNotice("封面图片无效"); return }
            runOnUiThread {
                if (pendingCover != null || webView.url?.substringBefore('#') != "file:///android_asset/reader/index.html") return@runOnUiThread
                pendingCover = bytes
                try {
                    startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "image/jpeg"
                        putExtra(Intent.EXTRA_TITLE, filename.substringAfterLast('/').removeSuffix(".jpg").take(90) + ".jpg")
                    }, 1002)
                } catch (_: Exception) {
                    pendingCover = null
                    coverNotice("无法打开封面保存窗口")
                }
            }
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 1002) {
            val bytes = pendingCover
            pendingCover = null
            val uri = data?.data
            if (resultCode != RESULT_OK || uri == null) return
            if (bytes == null) { coverNotice("请重新保存封面"); return }
            thread {
                try {
                    requireNotNull(contentResolver.openOutputStream(uri)).use { it.write(bytes) }
                    coverNotice("已保存封面")
                } catch (_: Exception) { coverNotice("封面保存失败") }
            }
            return
        }
        if (requestCode != 1001) return
        val callback = fileCallback ?: return
        fileCallback = null
        val files = linkedSetOf<Uri>()
        if (resultCode == RESULT_OK) {
            data?.data?.let { files.add(it) }
            data?.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { files.add(it) }
            }
        }
        callback.onReceiveValue(if (files.isEmpty()) null else files.toTypedArray())
    }

    @Suppress("MissingSuperCall", "DEPRECATION")
    override fun onBackPressed() {
        // 交给页面决定：阅读页/面板返回先回书架；页面返回 false（已在书架）时才弹退出确认。
        // evaluateJavascript 是异步的，用 ValueCallback 接结果，避免一律直接退出。
        webView.evaluateJavascript(
            "(function(){try{return window.readerHandleBack ? !!window.readerHandleBack() : false;}catch(e){return false;}})()",
            android.webkit.ValueCallback { result ->
                val handled = result == "true"
                if (!handled) runOnUiThread { confirmExit() }
            })
    }

    private fun confirmExit() {
        try {
            AlertDialog.Builder(this)
                .setTitle("退出阅读器")
                .setMessage("确定要退出阅读器吗？")
                .setNegativeButton("取消", null)
                .setPositiveButton("退出") { _, _ -> finish() }
                .show()
        } catch (e: Exception) { finish() }
    }

    override fun onPause() {
        super.onPause()
        webView.evaluateJavascript("window.readerRecordExit && window.readerRecordExit()", null)
    }

    override fun onResume() {
        super.onResume()
        webView.evaluateJavascript("window.readerDailyCheck && window.readerDailyCheck()", null)
    }

    override fun onDestroy() {
        releaseTtsWakeLock()
        abandonAudioFocus()
        try { stopService(Intent(this, PlaybackForegroundService::class.java)) } catch (e: Exception) { /* ignore */ }
        if (::tts.isInitialized) {
            tts.stop()
            tts.shutdown()
        }
        mediaReceiver?.let {
            try { unregisterReceiver(it) } catch (e: Exception) { /* ignore */ }
        }
        mediaSession?.let {
            it.isActive = false
            it.release()
        }
        try {
            NotificationManagerCompat.from(this).cancel(MEDIA_NOTIFICATION_ID)
        } catch (e: Exception) { /* ignore */ }
        webView.destroy()
        super.onDestroy()
    }

    private fun notifyDone(utteranceId: String?) {
        if (utteranceId.isNullOrBlank()) return
        // 能力检测用的合成回调：推进下一步，不要当成朗读完成送到 JS。
        if (utteranceId.startsWith("ttscap-")) {
            if (!capHandled.add(utteranceId)) return
            webView.post {
                capStep += 1
                runCapabilityStep()
            }
            return
        }
        if (utteranceId.startsWith("ttstest-")) {
            notifyJs("window.readerAndroidTestDone && window.readerAndroidTestDone()")
            return
        }
        val id = JSONObject.quote(utteranceId)
        notifyJs("window.readerTtsDone && window.readerTtsDone($id)")
    }

    // ---- 锁屏续读：朗读期间保持 CPU 运行 ----
    private fun acquireTtsWakeLock() {
        try {
            if (ttsWakeLock == null) {
                val pm = getSystemService(POWER_SERVICE) as PowerManager
                ttsWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "localreader:tts")
                // 非引用计数：重复 acquire 只刷新超时，长篇朗读可持续续锁，一次 release 即完全释放。
                ttsWakeLock?.setReferenceCounted(false)
            }
            val lock = ttsWakeLock ?: return
            // 12 小时兜底：即使 JS 没走到 stop 也不会永久持有；继续朗读时会重新 acquire 刷新。
            lock.acquire(12 * 60 * 60 * 1000L)
        } catch (e: Exception) { /* 拿不到唤醒锁不影响正常朗读 */ }
    }

    private fun releaseTtsWakeLock() {
        try {
            if (ttsWakeLock?.isHeld == true) ttsWakeLock?.release()
        } catch (e: Exception) { /* ignore */ }
    }

    // ---- 系统语音能力检测 ----
    // 光看 setSpeechRate/setPitch 调用不报错，判断不了引擎是否真的生效：
    // 让引擎实际合成四段短音频，比较时长（语速）与过零率（音调），客观得出是否可调。
    private fun startCapabilityCheck() {
        if (!ttsReady || !::tts.isInitialized) return
        if (capDone) { notifyCapabilities(); return }
        if (capRunning) return
        capRunning = true
        capStep = 0
        capHandled.clear()
        runCapabilityStep()
    }

    private fun runCapabilityStep() {
        if (!capRunning || !::tts.isInitialized || !ttsReady) return
        val specs = arrayOf(
            Triple("ttscap-rate-low", 0.5f, 1.0f),
            Triple("ttscap-rate-high", 2.0f, 1.0f),
            Triple("ttscap-pitch-low", 1.0f, 0.5f),
            Triple("ttscap-pitch-high", 1.0f, 2.0f)
        )
        if (capStep >= specs.size) { finishCapabilityCheck(false); return }
        val spec = specs[capStep]
        val file = File(cacheDir, spec.first + ".wav")
        try {
            if (file.exists()) file.delete()
            capFiles[spec.first] = file
            tts.setSpeechRate(spec.second)
            tts.setPitch(spec.third)
            val params = HashMap<String, String>()
            params[TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID] = spec.first
            @Suppress("DEPRECATION")
            val result = tts.synthesizeToFile("一二三，测试。", params, file.absolutePath)
            if (result != TextToSpeech.SUCCESS) {
                capMethod = "voice-metadata"
                fallbackCapabilities()
                finishCapabilityCheck(true)
            }
        } catch (e: Exception) {
            capMethod = "voice-metadata"
            fallbackCapabilities()
            finishCapabilityCheck(true)
        }
    }

    private fun fallbackCapabilities() {
        // 引擎连合成到文件都不支持时没有客观依据，保守保留可调，避免误把能调的灰掉。
        capRate = true
        capPitch = true
    }

    private fun finishCapabilityCheck(skipFiles: Boolean) {
        capRunning = false
        capDone = true
        if (!skipFiles) {
            val lowMs = audioDurationMs(capFiles["ttscap-rate-low"])
            val highMs = audioDurationMs(capFiles["ttscap-rate-high"])
            capRate = lowMs > 0 && highMs > 0 && lowMs.toDouble() / highMs > 1.2
            val zLow = zeroCrossingRate(capFiles["ttscap-pitch-low"])
            val zHigh = zeroCrossingRate(capFiles["ttscap-pitch-high"])
            capPitch = zLow > 0.0005 && zHigh > zLow * 1.15
            capMethod = "audio-compare"
        }
        capFiles.values.forEach { try { it.delete() } catch (e: Exception) {} }
        capFiles.clear()
        try { tts.setSpeechRate(1.0f); tts.setPitch(1.0f) } catch (e: Exception) {}
        notifyCapabilities()
    }

    private fun audioDurationMs(file: File?): Long {
        if (file == null || !file.exists()) return 0L
        return try {
            val mp = MediaPlayer()
            mp.setDataSource(file.absolutePath)
            mp.prepare()
            val duration = mp.duration.toLong()
            mp.release()
            duration
        } catch (e: Exception) { 0L }
    }

    private fun zeroCrossingRate(file: File?): Double {
        if (file == null || !file.exists()) return 0.0
        return try {
            val bytes = file.readBytes()
            if (bytes.size < 44) return 0.0
            var pos = 12
            var dataPos = -1
            var dataLen = 0
            while (pos + 8 <= bytes.size) {
                val id = String(bytes, pos, 4, Charsets.US_ASCII)
                val size = (bytes[pos + 4].toInt() and 0xFF) or
                        ((bytes[pos + 5].toInt() and 0xFF) shl 8) or
                        ((bytes[pos + 6].toInt() and 0xFF) shl 16) or
                        ((bytes[pos + 7].toInt() and 0xFF) shl 24)
                if (id == "data") { dataPos = pos + 8; dataLen = size; break }
                pos += 8 + size + (size and 1)
            }
            if (dataPos < 0) return 0.0
            val end = minOf(dataPos + dataLen, bytes.size - 1)
            var last = 0
            var crossings = 0
            var count = 0
            var i = dataPos
            while (i + 1 < end) {
                val raw = (bytes[i].toInt() and 0xFF) or ((bytes[i + 1].toInt() and 0xFF) shl 8)
                val sample = if (raw > 32767) raw - 65536 else raw
                val sign = if (sample > 200) 1 else if (sample < -200) -1 else 0
                if (sign != 0) {
                    if (last != 0 && sign != last) crossings++
                    last = sign
                    count++
                }
                i += 2
            }
            if (count > 0) crossings.toDouble() / count else 0.0
        } catch (e: Exception) { 0.0 }
    }

    private fun notifyCapabilities() {
        val o = JSONObject()
        o.put("rate", capRate)
        o.put("pitch", capPitch)
        o.put("checked", capDone)
        o.put("method", capMethod)
        notifyJs("window.readerTtsCapabilities && window.readerTtsCapabilities(${JSONObject.quote(o.toString())})")
    }

    inner class ThemeBridge {

        @JavascriptInterface
        fun setColors(panel: String, text: String) {
            runOnUiThread {
                try {
                    val color = Color.parseColor(panel.trim())
                    statusSpacer.setBackgroundColor(color)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        window.statusBarColor = color
                    }
                    val light = (Color.red(color) * 299 + Color.green(color) * 587 +
                            Color.blue(color) * 114) / 1000 > 150
                    @Suppress("DEPRECATION")
                    var flags = window.decorView.systemUiVisibility
                    @Suppress("DEPRECATION")
                    flags = if (light) {
                        flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                    } else {
                        flags and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv()
                    }
                    @Suppress("DEPRECATION")
                    window.decorView.systemUiVisibility = flags
                } catch (e: IllegalArgumentException) {
                    // CSS 变量异常时保持当前颜色
                }
            }
        }
    }

    inner class TtsBridge {

        // 通用设置的「重启应用」：定时拉起自己再结束当前进程，书架/进度/设置都在本地 storage，不会丢。
        @JavascriptInterface
        fun restartApp() {
            runOnUiThread {
                val launch = this@MainActivity.packageManager
                    .getLaunchIntentForPackage(this@MainActivity.packageName) ?: return@runOnUiThread
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                val pi = PendingIntent.getActivity(
                    this@MainActivity, 0x5A17, launch,
                    PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
                )
                val am = this@MainActivity.getSystemService(Context.ALARM_SERVICE) as android.app.AlarmManager
                am.setExact(android.app.AlarmManager.RTC, System.currentTimeMillis() + 400, pi)
                this@MainActivity.finish()
                android.os.Process.killProcess(android.os.Process.myPid())
            }
        }

        // 供页面判断系统语音是否真的可用；不可用时给出可操作的提示，而不是点了没反应。
        @JavascriptInterface
        fun status(): String {
            val o = JSONObject()
            o.put("ready", ttsReady)
            o.put("chinese", ttsChinese)
            o.put("state", ttsState)
            o.put("error", ttsError)
            o.put("rate", if (capDone) capRate else true)
            o.put("pitch", if (capDone) capPitch else true)
            o.put("capChecked", capDone)
            o.put("capMethod", capMethod)
            return o.toString()
        }

        // 页面就绪后调用：后台用实际合成音频检测语速/音调是否真的可调。
        @JavascriptInterface
        fun checkCapabilities() {
            runOnUiThread { startCapabilityCheck() }
        }

        @JavascriptInterface
        fun capabilities(): String {
            val o = JSONObject()
            o.put("rate", if (capDone) capRate else true)
            o.put("pitch", if (capDone) capPitch else true)
            o.put("checked", capDone)
            o.put("method", capMethod)
            return o.toString()
        }

        @JavascriptInterface
        fun retryInit() {
            runOnUiThread {
                pendingSpeak = null
                if (::tts.isInitialized) {
                    try {
                        tts.stop()
                        tts.shutdown()
                    } catch (e: Exception) {
                        // 旧实例可能已经失联，忽略后直接重建
                    }
                }
                initAndroidTts()
            }
        }

        @JavascriptInterface
        fun speak(text: String, id: String, voiceName: String, rate: Int, pitch: Int) {
            runOnUiThread {
                if (text.isBlank()) return@runOnUiThread
                val action = { speakNow(text, id, voiceName, rate, pitch) }
                // 初始化还没完成时先排队，就绪后自动补播，不要静默吞掉朗读。
                if (!::tts.isInitialized || ttsState == "initializing") {
                    pendingSpeak = action
                    return@runOnUiThread
                }
                if (ttsState == "error") {
                    notifyJs("window.readerAndroidTtsError && window.readerAndroidTtsError(${JSONObject.quote(ttsError)})")
                    return@runOnUiThread
                }
                action()
            }
        }

        private fun speakNow(text: String, id: String, voiceName: String, rate: Int, pitch: Int) {
            if (!::tts.isInitialized || !ttsReady) return
            acquireTtsWakeLock()
            if (voiceName.isNotBlank()) {
                val target = tts.voices?.find { it.name == voiceName }
                if (target != null) tts.setVoice(target)
            }
            tts.setSpeechRate(rate / 100f)
            tts.setPitch(pitch / 100f)
            val params = HashMap<String, String>()
            params[TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID] = id
            // 显式走 STREAM_MUSIC：车机/蓝牙按媒体流识别「正在播放的内容」，
            // 部分机型 TTS 默认流不一致会导致车机当成提示音、不显示媒体卡片。
            params[TextToSpeech.Engine.KEY_PARAM_STREAM] = AudioManager.STREAM_MUSIC.toString()
            @Suppress("DEPRECATION")
            tts.speak(text, TextToSpeech.QUEUE_FLUSH, params)
        }

        @JavascriptInterface
        fun pause() {
            runOnUiThread {
                if (::tts.isInitialized) tts.stop()
                releaseTtsWakeLock()
            }
        }

        @JavascriptInterface
        fun resume() {
            // JS 层会重新朗读当前段落
        }

        @JavascriptInterface
        fun stop() {
            runOnUiThread {
                pendingSpeak = null
                if (::tts.isInitialized) tts.stop()
                releaseTtsWakeLock()
            }
        }

        @JavascriptInterface
        fun listVoices(): String {
            val array = JSONArray()
            if (!::tts.isInitialized) return array.toString()
            tts.voices?.forEach { voice ->
                val item = JSONObject()
                item.put("id", voice.name)
                item.put("name", voice.name)
                array.put(item)
            }
            return array.toString()
        }

        // 当前 App 的 versionCode，供前端判断电脑上的 APK 是否更新。
        @JavascriptInterface
        fun appVersion(): Int {
            return try {
                @Suppress("DEPRECATION")
                packageManager.getPackageInfo(packageName, 0).versionCode
            } catch (e: Exception) {
                0
            }
        }

        // 一键更新：从电脑 8766 下载新版 APK 并拉起系统安装器。
        // 结果通过 window.readerApkUpdateResult(success, message) 回调给页面。
        @JavascriptInterface
        fun downloadAndInstallApk(url: String) {
            thread(start = true) {
                var ok = false
                var msg = ""
                try {
                    val conn = URL(url).openConnection() as HttpURLConnection
                    conn.connectTimeout = 10000
                    conn.readTimeout = 60000
                    conn.instanceFollowRedirects = true
                    conn.doInput = true
                    try {
                        val code = conn.responseCode
                        if (code !in 200..299) {
                            msg = "下载失败：HTTP $code"
                        } else {
                            val dir = File(cacheDir, "update")
                            if (!dir.exists()) dir.mkdirs()
                            val apk = File(dir, "Reader-new.apk")
                            // 下载进度回调给前端进度条。contentLength 为 -1（chunked）时只报已下载字节数。
                            val total = try { conn.contentLength.toLong() } catch (e: Exception) { -1L }
                            notifyJs("window.readerApkDownloadProgress && window.readerApkDownloadProgress(0, 0, $total)")
                            var downloaded = 0L
                            var lastPct = -1
                            conn.inputStream.use { input ->
                                FileOutputStream(apk).use { out ->
                                    val buf = ByteArray(64 * 1024)
                                    var n = input.read(buf)
                                    while (n >= 0) {
                                        out.write(buf, 0, n)
                                        downloaded += n
                                        val pct = if (total > 0) (downloaded * 100 / total).toInt() else -1
                                        if (pct != lastPct) {
                                            lastPct = pct
                                            notifyJs("window.readerApkDownloadProgress && window.readerApkDownloadProgress($pct, $downloaded, $total)")
                                        }
                                        n = input.read(buf)
                                    }
                                }
                            }
                            if (!apk.exists() || apk.length() < 100000) {
                                msg = "下载的文件不完整"
                            } else {
                                val uri = FileProvider.getUriForFile(
                                    this@MainActivity,
                                    "${packageName}.fileprovider",
                                    apk
                                )
                                val intent = Intent(Intent.ACTION_VIEW).apply {
                                    setDataAndType(uri, "application/vnd.android.package-archive")
                                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                }
                                runOnUiThread { startActivity(intent) }
                                ok = true
                                msg = "已下载新版，正在打开安装…"
                            }
                        }
                    } finally {
                        conn.disconnect()
                    }
                } catch (e: Exception) {
                    msg = "更新失败：" + (e.message ?: e.toString())
                }
                val success = ok
                val message = JSONObject.quote(msg)
                notifyJs("window.readerApkUpdateResult && window.readerApkUpdateResult($success, $message)")
            }
        }
    }
}
