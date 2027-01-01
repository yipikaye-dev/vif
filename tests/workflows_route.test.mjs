import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {binary, cliTimeout} from './mcp.mjs'

// Keep routing and filter execution in separate files so Node can schedule
// these two process-heavy workloads independently across sanitizer shards.
test('only finite, literal, reviewed argv are eligible for workflow hooks',()=>{
  const route=(cmd,env={},flags=[])=>execFileSync(binary,['route',...flags,cmd],{
    timeout:cliTimeout(10000),encoding:'utf8',
    env:{...process.env,VIF_LOG:'',VIF_ROUTE_BYPASS:'',...env}
  })
  for(const cmd of [
    'git add --dry-run .','git commit --dry-run','git branch -vv','git show HEAD','git stash list',
    'gh run view 228 --log-failed','gh run list --limit 10','npm audit','pnpm audit','npm outdated',
    'cargo build --locked','cmake --build build','make -j4','ninja','next build','vite build','webpack','turbo run build',
    'docker build .','docker images','docker compose ps','docker compose logs --tail 20 api',
    'kubectl describe pod app','kubectl events -A','kubectl -n prod top pods','terraform plan -input=false',
    'aws ec2 describe-instances'
  ]) {
    assert.equal(route(cmd).trimEnd(),'vif run -- '+cmd)
    assert.equal(route(cmd,{VIF_ROUTE_BYPASS:'1'}).trimEnd(),cmd)
  }
  assert.equal(route('cargo test').trimEnd(),'vif check -- cargo test')
  for(const cmd of [
    'git commit -n','git branch new','git branch -D dev','git fetch','git add .','git commit -m push','git stash pop','git push',
    'git pull','git show --ext-diff','git show --output=out','gh run view --web','gh run view 33 --json status',
    'gh run rerun 12','gh run-view 1','gh run view 42 | head','docker compose logs -f','docker build --push .',
    'kubectl events --watch','kubectl top pods -o yaml','terraform apply','terraform plan -out=foo',
    'aws s3 rm file','aws ec2 terminate-instances','aws ec2 describe-instances --profile prod',
    'pnpm audit --fix','npm audit fix','npm install','pip install demo','uv sync','make deploy','make -f other',
    'cmake -P build.cmake','cargo test --manifest-path ../other','prisma migrate deploy','prettier --write src',
    'head README.md','cat README.md','sed -n 1p README.md'
  ]) {
    assert.equal(route(cmd).trimEnd(),cmd)
    assert.equal(route(cmd,{},['--format','codex']),'',cmd)
  }
})
