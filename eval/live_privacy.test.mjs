import assert from 'node:assert/strict'
import test from 'node:test'
import {matchesPreview,preview,safeFolder,validPromptText} from './live_privacy.mjs'

test('technical previews keep sentence case, file names, flags and metric ranges', () => {
  for (const question of [
    'Is PDF enabled by default in CMakeLists.txt?',
    'Where is HTTP/2 multiplexing configured in web.cpp?',
    'How does vif measure token usage for code_query and web_query?',
    'What is the auth header name?',
    'Which auth header is used?',
    'Count 5xx errors in access.log for status=500..599',
    'Compare HTTP/2 vs HTTP/3 for 500-599 and [400,499]',
    'Find VIF_ENABLE_PDF in CMakeLists.txt and README.md',
    'vif agg --where status>=500 --group-by service --top 10',
    'Where is the retry limit?'
  ]) assert.equal(preview(question), question)
  assert.equal(preview('Read native/cli.hpp and eval/live_privacy.mjs'), 'Read native/cli.hpp and eval/live_privacy.mjs')
  assert.equal(preview('Count 5xx errors in examples/workers.log once'), 'Count 5xx errors in examples/workers.log once')
  assert.equal(preview('Why does provider/example-model drop live queries?'), 'Why does provider/example-model drop live queries?')
  assert.equal(preview('Check `CMakeLists.txt` for PDF support.'), 'Check `CMakeLists.txt` for PDF support.')
})

test('readable project paths, code terms, mentions and IDs remain eligible', () => {
  for (const name of ['XGH7a11','café_marker','calculateEffectiveResponseHeaderConfiguration',
    'GENERATE_RESPONSE_HEADER_FOR_PRODUCTION_REQUESTS', 'customer-directory/internal.py',
    'https://example.invalid/native/cli.hpp', '/workspace/client/main.cpp']) {
    const prompt = 'Where is '+name+' defined?'
    const label = preview(prompt)
    assert.equal(label,prompt)
    assert.equal(validPromptText(prompt),true)
    assert.equal(preview(label), label)
  }
  for(const question of [
    'Can we make the dashboard more readable for everyone?',
    'Why is everything back in [private]?',
    'Check the token budget and key identifier for @developer in /home/person/work/notes.md',
    '/home/person/client at 12345678-1234-4abc-89ab-123456789abc',
    'Diff abcdefabcdefabcdefabcdef1234567890123456 against c0ffee0',
    'Why did abcdef0123456789abcdef0123456789 show Clock gap?',
    'How do I rotate my password or API key without losing tokens?',
    'Token is the name of a class, key is the name of a field.'
  ]) {
    assert.equal(validPromptText(question),true)
    assert.equal(preview(question),question)
  }
  assert.equal(preview('Ask @dev to check person@example.org'), 'Ask @dev to check person@example.org')
})

test('prompt content never changes the local preview or eligibility', () => {
  for (const value of [
    'password=hush','api_key=example','{"apiKey":"example"}','credential: test',
    'Authorization: Basic dXNlcjpwYXNz','X-Auth-Token: short','auth header: hidden',
    'secret=redacted','AWS_SECRET_ACCESS_KEY=redacted','passphrase=redacted','Cookie: session=hello','--token 123',
    'id_rsa','~/.aws/credentials','key.pfx','secrets.p12',['-----BEGIN','OPENSSH','PRIVATE','KEY-----'].join(' '),
    'https://person:pwd@example.invalid','https://example.invalid/?key=short',
    'https://example.invalid/?X-Amz-Signature=short',
    '~/.ssh/config','C:\\Users\\person\\.env',
    'credentials.pem','see .env.local',['BEGIN','PRIVATE','KEY'].join(' '),'api%5Fkey%3Dhidden'
  ]) {
    const prompt='Show me the source for '+value
    assert.equal(validPromptText(prompt),true,value)
    assert.equal(preview(prompt),prompt,value)
    assert.equal(validPromptText('details '.repeat(40)+value),true)
  }
})

test('short labels remain bounded and safe when read back from the ledger', () => {
  for (const invalid of [undefined,null,{},42,'','   ','[private]','[PRIVATE]']) {
    assert.equal(preview(invalid),'Preview unavailable')
  }
  const long = preview('Compare PDF and HTTP/2 support in CMakeLists.txt. '.repeat(8))
  assert(long.length <= 140)
  assert(long.endsWith('...'))
  assert.equal(preview(long),long)
  assert.equal(preview('a'.repeat(140)),'a'.repeat(140))
  assert.equal(preview('a'.repeat(141)),'a'.repeat(137)+'...')
  assert.equal(preview('a'.repeat(136)+'🦊eeee'),'a'.repeat(136)+'...')
  assert.equal(preview('\n Ask\t  @app   about\n\tthis \r\n  client  '),'Ask @app about this client')
  assert.equal(preview('Read \x1b[31mred\x1b[0m\u202e\x00 words'),'Read red words')
  for (const bad of ['  ',null,'x'.repeat(65537),'zap\x00','\u202eover','\x1b[2J'])
    assert.equal(validPromptText(bad),false)
  assert.ok(matchesPreview('abc'.repeat(100),'abc'.repeat(39)+'...'))
  assert.ok(matchesPreview('abc'.repeat(100),preview('abc'.repeat(100))))
  assert.equal(preview('Read <section> in main.cpp'), 'Read <section> in main.cpp')
})

test('only safe folder basenames are shown', () => {
  for (const name of ['Café', 'example repo','Project A','vif-native']) assert.equal(safeFolder(name),name)
  for (const name of ['../private','C:\\Users\\person','a@b.invalid','a'.repeat(40),'api_key=hidden','sk-example0'])
    assert.equal(safeFolder(name),undefined)
})

test('synthetic key-shaped strings are displayed literally in local mode',()=>{
  for(const token of ['sk-proj-'+'x'.repeat(10),'ghp'+'_'+'x'.repeat(10),'github_pat_'+'x'.repeat(10),'AKIA'+'X'.repeat(16),
    'AIza'+'x'.repeat(20),'xoxb-'+'12345678-1234567','ya29.abcdefgh','eyJhbGc.eyJsYWJlbA.test','Bearer short']) {
    assert.ok(validPromptText('check '+token))
    assert.ok(validPromptText('long prompt '.repeat(20)+token))
    assert.equal(preview('check '+token+' now'),'check '+token+' now')
  }
})
