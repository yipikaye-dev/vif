// Build local update metadata from verified artifacts. No network access or uploads.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {resolve, join} from 'node:path'
import {fileURLToPath} from 'node:url'

if (process.argv.length!==3) throw Error('Usage: node packaging/manifest.mjs DIST_DIR')
const root=fileURLToPath(new URL('../',import.meta.url))
const dir=resolve(process.argv[2])
const version=execFileSync('sh',['packaging/version.sh'],{cwd:root,encoding:'utf8'}).trim()
const build_id=execFileSync('git',['rev-parse','--verify','HEAD'],{cwd:root,encoding:'utf8'}).slice(0,12)
if (!/^[0-9a-f]{12}$/.test(build_id)) throw Error('Expected a pinned build ID')
const platforms={}
const files=readdirSync(dir)
const read=file=>{
  const path=join(dir,file)
  if (!lstatSync(path).isFile()) throw Error('Expected regular file '+file)
  return readFileSync(path)
}
for (const target of ['macos-arm64','linux-arm64','linux-x86_64']) {
  const name='vif-'+version+'-'+target
  const file=name+'.tar.gz'
  if (!files.includes(file)) continue
  const data=read(file)
  const sha256=createHash('sha256').update(data).digest('hex')
  if (read(file+'.sha256').toString()!==sha256+'  '+file+'\n')
    throw Error('SHA-256 mismatch for '+file)
  // Check both identities offline, including archives for other platforms.
  const member=(file,maxBuffer)=>execFileSync('tar',['-xzOf','-',name+'/'+file],{input:data,maxBuffer})
  const client=member('vif',4<<20).toString('latin1')
  const engine=member('vifd',64<<20)
  const abi=client.match(/vif-client:([0-9]+)\0/)?.[1]
  const id=client.match(/vif-build:([0-9a-f]{12})\0/)?.[1]
  const pinned=client.includes('vif-client:'+version+'\0') && id===build_id
  const stable=abi && id && engine.includes('vif-listener-v1:'+abi+'@'+id+'\0')
  if (!(stable || pinned) || !engine.includes('vif-listener-v1:'+version+'@'+build_id+'\0'))
    throw Error('Release does not match this checkout: '+file)
  platforms[target.replace('macos','darwin')]={package:name,
    url:'https://vif.yipikaye.dev/releases/v'+version+'/'+file,sha256,bytes:data.length}
}
if (!Object.keys(platforms).length) throw Error('No release archives for '+version)
const notes=readFileSync(join(root,'CHANGELOG.md'),'utf8').split('\n## '+version+'\n')[1]?.split('\n## ')[0].trim() || ''
const body={version,build_id,released_at:new Date().toISOString(),notes,platforms}
const output=join(dir,'manifest.json')
const tmp=output+'.'+process.pid
writeFileSync(tmp,JSON.stringify(body,null,2)+'\n',{flag:'wx'})
try { renameSync(tmp,output) } finally { rmSync(tmp,{force:true}) }
console.log(output)
