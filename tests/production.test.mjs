import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {execFileSync,spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

test('Homebrew release formula verifies all three downloads before publication', t=>{
  const dir=mkdtempSync(join(tmpdir(),'vif formula-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const version=execFileSync('sh',['packaging/version.sh'],{encoding:'utf8'}).trim()
  const repo='example/release'
  const render=(extra={})=>spawnSync('sh',['packaging/formula.sh',dir],{
    env:{PATH:process.env.PATH,GITHUB_REPOSITORY:repo,VERSION:version,...extra},encoding:'utf8'})
  assert.notEqual(render().status,0)
  const rows=['macos-arm64','linux-arm64','linux-x86_64'].map(target=>{
    const archive='vif-'+version+'-'+target+'.tar.gz'
    const digest=createHash('sha256').update(target).digest('hex')
    writeFileSync(join(dir,archive),target)
    writeFileSync(join(dir,archive+'.sha256'),digest+'  '+archive+'\n')
    return {target,archive,digest}
  })
  const run=render()
  assert.equal(run.status,0,run.stderr)
  const formula=()=>readFileSync(join(dir,'vif.rb'),'utf8')
  const first=formula()
  assert.doesNotMatch(first,/SHA256_/)
  assert.ok(first.includes('github.com/'+repo+'/'))
  for(const {target,digest} of rows)
    assert.ok(first.includes(target+'.tar.gz"') && first.slice(first.indexOf(target+'.tar.gz"')).split('\n')[1].includes(digest))
  assert.notEqual(render({VERSION:'99.0'}).status,0)
  assert.notEqual(render({GITHUB_REPOSITORY:'bad/repo&foo'}).status,0)
  writeFileSync(join(dir,rows[2].archive),'changed')
  assert.notEqual(render().status,0)
  assert.equal(formula(),first)
})

test('optional signing with no Apple credentials is a no-op',()=>{
  // No access to the host keychain or any real credentials in this test.
  const job=spawnSync('sh',['packaging/sign-macos.sh'],{env:{PATH:'/usr/bin:/bin'},encoding:'utf8'})
  assert.equal(job.status,0,job.stderr)
  assert.match(job.stdout,/Keeping ad-hoc signatures/)
})
