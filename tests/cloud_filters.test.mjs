import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {binary, cliTimeout} from './mcp.mjs'

function invoke(args,input,env={},status=0) {
  const result=spawnSync(binary,args,{input,timeout:cliTimeout(10000),maxBuffer:8*1024*1024,
    env:{...process.env,VIF_LOG:'',VIF_ROUTE_BYPASS:'',...env}})
  assert.ifError(result.error)
  assert.equal(result.status,status,result.stderr.toString())
  assert.ok(result.stdout.length<=Buffer.byteLength(input),args.join(' '))
  return result
}
const filter=(kind,input)=>invoke(['filter',kind],input).stdout.toString()
const rows=fn=>Array.from({length:60},(_,i)=>fn(i)).join('\n')+'\n'
const refresh=rows(i=>'module.app.aws_instance.api['+i+']: Refreshing state... [id=i-'+i+']')
const plan=refresh+'  # module.api.aws_instance.app will be updated in-place\n  ~ resource "aws_instance" "app" {\n'+
  rows(i=>'      tag'+i+' = "unchanged"')+'    ~ desired_count = 2 -> 5\n    ~ note = "old" -> "app: Still creating..."\n  }\n'+
  '  # aws_s3_bucket.logs will be created\n  # aws_instance.old will be destroyed\nPlan: 1 to add, 1 to change, 1 to destroy.\n'
const apply=refresh+'aws_instance.old: Destruction complete after 3s\nApply complete! Resources: 1 added, 1 changed, 1 destroyed.\n'
const aws=JSON.stringify({Reservations:[{Instances:[{InstanceId:'i-demo',State:{Code:16,Name:'running'},
  Tags:[{Key:'Name',Value:'demo-api'}],UserData:'z'.repeat(3000)}]}],Errors:[{Code:'Denied',Detail:'policy'}],NextToken:'after'},null,2)
const build='#5 [stage 1/2] RUN make\n'+'#5 extracting sha256:abc 5s\n'.repeat(100)+'#5 WARN: old dependency\n#5 DONE 5s\n'
const logs='api | polling\n'.repeat(100)+'api | error: denied\n'+'api | polling\n'.repeat(20)
const cases=[
  ['docker-build','docker build .',build,['RUN make','WARN: old dependency','101 layer progress']],
  ['docker-images','docker images','REPOSITORY     TAG      IMAGE ID           CREATED            SIZE\n'+
    rows(i=>'api            v'+i+'     abc'+i+'             4 days ago         22MB'),['api v59 abc59','22MB']],
  ['docker-compose-ps','docker compose ps','NAME          IMAGE         SERVICE    STATUS            PORTS\n'+
    rows(i=>'api-'+i+'         api:v2        api       Up 20 minutes     80/tcp')+'db     db:1   db   Up (unhealthy)   5432/tcp\n',
    ['db db:1 db Up (unhealthy) 5432/tcp','api-59']],
  ['docker-compose-logs','docker compose logs',logs,['polling x100\napi | error: denied\napi | polling x20']],
  ['kubectl-describe','kubectl describe pod demo','Name:      demo\nAnnotations:  config\n'+
    rows(i=>'               note'+i+': text')+'Managed Fields:\n  manager: tooling\nStatus: Running\n    Restart Count:   8\n'+
    'Conditions:\n  Ready    False\nEvents:\n  Warning       BackOff    retries exhausted\n',
    ['Status: Running','Restart Count: 8','Ready False','Warning BackOff retries exhausted']],
  ['kubectl-events','kubectl events','LAST SEEN    TYPE      REASON       OBJECT      MESSAGE\n'+
    rows(i=>'5m           Normal    Scheduled    pod/'+i+'         Scheduled ok')+'2s    Warning    Failed    pod/3   Error pulling image\n',
    ['Warning Failed pod/3 Error pulling image','pod/59']],
  ['kubectl-top','kubectl top pods','NAME            CPU(cores)     MEMORY(bytes)\n'+
    rows(i=>'pod-'+i+'              275m          856Mi'),['pod-59 275m 856Mi']],
  ['terraform-plan','terraform plan',plan,['module.api.aws_instance.app','~ desired_count = 2 -> 5','app: Still creating...',
    'aws_s3_bucket.logs','aws_instance.old','Plan: 1 to add, 1 to change, 1 to destroy.']],
  ['terraform-apply','terraform apply',apply,['aws_instance.old','Apply complete! Resources: 1 added, 1 changed, 1 destroyed.']],
  ['aws','aws ec2 describe-instances',aws,['i-demo','running','demo-api','Denied','policy','after']]
]

test('cloud filters preserve resource evidence, statuses, counts, and actionable diagnostics',()=>{
  for(const [kind,,raw,signals] of cases) {
    const out=filter(kind,raw)
    assert.ok(Buffer.byteLength(out)<Buffer.byteLength(raw),kind)
    for(const signal of signals) assert.ok(out.includes(signal),kind+' missing '+signal)
    assert.doesNotMatch(out,/manager: tooling|note59|tag59|Refreshing state|UserData/)
    assert.equal(filter(kind,'small change\n'),'small change\n')
    assert.equal(filter(kind,raw+'\0'),raw+'\0')
  }
})

test('cloud filters handle legacy layers, AWS tables and unknown data safely',()=>{
  const old='Step 1/2 : FROM base\n'+' ---> Running in abc\n'.repeat(90)+'Successfully tagged api:1\n'
  assert.match(filter('docker-build',old),/^Step 1\/2 : FROM base\nSuccessfully tagged api:1\n/)
  const table='-'.repeat(80)+'\n|    InstanceId     |    State   |\n'+rows(i=>'|   i-'+i+'     |    stopped   |')
  assert.match(filter('aws',table),/\| i-59 \| stopped \|/)
  for(const raw of [aws.slice(0,-1),'['.repeat(60)+aws+']'.repeat(60),JSON.stringify({Data:'z'.repeat(3000)})])
    assert.equal(filter('aws',raw),raw)
  const prompt=plan+'Do you want to perform these actions?\n  Enter a value: '
  assert.equal(filter('terraform-apply',prompt),prompt)
  assert.equal(filter('kubectl-top',refresh),refresh)
})

test('mock cloud run keeps argv, stderr and exact exit status, including detailed plan and failed builds',t=>{
  const dir=mkdtempSync(join(tmpdir(),'vif-cloud-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for(const name of ['docker','kubectl','terraform','aws'])
    writeFileSync(join(dir,name),'#!/bin/sh\nprintf "%s\\n" "$@" >&2\n/bin/cat\nexit "$MOCK_EXIT"\n',{mode:0o700})
  function run(command,raw,status) {
    const argv=command.split(' ')
    const result=invoke(['run','--',...argv],raw,{PATH:dir,MOCK_EXIT:String(status)},status)
    assert.equal(result.stderr.toString(),argv.slice(1).join('\n')+'\n')
    return result.stdout.toString()
  }
  for(const [kind,command,raw] of cases) {
    assert.equal(run(command,raw,0),filter(kind,raw),kind)
    const out=run(command,raw,17)
    assert.ok(out===raw || out===filter(kind,raw),kind)
  }
  assert.equal(run('terraform plan -detailed-exitcode',plan,2),filter('terraform-plan',plan))
  assert.match(run('terraform apply',refresh+'│ Error: policy denied\n',1),/│ Error: policy denied/)
  assert.match(run('docker build .',build+'#8 ERROR: failed to copy\n',13),/#8 ERROR: failed to copy/)
})
