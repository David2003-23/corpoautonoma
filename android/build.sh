#!/usr/bin/env bash
# Compila el APK de Inventario sin Gradle, usando las herramientas de Android de Ubuntu:
#   sudo apt-get install aapt apksigner zipalign dalvik-exchange android-sdk-platform-23 openjdk-17-jdk
# Uso: ./build.sh   → genera release/Inventario.apk (celular principal)
#                     y release/InventarioTrabajador.apk (celulares de los trabajadores)
set -euo pipefail
cd "$(dirname "$0")"

ANDROID_JAR=${ANDROID_JAR:-/usr/lib/android-sdk/platforms/android-23/android.jar}
KEYSTORE=inventario.keystore
KS_PASS=${KS_PASS:-inventario123}
WEB=../public/inventario

# build_apk <manifiesto> <carpeta res> <apk de salida>
build_apk() {
  local MANIFEST=$1 RES=$2 OUT=$3
  rm -rf build && mkdir -p build/gen build/obj build/assets/web build/m release
  # aapt necesita que el archivo se llame AndroidManifest.xml
  cp "$MANIFEST" build/m/AndroidManifest.xml
  MANIFEST=build/m/AndroidManifest.xml

  # 1. App web (misma que /inventario; la del trabajador abre worker.html)
  cp -r "$WEB"/index.html "$WEB"/worker.html "$WEB"/styles.css "$WEB"/app.js "$WEB"/worker.js "$WEB"/manifest.webmanifest "$WEB"/icons "$WEB"/vendor build/assets/web/

  # 2. Recursos → R.java
  aapt package -f -m -J build/gen -M "$MANIFEST" -S "$RES" -I "$ANDROID_JAR"

  # 3. Java → .class → classes.dex
  javac -nowarn -Xlint:-options -source 8 -target 8 -bootclasspath "$ANDROID_JAR" -d build/obj \
    $(find src build/gen -name '*.java')
  dalvik-exchange --dex --min-sdk-version=24 --output=build/classes.dex build/obj

  # 4. Empaquetar, alinear y firmar (misma llave para poder instalar actualizaciones encima)
  aapt package -f -M "$MANIFEST" -S "$RES" -A build/assets -I "$ANDROID_JAR" -F build/unsigned.apk
  (cd build && aapt add unsigned.apk classes.dex >/dev/null)
  zipalign -f 4 build/unsigned.apk build/aligned.apk
  apksigner sign --ks "$KEYSTORE" --ks-pass "pass:$KS_PASS" --out "$OUT" build/aligned.apk
  apksigner verify --print-certs "$OUT" | head -1
  rm -f "$OUT.idsig"
  ls -lh "$OUT"
}

if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -keystore "$KEYSTORE" -storetype PKCS12 -alias inventario -keyalg RSA -keysize 2048 \
    -validity 10000 -storepass "$KS_PASS" -keypass "$KS_PASS" -dname "CN=Inventario, O=Corpoautonoma, C=CO"
fi

build_apk AndroidManifest.xml res release/Inventario.apk
build_apk AndroidManifest-trabajador.xml res-trabajador release/InventarioTrabajador.apk
