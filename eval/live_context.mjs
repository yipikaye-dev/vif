// Observed context only. Never execute a recorded request or send it to a clone.
// Inspect actual URL operands only. A prompt discussing a parameter or an
// assignment does not imply an authenticated request.
export function authenticatedURL(value) {
  if (!/^https?:\/\//i.test(value)) return false
  try {
    const url=new URL(value)
    if (url.username || url.password) return true
    for (const key of url.searchParams.keys())
      if (/^(?:api[-_]?key|key|auth(?:orization)?|(?:access[-_]?)?token|password|cookie|sig(?:nature)?|x-amz-(?:signature|credential))$/i.test(key)) return true
    return false
  } catch { return true }
}

export function loopbackRead([name,...args]) {
  if (!/^(?:\/(?:usr\/)?bin\/)?curl$/.test(name)) return false
  let url
  for (let i=0;i<args.length;i++) {
    const arg=args[i]
    if (/^-[qsSfIg]+$|^--(?:silent|show-error|fail|head|compressed|globoff)$/.test(arg)) continue
    if (['-m','--max-time','--connect-timeout'].includes(arg) && /^\d+(?:\.\d+)?$/.test(args[i+1])) { i++; continue }
    if (['-o','--output'].includes(arg) && args[i+1]==='/dev/null') { i++; continue }
    if (['-w','--write-out'].includes(arg) && /^%\{(?:http_code|response_code)\}(?:\\n)?$/.test(args[i+1])) { i++; continue }
    if (url || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/[^\s@\\{}]*)?$/i.test(arg)
        || authenticatedURL(arg)) return false
    try { url = new URL(arg) } catch { return false }
  }
  return !!url
}
