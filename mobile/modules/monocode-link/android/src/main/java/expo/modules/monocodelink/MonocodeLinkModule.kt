package expo.modules.monocodelink

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel

class MonocodeLinkModule : Module() {
  companion object { init { System.loadLibrary("monocode_mobile_link") } }
  private external fun nativeCall(input: String): String
  private val ioScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
  override fun definition() = ModuleDefinition {
    Name("MonocodeLink")
    AsyncFunction("execute") { input: String -> nativeCall(input) }.runOnQueue(ioScope)
    OnDestroy { ioScope.cancel() }
  }
}
