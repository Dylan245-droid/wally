#!/bin/sh
# Installed as a root-owned forced SSH command; accepts only a main commit SHA.
set -eu
umask 077
export PATH=/home/genese_estivale/.cargo/bin:/usr/local/bin:/usr/bin:/bin
requested=${SSH_ORIGINAL_COMMAND:-}
case "$requested" in *[!0-9a-f]*|'') echo 'Invalid revision' >&2; exit 1;; esac
[ "${#requested}" -eq 40 ] || { echo 'Invalid revision length' >&2; exit 1; }
base=/home/genese_estivale/apps/wally-auto-deploy
repo="$base/repository.git"
binary=/home/genese_estivale/apps/wally/server/target/release/wally-server
mkdir -p "$base"
exec 9>"$base/deploy.lock"
flock -x 9
if [ ! -d "$repo" ]; then git init --bare -q "$repo"; fi
git -C "$repo" fetch -q --depth=1 https://github.com/Dylan245-droid/wally.git +refs/heads/main:refs/remotes/origin/main
head=$(git -C "$repo" rev-parse refs/remotes/origin/main)
[ "$requested" = "$head" ] || { echo 'Refusing an outdated revision' >&2; exit 1; }
tree=$(git -C "$repo" rev-parse "$requested:server")
if [ -f "$base/deployed-tree" ] && [ "$(cat "$base/deployed-tree")" = "$tree" ]; then
  echo "Relay sources unchanged; no restart needed."
  exit 0
fi
work=$(mktemp -d "$base/build.XXXXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM
git -C "$repo" archive "$requested" server | tar -x -C "$work"
export CARGO_TARGET_DIR="$base/cargo-target"
cargo test --locked --manifest-path "$work/server/Cargo.toml"
cargo build --locked --release --manifest-path "$work/server/Cargo.toml"
current=$(git ls-remote https://github.com/Dylan245-droid/wally.git refs/heads/main | cut -f1)
[ "$requested" = "$current" ] || { echo 'Main changed during build; refusing stale deployment' >&2; exit 1; }
cp -p "$binary" "$base/previous-binary"
cp "$CARGO_TARGET_DIR/release/wally-server" "$binary.next"
chmod 755 "$binary.next"
mv -f "$binary.next" "$binary"
healthy() {
  systemctl is-active --quiet "$1" && ss -H -lun | awk '{print $4}' | grep -Eq ":$2$"
}
rollback() {
  echo 'Relay health check failed; restoring previous binary.' >&2
  cp -p "$base/previous-binary" "$binary.rollback"
  mv -f "$binary.rollback" "$binary"
  sudo -n /usr/bin/systemctl restart wally-relay2 || true
  sudo -n /usr/bin/systemctl restart wally-relay || true
  exit 1
}
sudo -n /usr/bin/systemctl restart wally-relay2 || rollback
sleep 3
healthy wally-relay2 4444 || rollback
sudo -n /usr/bin/systemctl restart wally-relay || rollback
sleep 3
healthy wally-relay 443 || rollback
healthy wally-relay2 4444 || rollback
printf '%s\n' "$tree" > "$base/deployed-tree.next"
mv -f "$base/deployed-tree.next" "$base/deployed-tree"
printf '%s\n' "$requested" > "$base/deployed-revision"
echo "Relay deployment complete: $requested"
