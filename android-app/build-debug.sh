#!/bin/bash
# Rebuild the Sakina debug APK. Run from anywhere.
# Reads the egress proxy from $https_proxy at runtime; nothing secret is stored here.
set -e
cd "$(dirname "$0")/android"
export ANDROID_HOME="$HOME/Android" ANDROID_SDK_ROOT="$HOME/Android"
export JAVA_HOME="$HOME/jdk-17.0.21.1+2"
export JAVA_TOOL_OPTIONS="-Djava.net.preferIPv4Stack=true"
P=$(echo "$https_proxy" | sed -E 's#http://([^:]+):([^@]+)@([^:]+):([0-9]+)#\1 \2 \3 \4#')
set -- $P
export GRADLE_OPTS="-Djava.net.preferIPv4Stack=true -Dhttps.proxyHost=$3 -Dhttps.proxyPort=$4 -Dhttps.proxyUser=$1 -Dhttps.proxyPassword=$2 -Dhttp.proxyHost=$3 -Dhttp.proxyPort=$4 -Dhttp.proxyUser=$1 -Dhttp.proxyPassword=$2 -Dhttps.nonProxyHosts=localhost|127.0.0.1 -Dhttp.nonProxyHosts=localhost|127.0.0.1"
~/gradle-8.2.1/bin/gradle assembleDebug --console=plain \
  -DsystemProp.java.net.preferIPv4Stack=true \
  -DsystemProp.https.proxyHost="$3" -DsystemProp.https.proxyPort="$4" \
  -DsystemProp.https.proxyUser="$1" -DsystemProp.https.proxyPassword="$2" \
  -DsystemProp.http.proxyHost="$3" -DsystemProp.http.proxyPort="$4" \
  -DsystemProp.http.proxyUser="$1" -DsystemProp.http.proxyPassword="$2"
echo "APK: $(dirname "$0")/android/app/build/outputs/apk/debug/app-debug.apk"
