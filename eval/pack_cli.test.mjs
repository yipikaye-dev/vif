import test from 'node:test'
import assert from 'node:assert/strict'
import {commandInfo} from './live_guard.mjs'
import {commandCall,safeCalls} from './live_calls.mjs'
test('pack follows locate flags with no file writes',()=>{
  const cmd='vif pack "where is retry" --paths src tests --globs "*.js" --depth 2 --no-tests --max-tokens 128'
  assert.equal(commandInfo(cmd)?.type,'code_query')
  assert.equal(commandInfo(cmd+' --log out'),null)
})
test('even failed pack calls retain the operation',()=>{
  const call=commandCall({command:'vif pack missing --typo',exitCode:1})
  assert.equal(safeCalls([call])[0].op,'pack')
})
