#!/usr/bin/env bash
# Checks an update on a clean emulator: pair the old build, install the new one over it, keep going.
#
#   e2e/run.sh <new.apk> <old.apk> <output folder>
#
# Run `npm ci && npm run build:web` in the repository root first. Needs KVM, openssl, a JDK and an
# Android SDK with `emulator`, `platform-tools`, `build-tools;37.0.0` and the image below.
# Both APKs get the same throwaway signature here. The real key never leaves the signing job.
set -euo pipefail
umask 077

new=$(realpath "${1:?new APK}")
old=$(realpath "${2:?old APK}")
mkdir -p "${3:?output folder}"
out=$(realpath "$3")
root=$(cd "$(dirname "$0")/../../.." && pwd)
image='system-images;android-36;google_apis;x86_64'
address=10.0.2.2 # The emulator's name for this machine.
work=$(mktemp -d)
export ANDROID_AVD_HOME="$work/avd" ANDROID_SERIAL=emulator-5554
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
mkdir -p "$ANDROID_AVD_HOME"

finish() {
    adb emu kill >/dev/null 2>&1 || true
    for job in $(jobs -p); do kill "$job" 2>/dev/null || true; done
    wait || true
    rm -rf "$work"
}
trap finish EXIT

waitfor() { # <what> <seconds> <command...>
    local what=$1 left=$2
    shift 2
    until "$@" >/dev/null 2>&1; do
        ((left-- > 0)) || { echo "Timed out: $what" >&2; return 1; }
        sleep 1
    done
}

echo '— Sign both builds with one throwaway key'
keytool -genkeypair -storetype PKCS12 -keystore "$work/test.p12" -storepass throwaway -alias test \
    -keyalg RSA -keysize 2048 -validity 7 -dname 'CN=Tars phone test' 2>/dev/null
for build in old new; do
    "$ANDROID_HOME/build-tools/37.0.0/apksigner" sign --ks "$work/test.p12" --ks-pass pass:throwaway \
        --out "$work/$build.apk" "${!build}"
done

echo '— Start the private host'
"$root/tests/companion/phone-certs.sh" "$work/certs" "$address"
(cd "$root" && exec node --import tsx tests/companion/phone-host.ts "$work/certs" "$address") \
    >"$out/host.log" 2>&1 &
waitfor 'the private host' 60 grep -q 'Phone host ready' "$out/host.log"

echo '— Start the phone'
avdmanager --silent create avd --name tars --package "$image" --device pixel_6 </dev/null >/dev/null
# `none` gives the microphone silence. -no-audio would remove it.
QEMU_AUDIO_DRV=none emulator -avd tars -port 5554 -no-window -no-boot-anim -no-snapshot -no-metrics \
    -gpu swiftshader_indirect -memory 3072 -cores 2 >"$out/emulator.log" 2>&1 &
waitfor 'the emulator' 120 adb shell true
booted() { [[ "$(adb shell getprop sys.boot_completed | tr -d '\r')" == 1 ]]; }
waitfor 'Android' 300 booted
waitfor 'the package manager' 60 adb shell pm path android

echo '— Trust the test authority, in memory only'
hash=$(openssl x509 -in "$work/certs/ca.pem" -noout -subject_hash_old)
adb root >/dev/null
waitfor 'adb as root' 30 bash -c '[[ "$(adb shell id -u | tr -d "\r")" == 0 ]]'
adb push "$work/certs/ca.pem" "/data/local/tmp/$hash.0" >/dev/null
adb shell "set -e
    store=/system/etc/security/cacerts
    mkdir /data/local/tmp/store
    cp \$store/* /data/local/tmp/$hash.0 /data/local/tmp/store/
    mount -t tmpfs tmpfs \$store
    cp /data/local/tmp/store/* \$store/
    chown -R root:root \$store
    chmod 755 \$store
    chmod 644 \$store/*
    chcon -R u:object_r:system_file:s0 \$store
    rm -r /data/local/tmp/store /data/local/tmp/$hash.0
    # Since Android 14 apps read the store from a module, each in its own mount namespace.
    # Apps inherit it from the process that starts them.
    for zygote in \$(pidof zygote64 zygote); do
        nsenter --mount=/proc/\$zygote/ns/mnt -- \
            mount --bind \$store /apex/com.android.conscrypt/cacerts
    done"

adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell settings put secure show_ime_with_hard_keyboard 1
adb shell svc power stayon true
adb shell wm dismiss-keyguard
{
    adb shell getprop ro.build.fingerprint
    adb shell dumpsys webviewupdate | grep -i 'current webview' || true
    adb shell pm list features | grep microphone || true
} >"$out/phone.txt"
cat "$out/phone.txt"
adb logcat -v time '*:I' >"$out/logcat.txt" 2>/dev/null &

echo '— Update a paired phone'
python3 -I "$root/apps/mobile/e2e/android.py" "$work/new.apk" "$out" --from "$work/old.apk"
