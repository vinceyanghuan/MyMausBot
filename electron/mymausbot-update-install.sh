#!/bin/bash
set -euo pipefail
umask 077

pid=$1
target=$2
stage=$3
parentIdentity=$4
targetIdentity=$5
stageIdentity=$6
candidateIdentity=$7
codeDirectoryHash=$8
quarantine=$9
parent=${target%/*}
candidate="$stage/unpacked/MyMausBot.app"
rollback="$parent/.mymausbot-rollback-$EUID"
backup="$rollback/MyMausBot.app"
marker="$stage/quit-confirmed"
confirmation="$candidateIdentity $codeDirectoryHash"

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

identity() {
  /usr/bin/stat -f '%d:%i' "$1"
}

matches_directory() {
  [[ -d "$1" && ! -L "$1" && "$(identity "$1")" == "$2" ]]
}

atomic_swap() {
  /usr/bin/osascript -l JavaScript -e '
    ObjC.import("Foundation");
    ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
    function run([left, right]) {
      const volume = $.NSURL.fileURLWithPath(left);
      const value = Ref();
      for (const key of [$.NSURLVolumeIsLocalKey, $.NSURLVolumeSupportsSwapRenamingKey]) {
        if (!volume.getResourceValueForKeyError(value, key, null) || ObjC.unwrap(value[0]) !== true) {
          throw Error("The install volume does not support local atomic app replacement.");
        }
      }
      // RENAME_SWAP from renamex_np(2).
      if (right && $.renamex_np(left, right, 2) !== 0) {
        throw Error("macOS refused to exchange the app bundles.");
      }
    }' "$@"
}

[[ "$pid" =~ ^[1-9][0-9]+$ && "$EUID" != 0 ]] || fail "Invalid MyMausBot installer process."
[[ "$codeDirectoryHash" =~ ^[0-9a-f]{64}$ ]] || fail "Invalid MyMausBot CodeDirectory digest."
[[ "$target" == "$parent/MyMausBot.app" && "${stage%/*}" == "$parent" &&
   "${stage##*/}" == .mymausbot-update-* ]] || fail "Invalid MyMausBot installer paths."
matches_directory "$parent" "$parentIdentity" && matches_directory "$stage" "$stageIdentity" ||
  fail "MyMausBot installer directory changed."
[[ ! -e "$rollback" && ! -L "$rollback" ]] ||
  fail "MyMausBot already has a retained rollback. See mymausbot-install.log."
atomic_swap "$parent"

printf 'ready\n' >&4
exec 4>&-
deadline=$((SECONDS + 120))
while kill -0 "$pid" 2>/dev/null || /bin/ps -p "$pid" -o pid= >/dev/null 2>&1; do
  [[ $SECONDS -lt $deadline ]] || fail "MyMausBot did not quit in time. The app was left in place."
  /bin/sleep 0.2
done

if [[ ! -f "$marker" || -L "$marker" ]]; then
  if matches_directory "$stage" "$stageIdentity"; then /bin/rm -rf -- "$stage"; fi
  fail "MyMausBot quit was not confirmed."
fi

verify_bundle() {
  /usr/bin/codesign --verify --deep --strict '-R=identifier "local.sean.openmausbot.egolite"' "$1"
}

app_running() {
  local commands launched
  commands=$(/bin/ps -axww -o comm=) || return 0
  if /usr/bin/grep -Fqx "$target/Contents/MacOS/MyMausBot" <<<"$commands"; then return 0; fi
  launched=$(/usr/bin/osascript -l JavaScript -e '
    ObjC.import("AppKit");
    function run([target]) {
      const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("local.sean.openmausbot.egolite");
      for (let i = 0; i < apps.count; i++) {
        const path = ObjC.unwrap(apps.objectAtIndex(i).bundleURL.path);
        if (path === target || (typeof path === "string" && path.includes("/AppTranslocation/"))) return "yes";
      }
      return "no";
    }' "$target") || return 0
  [[ "$launched" != no ]]
}

rollbackCreated=false
finish_install() {
  if "$rollbackCreated" && matches_directory "$target" "$candidateIdentity" && matches_directory "$backup" "$targetIdentity"; then
    if ! app_running; then atomic_swap "$target" "$backup" || true; fi
  fi
  if matches_directory "$target" "$targetIdentity"; then
    if "$rollbackCreated"; then /bin/rm -rf -- "$rollback"; fi
    printf 'Previous MyMausBot.app is in place.\n' >&2
    if verify_bundle "$target"; then /usr/bin/open -a "$target" || true; fi
  else
    printf 'Could not restore MyMausBot.app. Rollback path is %s\n' "$backup" >&2
    if "$rollbackCreated" && matches_directory "$target" "$candidateIdentity" && matches_directory "$backup" "$targetIdentity"; then
      : > "$rollback/deferred"
    fi
  fi
  if matches_directory "$stage" "$stageIdentity"; then /bin/rm -rf -- "$stage"; fi
}

trap finish_install EXIT
trap 'exit 1' HUP INT TERM
[[ ! -s "$marker" ]] || fail "MyMausBot shutdown was incomplete. Reopening the previous app."
cd -P "$parent"
[[ "$PWD" == "$parent" && -w "$parent" ]] && matches_directory "$parent" "$parentIdentity" &&
  matches_directory "$stage" "$stageIdentity" && matches_directory "$target" "$targetIdentity" &&
  matches_directory "$candidate" "$candidateIdentity" || fail "MyMausBot paths changed before replacement."
! app_running || fail "MyMausBot was reopened before replacement."
verify_bundle "$candidate"
details=$(/usr/bin/codesign -d --verbose=4 "$candidate" 2>&1)
/usr/bin/grep -Fqx "CandidateCDHashFull sha256=$codeDirectoryHash" <<<"$details" ||
  fail "Staged MyMausBot no longer matches the verified CodeDirectory."
[[ -n "$quarantine" && "$(/usr/bin/xattr -p com.apple.quarantine "$candidate")" == "$quarantine" ]] ||
  fail "Staged MyMausBot quarantine changed."

/bin/mkdir -m 700 "$rollback"
rollbackCreated=true
printf '%s\n' "$confirmation" > "$rollback/pending"
/bin/mv -hn "$candidate" "$backup"
matches_directory "$backup" "$candidateIdentity" || fail "Could not place the staged MyMausBot.app."
atomic_swap "$target" "$backup"
matches_directory "$target" "$candidateIdentity" && matches_directory "$backup" "$targetIdentity" ||
  fail "MyMausBot app identity changed during replacement."

/usr/bin/open -a "$target" || fail "macOS refused to open the MyMausBot update. Restoring the previous app."
deadline=$((SECONDS + 75))
while [[ ! -f "$rollback/booted" || -L "$rollback/booted" || "$(<"$rollback/booted")" != "$confirmation" ]]; do
  [[ $SECONDS -lt $deadline ]] || fail "The MyMausBot update did not confirm startup."
  /bin/sleep 0.2
done
trap - EXIT
/bin/rm -rf -- "$rollback"
/bin/rm -rf -- "$stage"
