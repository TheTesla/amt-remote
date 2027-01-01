#!/bin/sh
# Builds dist/AMT-Fernsteuerung-VERSION-x86_64.AppImage. Needs Rust with the musl target, musl-gcc, perl and make.
set -eu
cd "$(dirname "$0")/.."
target=x86_64-unknown-linux-musl
version=$(sed -n 's/^version = "\(.*\)"/\1/p' rust/Cargo.toml | head -1)
name=AMT-Fernsteuerung-$version-x86_64.AppImage
tools=rust/target/appimage
app=$tools/AppDir

fetch() { # file, checksum, address
    mkdir -p "$tools"
    [ -f "$tools/$1" ] || curl -sfL -o "$tools/$1" "$3"
    echo "$2  $tools/$1" | sha256sum -c --quiet
}
fetch appimagetool ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0 \
    https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage
fetch runtime 2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d \
    https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
chmod +x "$tools/appimagetool"

(cd rust && cargo build --release --locked --target "$target" --features static)

mkdir -p dist
install -D -m 755 "rust/target/$target/release/amt-remote" "$app/usr/bin/amt-remote"
install -D -m 755 packaging/AppRun "$app/AppRun"
install -D -m 644 packaging/amt-remote.desktop "$app/usr/share/applications/amt-remote.desktop"
install -D -m 644 public/icon.svg "$app/usr/share/icons/hicolor/scalable/apps/amt-remote.svg"
install -D -m 644 LICENSE "$app/usr/share/doc/amt-remote/LICENSE"
python3 packaging/licenses.py "$target" > "$app/usr/share/doc/amt-remote/THIRD-PARTY.txt"
cp packaging/amt-remote.desktop public/icon.svg "$app/"
mv "$app/icon.svg" "$app/amt-remote.svg"

ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$tools/appimagetool" --no-appstream --runtime-file "$tools/runtime" "$app" "dist/$name"
(cd dist && sha256sum "$name" > "$name.sha256")
echo "Fertig: dist/$name"
