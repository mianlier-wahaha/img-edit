#!/bin/bash
# 打包「图改匠.app」——图改匠的 macOS 原生壳（SwiftUI + WKWebView + 自动拉起本地 Python 后端）
#
# 档位（默认静默，不抢前台、不杀用户正在用的实例；遵循长期规则）：
#   ./macos/scripts/make_app.sh                     编译 → 签名 → 组装 release 产物（不 pkill / 不 open）
#   ./macos/scripts/make_app.sh --restart-background 额外：pkill 旧实例 + open -g（启动但不抢焦点）
#   ./macos/scripts/make_app.sh --open              额外：pkill 旧实例 + open（前台打开，仅用户明确要求时）
#   ./macos/scripts/make_app.sh --no-install        只出 release 产物，不装 /Applications
#   ./macos/scripts/make_app.sh --icon              重新生成图标（默认复用已有 icns）
set -e
cd "$(dirname "$0")/../.."
ROOT="$(pwd)"           # 项目根（python 后端所在）
MACOS="$ROOT/macos"

APP_NAME="图改匠"
EXEC_NAME="ImgEdit"
BUNDLE_ID="com.yin.imgedit"
VERSION="0.3.0"
BUILD_DIR="$MACOS/build"
APP="$BUILD_DIR/$APP_NAME.app"
ICNS="$MACOS/scripts/AppIcon.icns"

MODE="silent"
for a in "$@"; do
  case "$a" in
    --restart-background) MODE="background" ;;
    --open)               MODE="open" ;;
    --no-install)         MODE="no-install" ;;
    --icon)               REGEN_ICON=1 ;;
  esac
done

if [ "$MODE" = "background" ] || [ "$MODE" = "open" ]; then
  pkill -x "$EXEC_NAME" 2>/dev/null || true
fi

# —— SDK 兼容性规避（与 pdf-seal 相同：CLT 27 SDK 缺 SwiftUIMacros 宏插件） ——
CUR_SDK=$(xcrun --show-sdk-path 2>/dev/null || true)
SUI_IF="$CUR_SDK/System/Library/Frameworks/SwiftUICore.framework/Modules/SwiftUICore.swiftmodule/arm64e-apple-macos.swiftinterface"
if [ -f "$SUI_IF" ] && grep -q "StateMacro" "$SUI_IF" \
   && ! ls /Library/Developer/CommandLineTools/usr/lib/swift/host/plugins/ 2>/dev/null | grep -qi swiftuimacros \
   && [ -d "/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk" ]; then
  export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
  echo "==> 改用 MacOSX26.5.sdk"
fi

echo "==> Release 编译（swift build）"
cd "$MACOS"
swift build -c release --disable-sandbox
cd "$ROOT"

echo "==> 生成图标"
if [ -n "$REGEN_ICON" ] || [ ! -f "$ICNS" ]; then
  "$ROOT/.venv/bin/python" "$MACOS/scripts/gen_icon.py"
  ICONSET="$MACOS/scripts/AppIcon.iconset"
  /bin/rm -rf "$ICONSET"; mkdir -p "$ICONSET"
  for s in 16 32 64 128 256 512 1024; do
    sips -z $s $s "$MACOS/scripts/AppIcon_1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
    if [ $s -le 512 ]; then
      s2=$((s*2))
      sips -z $s2 $s2 "$MACOS/scripts/AppIcon_1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
    fi
  done
  iconutil -c icns "$ICONSET" -o "$ICNS"
else
  echo "    复用已有 $ICNS（--icon 可强制重建）"
fi

echo "==> 组装 bundle"
/bin/rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$MACOS/.build/release/$EXEC_NAME" "$APP/Contents/MacOS/$EXEC_NAME"
cp "$ICNS" "$APP/Contents/Resources/AppIcon.icns"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key><string>$EXEC_NAME</string>
    <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
    <key>CFBundleLocalizations</key>
    <array>
        <string>zh_CN</string>
        <string>zh-Hans</string>
        <string>en</string>
    </array>
    <key>CFBundleName</key><string>$APP_NAME</string>
    <key>CFBundleDisplayName</key><string>$APP_NAME</string>
    <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
    <key>CFBundleVersion</key><string>$VERSION</string>
    <key>CFBundleShortVersionString</key><string>$VERSION</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleIconFile</key><string>AppIcon</string>
    <key>LSMinimumSystemVersion</key><string>13.0</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsLocalNetworking</key><true/>
    </dict>
    <key>NSPrincipalClass</key><string>NSApplication</string>
    <key>LSApplicationCategoryType</key><string>public.app-category.graphics-design</string>
    <key>NSHumanReadableCopyright</key><string>本地运行，不联网、不积分</string>
</dict>
</plist>
PLIST

echo "==> Ad-hoc 签名"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP" && echo "    签名校验通过"

echo "==> 生成 release 产物（app / zip / dmg）"
mkdir -p "$MACOS/release"
DMG_DIR="$MACOS/release/$APP_NAME-dmg"
/bin/rm -rf "$MACOS/release/$APP_NAME.app" "$MACOS/release/$APP_NAME.zip" "$MACOS/release/$APP_NAME.dmg" "$DMG_DIR"
cp -R "$APP" "$MACOS/release/$APP_NAME.app"
( cd "$MACOS/release" && ditto -c -k --keepParent "$APP_NAME.app" "$APP_NAME.zip" )
mkdir "$DMG_DIR"
cp -R "$APP" "$DMG_DIR/"
ln -s /Applications "$DMG_DIR/Applications"
hdiutil create -volname "$APP_NAME" -srcfolder "$DMG_DIR" -ov -format UDZO "$MACOS/release/$APP_NAME.dmg" >/dev/null
/bin/rm -rf "$DMG_DIR"

echo "完成: $APP"
echo "release 产物: macos/release/$APP_NAME.app | $APP_NAME.zip | $APP_NAME.dmg"

if [ "$MODE" = "no-install" ]; then
  echo "==> --no-install：跳过安装"
  exit 0
fi

echo "==> 静默安装到 /Applications（不 pkill、不 open）"
/bin/rm -rf "/Applications/$APP_NAME.app"
cp -R "$MACOS/release/$APP_NAME.app" "/Applications/$APP_NAME.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "/Applications/$APP_NAME.app"

case "$MODE" in
  background) echo "==> 后台重启（open -g，不抢焦点）"; open -g "/Applications/$APP_NAME.app" ;;
  open)       echo "==> 前台打开"; open "/Applications/$APP_NAME.app" ;;
  *)          echo "==> 静默完成（未启动 App）" ;;
esac
