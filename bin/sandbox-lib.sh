# Sourced by bin/sandboxed.sh and bin/sandboxed-claude.sh (never run).
#
# Seatbelt rules (subpath, literal, regex) match the path the kernel sees: no `//`, no `.` or `..`, no trailing `/`. A path put into
# the profile as the owner typed it (`WORKER_HOME_DIR=~/.jarvis/worker-home/`, `DATABASE_PATH=./data/bot.db`) would silently never match, and the
# rule that was meant to deny would be a no-op. So every path that goes into the profile, and every path the wrappers compare with one,
# goes through `canon` first.
#
#   canon <absolute path>   prints the normalized path: `//` collapsed, `.` and `..` resolved, trailing `/` stripped, and the symlinks of
#                           the PARENT resolved (`cd -P`) when it exists. The last component is never followed: a symlink there stays visible
#                           to the caller's `[ -L ]` (which, given `link/`, would follow it). Returns 1 for a path that is not absolute
#                           or has a newline in it.
canon() {
  local p=$1 seg out="" parent real base
  local -a segs stack=()
  case "$p" in /*) ;; *) return 1 ;; esac
  case "$p" in *$'\n'*) return 1 ;; esac
  IFS=/ read -r -a segs <<<"$p"
  for seg in ${segs[@]+"${segs[@]}"}; do
    case "$seg" in
      "" | ".") ;;
      "..") [ "${#stack[@]}" -gt 0 ] && unset "stack[$((${#stack[@]} - 1))]" ;;
      *) stack+=("$seg") ;;
    esac
  done
  for seg in ${stack[@]+"${stack[@]}"}; do out="$out/$seg"; done
  [ -n "$out" ] || out=/
  if [ "$out" != / ]; then
    parent=$(dirname "$out")
    base=$(basename "$out")
    if real=$(cd -P "$parent" 2>/dev/null && pwd -P); then
      if [ "$real" = / ]; then out="/$base"; else out="$real/$base"; fi
    fi
  fi
  printf '%s' "$out"
}
