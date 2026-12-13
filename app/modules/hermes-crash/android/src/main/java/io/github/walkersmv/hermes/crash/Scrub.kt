package io.github.walkersmv.hermes.crash

import java.util.regex.Pattern

/**
 * Removes anything token-like from crash text. Same rules and order as
 * app/src/lib/crash/scrub.ts and bridge crash.py; all three run
 * modules/hermes-crash/fixtures/scrub.json.
 *
 * ICU-safe on purpose (Android's regex engine is ICU, the JVM's isn't: the
 * 1.4.0 push crash was a bare `}` that only ICU rejects). No literal braces
 * appear here; the only `{` is the `{24,}` quantifier, which both engines accept.
 */
object Scrub {
  private val RULES: List<Pair<Pattern, String>> = listOf(
    Pattern.compile("\\b(bearer)\\s+[^\\s\"',;]+", Pattern.CASE_INSENSITIVE) to "$1 [redacted]",
    Pattern.compile(
      "\\b(access_token|refresh_token|api_key|apikey|token|secret|password|passwd|signature|sig|authorization)" +
        "(\\s*[=:]\\s*)(?!bearer\\b)[^\\s&\"',;]+",
      Pattern.CASE_INSENSITIVE,
    ) to "$1$2[redacted]",
    Pattern.compile("/(a|c|u)/[^/\\s?#\"')]+") to "/$1/[redacted]",
    Pattern.compile("(://[^\\s?#\"']*)([?#])[^\\s\"']*") to "$1$2[redacted]",
    Pattern.compile("\\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\\b") to "[redacted]",
  )

  fun scrub(text: String): String {
    var out = text
    for ((rx, rep) in RULES) out = rx.matcher(out).replaceAll(rep)
    return out
  }
}
