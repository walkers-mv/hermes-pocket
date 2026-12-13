#!/usr/bin/env bash
# Builds the test-only PushPoke helper APK without Gradle. Usage: build-pushpoke.sh <out-dir>
# Prints the APK path. Signed with a throwaway key generated in <out-dir> (never a release key).
set -euo pipefail
OUT=${1:?out dir}
HERE=$(cd "$(dirname "$0")" && pwd)
SDK=${ANDROID_HOME:-$HOME/toolchains/android-sdk}
BT=$SDK/build-tools/${SMOKE_BUILD_TOOLS:-36.0.0}
PLATFORM_JAR=$SDK/platforms/${SMOKE_PLATFORM:-android-36}/android.jar
JDK=${JAVA_HOME:-$HOME/toolchains/jdk17}
export PATH="$JDK/bin:$PATH"
mkdir -p "$OUT/classes" "$OUT/dex"
APK=$OUT/pushpoke.apk
if [ -f "$APK" ] && [ "$APK" -nt "$HERE/src/io/github/walkersmv/smoke/PushPoke.java" ] && [ "$APK" -nt "$HERE/AndroidManifest.xml" ]; then
  echo "$APK"; exit 0
fi
"$JDK/bin/javac" --release 8 -nowarn -Xlint:-options -classpath "$PLATFORM_JAR" \
  -d "$OUT/classes" "$HERE/src/io/github/walkersmv/smoke/PushPoke.java" >&2
"$BT/d8" --min-api 26 --lib "$PLATFORM_JAR" --output "$OUT/dex" "$OUT"/classes/io/github/walkersmv/smoke/*.class >&2
"$BT/aapt2" link -o "$OUT/unsigned.apk" -I "$PLATFORM_JAR" --manifest "$HERE/AndroidManifest.xml" >&2
(cd "$OUT/dex" && "$BT/aapt" add "$OUT/unsigned.apk" classes.dex >/dev/null)
"$BT/zipalign" -f 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"
KS=$OUT/throwaway.jks
[ -f "$KS" ] || "$JDK/bin/keytool" -genkeypair -keystore "$KS" -storepass smokesmoke -keypass smokesmoke \
  -alias smoke -keyalg RSA -keysize 2048 -validity 3650 -dname "CN=smoke-apk test helper" >/dev/null 2>&1
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:smokesmoke --key-pass pass:smokesmoke --out "$APK" "$OUT/aligned.apk" >&2
echo "$APK"
