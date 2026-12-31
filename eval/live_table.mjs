// Pure rendering for the live monitor. Only the caller's bounded preview
// and a fixed set of statuses can cross into the terminal as text.
const statuses = new Set(['done', 'pending', 'replaying', 'failed', 'skipped (write)', 'skipped (context)',
  'skipped (other tool)','skipped (image)','skipped (aborted)',
  'skipped (private)', 'skipped (no vif)', 'unused', 'timeout', 'error', 'cancelled', 'incomplete'])
const keys = ['wall_ms', 'llm_turns', 'input_tokens', 'cached_input_tokens', 'uncached_input_tokens']
const valid = arm => arm?.status === 'completed' &&
  keys.every(k => Number.isSafeInteger(arm[k]) && arm[k] >= 0) &&
  arm.wall_ms > 0 && arm.llm_turns > 0 && arm.input_tokens > 0 &&
  arm.cached_input_tokens + arm.uncached_input_tokens === arm.input_tokens

function status(row) {
  if (row?.status !== 'done') return statuses.has(row?.status) ? row.status : 'incomplete'
  if (row.vif?.vif_calls === 0) return 'skipped (no vif)'
  return valid(row.base) && valid(row.vif) && Number.isSafeInteger(row.vif.vif_calls) &&
    row.vif.vif_calls > 0 && row.base.vif_calls === 0 ? 'done' : 'incomplete'
}

export function summarize(records) {
  const zero = () => Object.fromEntries(keys.map(k => [k, 0]))
  const base = zero(), vif = zero()
  let pairs = 0
  for (const row of records) {
    if (status(row) !== 'done') continue
    pairs++
    for (const key of keys) {
      base[key] += row.base[key]
      vif[key] += row.vif[key]
    }
  }
  // Weight each second equally even when individual prompts differ in cost.
  return { pairs, base, vif, speedup: pairs ? base.wall_ms / vif.wall_ms : null,
    time_saved_pct: pairs ? 100 * (base.wall_ms - vif.wall_ms) / base.wall_ms : null }
}

const count = n => n.toLocaleString('en-US')
const secs = ms => Number.isSafeInteger(ms) && ms > 0 ? (ms / 1000).toFixed(3) : '—'
const factor = n => n < 0.005 ? '<0.01×' : n.toFixed(2) + '×'
const clip = (s, width) => s.length > width ? s.slice(0, width - 1) + '…' : s
const preview = s => typeof s === 'string' ? s.replace(/[^ -~]+/g, ' ').trim() || '—' : '—'
const time = ms => Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime())
  ? new Date(ms).toTimeString().slice(0, 8) : '--:--:--'

const speedTone = ratio => ratio >= 1.05 ? 32 : ratio < 0.95 ? 31 : 33
const deltaTone = diff => diff > 0 ? 32 : diff < 0 ? 31 : 33
const dim = 2, cyan = 36
const separator = ['  ·  ', dim]

// Lay out raw text first. Padding, hard line breaks and clipping never see
// escape sequences, even when a colored span wraps onto the next line.
function layout(width, color) {
  return (...parts) => {
    const line = parts.map(([s]) => s).join('')
    const lines = []
    let start = 0
    while (start < line.length) {
      let end = start + width
      if (end < line.length) {
        const space = line.lastIndexOf(' ', end)
        if (space > start) end = space
      }
      let offset = 0, text = ''
      for (const [s, tone] of parts) {
        const value = s.slice(Math.max(0, start - offset), Math.max(0, end - offset))
        if (value) text += color && tone ? '\x1b[' + tone + 'm' + value + '\x1b[0m' : value
        offset += s.length
      }
      lines.push(text)
      start = end
      while (line[start] === ' ') start++
    }
    return lines
  }
}

function summary(records, line, rule, width) {
  const {pairs, base, vif, speedup, time_saved_pct: pct} = summarize(records)
  const combine = (left, right) => {
    const spans = [...left,separator,...right]
    return spans.reduce((n,[s]) => n + s.length, 0) <= width
      ? line(...spans) : [...line(...left), ...line(...right)]
  }
  const lines = combine([['Standard Codex vs Vif', 1]],
    [[count(pairs) + (pairs === 1 ? ' paired prompt' : ' paired prompts'), cyan]])
  if (!pairs) return lines
  const tone = speedTone(speedup)
  const change = pct === 0 ? 'same time' : Math.abs(pct).toFixed(1) + '% ' + (pct > 0 ? 'less' : 'more') + ' time'
  const clock = [['Wall time ', cyan], [secs(base.wall_ms) + ' s → ' + secs(vif.wall_ms) + ' s']]
  const ratio = factor(speedup) + ' Standard Codex/Vif'
  const gain = [[change, tone], separator,
    [change.length + separator[0].length + ratio.length <= width ? ratio : factor(speedup), tone]]
  lines.push(rule, ...combine(clock, gain))
  let group = [], used = 0
  for (const [name, key] of [['Turns','llm_turns'], ['Input','input_tokens'], ['Uncached','uncached_input_tokens']]) {
    const diff = base[key] - vif[key]
    const delta = diff ? ' (' + count(Math.abs(diff)) + (diff > 0 ? ' saved)' : ' extra)') : ''
    const values = count(base[key]) + ' → ' + count(vif[key])
    const size = name.length + 1 + values.length + delta.length
    if (used && used + separator[0].length + size > width) {
      lines.push(...line(...group))
      group = []
      used = 0
    }
    if (used) { group.push(separator); used += separator[0].length }
    group.push([name + ' ', cyan], [values], [delta, deltaTone(diff)])
    used += size
  }
  return lines.concat(line(...group))
}

function cells(row, spinner) {
  if (row.mode==='rollup' && row.base?.ms>0 && row.vif?.ms>0) {
    const n=row.base.ms/row.vif.ms
    return [[time(row.ts_ms),dim],[preview(row.preview)],[secs(Math.max(1,Math.round(row.vif.ms)))],
      [secs(Math.max(1,Math.round(row.base.ms)))],[factor(n),speedTone(n)],['—',dim],['—',dim],
      [row.step_count+' steps',cyan]]
  }
  const state = status(row)
  const label = state === 'skipped (no vif)' ? 'skipped (no Vif)' : state
  const done = state === 'done'
  const ratio = done ? row.base.wall_ms / row.vif.wall_ms : 0
  const measured = valid(row?.base) && valid(row?.vif)
  const pair = key => measured ? [count(row.base[key]) + '→' + count(row.vif[key]),
    deltaTone(row.base[key] - row.vif[key])] : ['—', dim]
  const active = state === 'pending' || state === 'replaying'
  const tone = done ? speedTone(ratio) : active || state === 'incomplete' ? 33 : 31
  const via = row?.write ? 'EDIT ' : row?.transport === 'cli' ? 'CLI ' : row?.transport === 'mixed' ? 'MIX ' : row?.transport === 'mcp' ? 'MCP ' : ''
  const entries = [[time(row?.ts_ms), dim], [via + preview(row?.preview)], [secs(row?.vif?.wall_ms)],
    [secs(row?.base?.wall_ms)], done ? [factor(ratio), tone] : ['—', dim],
    pair('llm_turns'), pair('input_tokens'), [(active ? spinner : '') + label, tone]]
  if (state.startsWith('skipped') || state === 'cancelled') {
    for (const cell of entries) cell[1] = dim
  }
  return entries
}

export function renderTable(records, {width = 120, recent = 12, height = Infinity,
  color = false, watch = false, now = Date.now()} = {}) {
  width = Math.min(120, Math.max(1, Math.floor(width) || 120))
  const line = layout(width, color)
  const rule = line(['─'.repeat(width), dim])[0]
  const lines = summary(records, line, rule, width)
  const spinner = watch ? '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[Math.floor(now / 1000) % 10] + ' ' : ''
  const footer = watch ? [rule, ...line([spinner + 'Live ', cyan], [time(now), dim],
    ...(width >= 51 ? [separator, ['Watching Codex', cyan]] : []),
    ...(width >= 32 ? [separator, ['Ctrl-C stops', dim]] : []),
    ...(width >= 88 ? [separator, ['Only completed local pairs count', dim]] : []))] : []
  const header = ['TIME', 'PROMPT', 'Vif s', 'Standard Codex s', 'SPEEDUP', 'TURNS', 'TOKENS', 'STATUS']
  const rows = recent > 0 ? records.slice(-recent).map(row => cells(row, spinner)) : []
  const gap = width >= 100 ? '  ' : ' '
  const sizes = header.map((h, i) => rows.reduce((n, row) => Math.max(n, row[i][0].length), h.length))
  const room = width - sizes.reduce((a, b) => a + b) + sizes[1] - gap.length * (sizes.length - 1)
  sizes[1] = Math.min(room, Math.max(16, sizes[1]))
  const wide = room >= 12

  function columns(row) {
    return line(...row.map(([v, tone], i) => {
      const value = i < 2 ? clip(v, sizes[i]).padEnd(sizes[i]) : i === 7 ? v : v.padStart(sizes[i])
      return [(i ? gap : '') + value, tone]
    }))
  }
  function compact([at, prompt, vif, base, speed, turns, tokens, state]) {
    const available = width - state[0].length - 12
    const block = line(at, ['  '], state)
    if (available >= 12) block[0] += '  ' + line([clip(prompt[0], available), prompt[1]])[0]
    else block.push(...line([clip(prompt[0], width), prompt[1]]))
    if (vif[0] !== '—' || base[0] !== '—') {
      const label = state[1] === dim ? dim : cyan
      const left = [['Vif ', label], vif, ['s']]
      const right = [['Standard Codex ', label], base, ['s  '], speed]
      if (left.concat(right).reduce((n,[s])=>n+s.length,2) <= width)
        block.push(...line(...left, ['  '], ...right))
      else block.push(...line(...left), ...line(...right))
    }
    if (turns[0] !== '—') block.push(...line(['TURNS ', dim], turns, ['  TOKENS ', dim], tokens))
    return block
  }

  if (recent > 0) {
    lines.push(rule)
    if (wide) lines.push(...columns(header.map(h => [h, dim])))
    // On short terminals keep the newest complete records above the clock.
    const blocks = []
    let free = height - lines.length - footer.length
    for (let i = rows.length - 1; i >= 0; --i) {
      const block = wide ? columns(rows[i]) : compact(rows[i])
      if (block.length > free && blocks.length) break
      blocks.unshift(block)
      free -= block.length
    }
    lines.push(...blocks.flat())
  }
  const view = lines.concat(footer)
  return view.length > height ? view.slice(-height).join('\n') : view.join('\n')
}
