package io.github.walkersmv.hermes.crash

import android.app.Application
import android.content.Context
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/**
 * Autolinked (expo-modules-autolinking picks up *Package.kt files that import
 * expo.modules.core.interfaces.Package). Its listener runs in
 * MainApplication.onCreate, before React Native or any service starts.
 */
class HermesCrashPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
    listOf(object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        CrashHandler.install(application)
      }
    })
}
