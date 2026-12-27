#!/usr/bin/env bash
set -euo pipefail

mode="$1"
deploy="$2"
transaction="$3"
stage="$deploy/$transaction"
backup="$stage/previous"

restore() {
  local file name
  [[ -d "$backup" ]] || return 0
  for file in "$backup"/original/*; do
    [[ -f "$file" ]] || continue
    name="$(basename "$file")"
    # Keep a recoverable copy even if the rollback connection is interrupted.
    rm -f -- "$backup/recover"
    ln -- "$file" "$backup/recover"
    mv -fT -- "$backup/recover" "$deploy/$name"
  done
  for file in "$backup"/absent/*; do
    [[ -f "$file" ]] || continue
    rm -f -- "$deploy/$(basename "$file")"
  done
}

case "$mode" in
  rollback) restore; exit ;;
  discard)
    [[ "$transaction" =~ ^\.zen-release-[a-zA-Z0-9.-]+$ ]]
    rm -rf -- "$stage"
    exit
    ;;
  payload|feed) ;;
  *) exit 2 ;;
esac

shift 3
mkdir -p -- "$backup/original" "$backup/absent"
trap 'exit 1' HUP INT TERM
trap 'status=$?; if (( status )); then restore; fi' EXIT

for name in "$@"; do
  [[ "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9._\ +\(\)-]*$ ]]
  candidate="$stage/$mode/$name"
  public="$deploy/$name"
  [[ -f "$candidate" && ! -L "$candidate" ]]
  if [[ -e "$public" || -L "$public" ]]; then
    [[ -f "$public" && ! -L "$public" ]]
    if [[ ! -e "$backup/original/$name" && ! -e "$backup/absent/$name" ]]; then
      ln -- "$public" "$backup/original/$name"
    fi
  else
    touch -- "$backup/absent/$name"
  fi
  mv -fT -- "$candidate" "$public"
done
