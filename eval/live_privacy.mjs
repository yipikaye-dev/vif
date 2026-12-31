// Local mode stores a short, readable prompt. Structural checks and terminal
// sanitization are independent of the sandbox and file/URL access policies.
const controls=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/
const stripControls=new RegExp(controls.source,'g')
const ansi=/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g

export function validPromptText(text) {
  return typeof text==='string' && text.length<=65536 && !!text.trim() && !controls.test(text)
}

function label(text,limit) {
  if (typeof text!=='string' || text.length>65536) return 'Preview unavailable'
  const line=text.replace(ansi,'').replace(stripControls,' ').trim().replace(/\s+/g,' ')
  if (!line || /^\[private\]$/i.test(line)) return 'Preview unavailable'
  if (line.length<=limit) return line
  return line.slice(0,limit-3).replace(/[\ud800-\udbff]$/,'').trimEnd()+'...'
}

export const preview=text=>label(text,140)

// A full user-supplied prompt can still match an earlier 120-character label.
export function matchesPreview(text,stored) {
  return validPromptText(text) && (preview(text)===stored || label(text,120)===stored)
}

// Only the final directory component is metadata. Prompt text is separate.
export function safeFolder(name) {
  if (typeof name !== 'string' || name.length>48 ||
      !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(name) ||
      /^(?:sk-|gh[pousr]_|github_pat_)|[a-f0-9]{16}|[a-z0-9_-]{32}/i.test(name)) return undefined
  return name
}
