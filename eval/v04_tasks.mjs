// The arm-specific tool hint belongs to the driver. Files and prompts here
// are identical for all three arms, with a fresh observer for each run.
import { isDeepStrictEqual } from 'node:util'
import { correct, tasks } from './fixtures.mjs'
import { fixtures } from './proxy_workloads.mjs'

// Constrain the shape requested in the task, never the answer values. The
// existing verifier still checks exact values, types, counts and tuple order.
function object(properties) {
  return {type:'object',properties,required:Object.keys(properties),additionalProperties:false}
}
const text={type:'string'}, number={type:'number'}
export const outputSchemas={
  repo:object({scope:text,topic:text,handler:text,retries:number,status:number,code:text,test:text}),
  incidents:object({top:{type:'array',minItems:5,maxItems:5,items:{
    type:'array',description:'[service/reason, numeric count]',minItems:2,maxItems:2,
    items:{anyOf:[text,number]}
  }}}),
  http:object({auth:text,page:number,retry:number,hours:number,signature:text,rpm:number,version:text}),
  debug:object({requestID:text,component:text,line:number,seconds:number})
}

// Record only the oracle's keys and boolean diagnostics. Never retain model
// values or unexpected key names. The original verifier alone awards credit.
export function answerChecks(answer, expected) {
  if (!expected) return undefined
  let value
  try { value = JSON.parse(answer) } catch { /* Invalid JSON fails the oracle. */ }
  const json_object = value !== null && typeof value === 'object' && !Array.isArray(value)
  const extra_keys = json_object && Object.keys(value).some(key => !Object.hasOwn(expected,key))
  const fields = {}
  for (const [key,want] of Object.entries(expected)) {
    const present = json_object && Object.hasOwn(value,key)
    fields[key] = {present, match:present && isDeepStrictEqual(value[key],want)}
  }
  return {json_object,extra_keys,fields}
}

function observe(initial, update) {
  return () => {
    const flags = {...initial}
    return {flags, accept(item) {
      if (item.type !== 'commandExecution') return
      const cmd = Array.isArray(item.command) ? item.command.join(' ') : item.command ?? ''
      update(flags, cmd, item.exitCode, item.aggregatedOutput ?? '')
    }}
  }
}

function repair() {
  // The original oracle expects a correct queue and a corrected retry helper.
  // Introduce one more regression in the caller. Both modules now need edits.
  const original = fixtures.repair
  const files = {...original.files, 'queue.mjs':original.files['queue.mjs'].replace('status < 400','status <= 400')}
  return {
    files, write:true,
    prompt:'Run node --test --test-reporter=spec queue.test.mjs to reproduce the delivery failures. Trace the queue and its retry helper. Fix the two faulty comparison operators only, leaving formatting and tests intact. Rerun the same suite and report the result.',
    observe:observe({reproduced:false, reran:false}, (flags, cmd, code, out) => {
      if (!/\bnode --test --test-reporter=spec (?:\.\/)?queue\.test\.mjs\b/.test(cmd)) return
      if (code === 1 && /HTTP 400\b/.test(out) && /HTTP 500\b/.test(out)) flags.reproduced = true
      if (flags.reproduced && code === 0 && (/\bpass 201\b/.test(out) && /\bfail 0\b/.test(out) ||
          /\bPASS \(exit 0,.*\b201 passed\b/.test(out))) flags.reran = true
    }),
    // Compare inert bytes only. Agent edits never execute in the driver.
    verify:(stats, work, evidence) => !!evidence?.flags.reran && original.verify(stats, work)
  }
}

function debug() {
  const incident = fixtures.incident.files
  const expected = {requestID:'tx719',component:'dispatch',line:83,seconds:37}
  // Captured Python worker stack plus its pre-failure request log. The
  // service determines which offline API export to request in the next call.
  const trace = ['Traceback (most recent call last):',
    '  File "/srv/queue/delivery.py", line 83, in submit',
    '    transport.post("/jobs", job)',
    ...Array.from({length:32}, (_,i) =>
      '  File "/usr/lib/python3.12/urllib/request.py", line '+(502+i)+', in _call_chain\n    result = func(*args)'),
    'urllib.error.HTTPError: HTTP Error 429: Too Many Requests'].join('\n')
  return {
    write:false, expected,
    files:{
      'delivery.log':incident['service.log']+trace+'\n',
      'diagnose.mjs':"import {readFileSync} from 'node:fs'\nprocess.stdout.write(readFileSync('delivery.log'))\nprocess.exitCode=1\n",
      'dispatch.json':incident['dispatch.json'],
      'schema.mjs':"import {readFileSync} from 'node:fs'\nif(process.argv[2]!=='dispatch')process.exit(2)\nprocess.stdout.write(readFileSync('dispatch.json'))\n"
    },
    prompt:'Run node diagnose.mjs for the captured delivery incident. From its error log and Python traceback identify the failing request ID, component and application source line. Then run node schema.mjs COMPONENT with that component name for its local OpenAPI export. Find the default Retry-After seconds for the rejected operation and status. Run these commands separately and inspect their full output. Return only JSON with keys requestID, component, line (number), seconds (number).',
    observe:observe({diagnosed:false, schema:false}, (flags, cmd, code, out) => {
      if (/\bnode (?:\.\/)?diagnose\.mjs\b/.test(cmd) && code === 1 && /Traceback/.test(out)) flags.diagnosed = true
      else if (flags.diagnosed && /\bnode (?:\.\/)?schema\.mjs\b/.test(cmd) && code === 0 && /openapi/.test(out)) flags.schema = true
    }),
    verify:(stats, work, evidence) => !!evidence?.flags.schema && correct(stats.answer,{expected})
  }
}

function lookup(task) {
  const prompt = task.question.replace(/ Use web_query .*?disabled\./, '') + ' Return only the JSON object.'
  return {...task, write:false, prompt, verify:stats=>correct(stats.answer,task)}
}

export function v04Tasks(base) {
  const {repo, incidents} = tasks(base,'scale')
  const {http} = tasks(base,'http')
  const suite={repair:repair(), repo:lookup(repo), incidents:lookup(incidents), http:lookup(http), debug:debug()}
  for (const [key,schema] of Object.entries(outputSchemas)) suite[key].outputSchema=schema
  return suite
}
