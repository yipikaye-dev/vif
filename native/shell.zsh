# Re-sourcing may select another daemon. The descriptor belongs to this shell.
if [[ -n ${_VIF_PID-} && ${_VIF_FD-} == <10-> && -S /dev/fd/$_VIF_FD ]]; then
  exec {_VIF_FD}>&-
fi
typeset -g +x _VIF_FD='' _VIF_PID=''

# Keep the whole reply private until it is complete. A stale connection can
# then be retried without printing a prefix twice. Only read-only ops use this.
function _vif_exchange {
  emulate -L zsh
  setopt localtraps nomultibyte
  trap '' PIPE
  local fd=${_VIF_FD-} REPLY held header chunk data part
  local -i want
  _VIF_FD=''
  {
    if [[ -z $fd ]]; then
      [[ -O $_VIF_SOCKET && -S $_VIF_SOCKET && ! -L $_VIF_SOCKET &&
         -O ${_VIF_SOCKET:h} && ! -L ${_VIF_SOCKET:h} ]] || return 1
      zsocket "$_VIF_SOCKET" 2>/dev/null || return 1
      fd=$REPLY
      # A raw zsocket descriptor is inherited by unrelated execs. On systems
      # without /dev/fd socket duplication, use a fresh socket per call.
      if [[ ${VIF_ZSH_RECONNECT-} != 1 ]] &&
         sysopen -rw -o cloexec -u held "/dev/fd/$fd" 2>/dev/null; then
        exec {fd}>&-
        fd=$held
      fi
    else
      held=$fd
    fi
    syswrite -o "$fd" "$frame" || return 1
    for part in header out err; do
      case $part in
        header) want=23 ;;
        out) want=$(( 10#${header[8,15]} )) ;;
        err) want=$(( 10#${header[16,23]} )) ;;
      esac
      data=''
      while (( want > 0 )); do
        sysread -t 15 -i "$fd" -s "$want" chunk || return 1
        data+=$chunk
        (( want -= ${#chunk} ))
      done
      if [[ $part == header ]]; then
        [[ ${#data} == 23 && $data == VIF1<-> ]] || return 1
        header=$data
        reply_code=$(( 10#${header[5,7]} ))
        (( reply_code <= 255 && 10#${header[8,15]} + 10#${header[16,23]} <= 2097152 )) || return 1
      elif [[ $part == out ]]; then
        reply_out=$data
      else
        reply_err=$data
      fi
    done
    if [[ -n $held && ${VIF_ZSH_RECONNECT-} != 1 ]]; then
      _VIF_PID=$sysparams[pid]
      _VIF_FD=$fd
      fd=''
    fi
    return 0
  } always {
    [[ -z $fd ]] || exec {fd}>&-
  }
}

function vif {
  emulate -L zsh
  case ${1-} in
    read|search|pack|locate|agg) ;;
    blob) (( ! ${argv[(I)--gc]} )) || { command vif "$@"; return } ;;
    stats) (( ! ${argv[(I)--watch]} )) || { command vif "$@"; return } ;;
    *) command vif "$@"; return ;;
  esac
  if [[ ${VIF_NO_DAEMON-} == 1 || ${+CODEX_SANDBOX} == 1 || ${CODEX_SANDBOX_NETWORK_DISABLED-} == 1 ||
        ( -n ${CODEX_TOOL_CALL_ID-} && ( -n ${CODEX_SESSION_ID-} || -n ${CODEX_THREAD_ID-} ) ) ||
        -z ${_VIF_SOCKET-} ||
        -p /dev/fd/0 || -S /dev/fd/0 ]] || ! zmodload zsh/net/socket zsh/system 2>/dev/null; then
    command vif "$@"; return
  fi

  # A subshell must never consume replies from its parent's connection.
  if [[ -n ${_VIF_FD-} ]]; then
    if [[ ! -S /dev/fd/$_VIF_FD ]]; then
      _VIF_FD=''
    elif [[ $_VIF_PID != $sysparams[pid] || ${VIF_ZSH_RECONNECT-} == 1 ]]; then
      exec {_VIF_FD}>&-
      _VIF_FD=''
    fi
  fi
  unsetopt multibyte
  local tty_info=0 body frame reply_out reply_err reply_code
  if [[ -t 1 ]]; then
    tty_info=1
    [[ $COLUMNS == <1-> ]] && tty_info+=:$COLUMNS
  fi
  local -a fields=("${PWD:A}" "$tty_info" "$HOME" "${VIF_LOG-}" "${VIF_REQUIRE_COMPLETE-}"
    "${VIF_BLOB_DIR-}" "${VIF_AB_LOG-}" "${NO_COLOR+1}" "$@")
  fields=( "${(@)fields//\%/%25}" )
  fields=( "${(@)fields//$'\n'/%0A}" )
  fields=( "${(@)fields//$'\r'/%0D}" )
  body="${(pj:\n:)fields}"
  if [[ $body == *$'\0'* ]]; then
    print -ru2 -- 'vif: NUL is not valid in an argument'
    return 1
  fi
  if (( ${#body} > 2097152 )); then
    command vif "$@"; return
  fi
  printf -v frame 'VIF1%08d%s' "${#body}" "$body"
  if ! _vif_exchange; then
    if ! _VIF_SOCKET=$(command vif daemon start 2>/dev/null) || ! _vif_exchange; then
      command vif "$@"; return
    fi
  fi
  [[ -z $reply_out ]] || syswrite -o 1 -- "$reply_out" || return 1
  [[ -z $reply_err ]] || syswrite -o 2 -- "$reply_err" || return 1
  return "$reply_code"
}
