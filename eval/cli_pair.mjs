// Sandboxed trials stage their own PATH. Copy the launcher and its sibling,
// while continuing to accept earlier monolithic releases for comparisons.
import {chmodSync,copyFileSync,existsSync,realpathSync} from 'node:fs'
import {dirname,join} from 'node:path'

export function stageCLI(binary,bin) {
  const engine=join(dirname(realpathSync(binary)),'vifd')
  for (const [name,source] of [['vif',binary],['vifd',engine]]) {
    if (name==='vifd' && !existsSync(engine)) continue
    const target=join(bin,name)
    copyFileSync(source,target)
    chmodSync(target,0o700)
  }
}
