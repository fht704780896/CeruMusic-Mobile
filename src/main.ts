import './shims/buffer'
import '@ionic/core/css/core.css'
import '@ionic/core/css/normalize.css'
import '@ionic/core/css/structure.css'
import './styles/main.css'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { defineCustomElement as defineIonApp } from '@ionic/core/components/ion-app.js'
import App from './App.vue'
import router from './router'
import * as pluginManager from './core/plugin/manager'
import * as playback from './core/playback/player'
import * as auth from './core/auth'
import * as downloads from './core/downloads'
import * as cloud from './core/cloud'
import * as updater from './core/updater'
import * as lyrics from './core/lyrics/cloud'
import { installLogCapture } from './core/logs'
import { applyVerboseLogs, restoreSettings } from './core/settings'
import { startAutoSyncScheduler } from './core/sync/autoSync'
import { cleanupLegacyPlatformSessions } from './core/native/legacyPlatformCleanup'

restoreSettings()
installLogCapture()
applyVerboseLogs()

if (import.meta.env.DEV) {
  ;(window as any).__ceruDebug = {
    ...pluginManager,
    player: playback,
    auth,
    downloads,
    cloud,
    updater,
    lyrics
  }
}

const app = createApp(App)
app.use(createPinia())
// Only the root <ion-app> shell is needed; defining the single custom element
// avoids registering every Ionic component from the monolithic @ionic/vue bundle.
defineIonApp()
app.use(router)
app.mount('#app')
startAutoSyncScheduler()
void cleanupLegacyPlatformSessions()
