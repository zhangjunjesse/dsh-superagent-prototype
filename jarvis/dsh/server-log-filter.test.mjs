import assert from 'node:assert/strict';
import test from 'node:test';
import { installRedactingLogFilter, redactServerLog } from './server-log-filter.mjs';

function filterBytes(text) {
  let output = '';
  const stderr = { write: chunk => { output += chunk; } };
  const filter = installRedactingLogFilter({ stdout: { write() {} }, stderr });
  try {
    for (const byte of Buffer.from(text)) stderr.write(Buffer.of(byte));
  } finally { filter.restore(); }
  return output;
}

test('diagnostics preserve text after escaped shell credentials and closed JSON values', () => {
  for (const [input, expected] of [
    ['$env:GITHUB_TOKEN = "foo\x60" TEST_A"; echo done', '$env:GITHUB_TOKEN = <REDACTED>; echo done'],
    ['password="first""TEST_B" done', 'password=<REDACTED> done'],
    ["password='first''TEST_B' done", 'password=<REDACTED> done'],
    ["password='foobar' token='TEST_B'", 'password=<REDACTED> token=<REDACTED>'],
    ["password='foo'bar token='TEST_B'", 'password=<REDACTED> token=<REDACTED>'],
    ["password=foo'bar TEST_A' token='TEST_B'", 'password=<REDACTED> token=<REDACTED>'],
    ["password='foo'bar Bearer 'TEST_B' next", 'password=<REDACTED> <REDACTED> next'],
    ["export password='foo'bar GITHUB_TOKEN='TEST_B'", 'export password=<REDACTED> GITHUB_TOKEN=<REDACTED>'],
    ["password='first\x60'TEST_B' done", 'password=<REDACTED> done'],
    ['Error @{"password" = "foo\x60" TEST_A"; code=503} retry', 'Error @{"password" = <REDACTED>; code=503} retry'],
    ['Error {"token":\n"some\x60", "status":503} retry', 'Error {"token":<REDACTED>\n<REDACTED>, "status":503} retry'],
    ['Error {"token"\n:\n"some\x60", "status":503} retry', 'Error {"token"\n:<REDACTED>\n<REDACTED>, "status":503} retry'],
    ['Error {"authorization":"x","status":503} retry', 'Error {"authorization":<REDACTED>,"status":503} retry'],
    ['Error {"authorization":null,"status":503} retry', 'Error {"authorization":<REDACTED>,"status":503} retry'],
    ['Error {"authorization":null,"cookie":\n"TEST_K","status":503} retry',
      'Error {"authorization":<REDACTED>,"cookie":<REDACTED>\n<REDACTED>,"status":503} retry'],
    ['Error {"cookie":false,"authorization":true,"set-cookie":-1.2e3,"status":503} retry',
      'Error {"cookie":<REDACTED>,"authorization":<REDACTED>,"set-cookie":<REDACTED>,"status":503} retry'],
    ['Error {"token":["Bearer a\\" ] TEST_F","TEST_G"],"status":503}', 'Error {"token":<REDACTED>,"status":503}'],
    ['Error {"app_ticket":["x",\n"TEST_H"],"status":503} retry', 'Error {"app_ticket":<REDACTED>\n<REDACTED>,"status":503} retry'],
    ['Error token=Bearer "with spaces TEST_I" next', 'Error token=<REDACTED> next'],
    ['Error Bearer "with spaces TEST_I" next', 'Error <REDACTED> next'],
    ['Error Bearer ",TEST_B" next', 'Error <REDACTED> next'],
    ['Error "org-a" Bearer ",TEST_B" next', 'Error "org-a" <REDACTED> next'],
    ['Error "label" Basic ":TEST_C" next', 'Error "label" <REDACTED> next'],
    ['Error Bearer "\nTEST_C" next', 'Error <REDACTED>\n<REDACTED> next'],
    ["Cannot connect: Bearer ',TEST_B' next", 'Cannot connect: <REDACTED> next'],
    ["Can't connect: Bearer ',TEST_B' next", "Can't connect: <REDACTED> next"],
    ["Can't connect: Basic ':TEST_B' next", "Can't connect: <REDACTED> next"],
    ["Error 'Can't connect' Bearer 'TEST_B' next", "Error 'Can't connect' <REDACTED> next"],
    ["Error users' request: Bearer 'TEST_B' next", "Error users' request: <REDACTED> next"],
    ["Error user1's request: Bearer 'TEST_B' next", "Error user1's request: <REDACTED> next"],
    ["Error user1's request: Basic 'TEST_B' next", "Error user1's request: <REDACTED> next"],
    ["Error user_'s request: Bearer 'TEST_B' next", "Error user_'s request: <REDACTED> next"],
    ["Can't connect: Bearer 'can't TEST_B' next", "Can't connect: <REDACTED> next"],
    ["Bearer 'foo'bar token='TEST_B'", '<REDACTED>'],
    ["Can't connect: Bearer '\nTEST_B' next", "Can't connect: <REDACTED>\n<REDACTED> next"],
    ['User\'s request: Bearer "TEST_B" next', 'User\'s request: <REDACTED> next'],
    ['Error {"token":["x",\n"TEST_C"],"status":503} retry', 'Error {"token":<REDACTED>\n<REDACTED>,"status":503} retry'],
    ['Error {"secret":"first\nsecond TEST_E", "status":503} retry', 'Error {"secret":<REDACTED>\n<REDACTED>, "status":503} retry'],
    ['Error {"secret":"first\x60\nsecond TEST_E", "status":503} retry', 'Error {"secret":<REDACTED>\n<REDACTED>, "status":503} retry'],
    ['Authorization:["x",\n"TEST_C"] retry', 'Authorization:<REDACTED>\n<REDACTED> retry'],
    ['Authorization:"hello TEST_C" retry', 'Authorization:<REDACTED>'],
    ['Error GET /path?authorization=TEST_C&page=2 HTTP 503 retry',
      'Error GET /path?authorization=<REDACTED>&page=2 HTTP 503 retry'],
    ['Error {"message":"Missing Bearer ","status":503} retry', 'Error {"message":"Missing Bearer ","status":503} retry'],
    ['Error {"message":"Missing Basic "}', 'Error {"message":"Missing Basic "}'],
    ['Error {\\"message\\":\\"Missing Bearer \\",\\"status\\":503}', 'Error {\\"message\\":\\"Missing Bearer \\",\\"status\\":503}'],
    ['start Cookie: <REDACTED> 未能正常停止服务。stop token=TEST_B',
      'start Cookie: <REDACTED> 未能正常停止服务。stop token=<REDACTED>'],
    ['start Authorization:[REDACTED AUTHORIZATION] TEST_A 未能正常停止服务。stop token=TEST_B',
      'start Authorization:<REDACTED> 未能正常停止服务。stop token=<REDACTED>'],
    ['Error {"password":"x\x60","token":["x\x60","TEST_B"]} retry', 'Error {"password":<REDACTED>,"token":<REDACTED>} retry'],
    ['Error {"set-cookie":{"field":[{"a":"}]"},\n"TEST_D"]},"code":502}', 'Error {"set-cookie":<REDACTED>\n<REDACTED>,"code":502}'],
  ]) {
    assert.equal(redactServerLog(input), expected);
    assert.equal(filterBytes(input), expected);
    assert.equal(redactServerLog(expected), expected);
  }
});

test('diagnostics keep quoted messages ending in an empty authentication scheme intact', () => {
  for (const message of [
    'Cannot connect: {"message":"Missing Bearer ","status":503} retry',
    'Can\'t connect: {"message":"Missing Bearer ","status":503} retry',
    'Error user1\'s request: {"message":"Missing Bearer ","status":503} retry',
    "Error 'user_1's request: Missing Basic ' retry",
    'Error "Missing Bearer " retry\nOk: 1',
    "Error 'Missing Basic ' retry\nOk: 1",
    "Error 'Can't connect: Missing Bearer ' retry\nOk: 1",
    'Don\'t retry: \\"Missing Bearer \\" retry\nOk: 1',
  ]) {
    assert.equal(redactServerLog(message), message);
    assert.equal(filterBytes(message), message);
  }
});

test('diagnostics keep independent cleanup errors after a header line break and mask both credentials', () => {
  for (const start of [
    'start Authorization: Basic TEST_B\n ',
    'start Cookie: sid=TEST_B\n ',
    'start Cookie: <REDACTED>\n ',
    'start Cookie:<REDACTED>\r\n <REDACTED> ',
  ]) {
    const input = start + '未能正常停止服务。stop token=TEST_C';
    const clean = redactServerLog(input);
    assert.equal(filterBytes(input), clean);
    assert.doesNotMatch(clean, /TEST_/);
    assert.match(clean, /<REDACTED>\r?\n.*未能正常停止服务。stop token=<REDACTED>$/);
    assert.equal(redactServerLog(clean), clean);
  }
});

test('diagnostics hide complete raw headers even after a placeholder or a folded line', () => {
  for (const padding of ['', ' ', '\t']) {
    for (const [input, expected] of [
      ['Authorization:' + padding + '[REDACTED AUTHORIZATION] TEST_A', 'Authorization:' + padding + '<REDACTED>'],
      ['Cookie:[REDACTED]' + padding + '\r\n  sid=TEST_B', 'Cookie:<REDACTED>\r\n<REDACTED>'],
      ['Error "Cookie": [REDACTED]' + padding + '\r\n  sid=TEST_B', 'Error "Cookie": <REDACTED>\r\n<REDACTED>'],
      ['Error "Authorization":[REDACTED AUTHORIZATION]' + padding + '\r\n  TEST_B', 'Error "Authorization":<REDACTED>\r\n<REDACTED>'],
      ['Error "Cookie": "[REDACTED]"' + padding + '\r\n  sid=TEST_B', 'Error "Cookie": <REDACTED>\r\n<REDACTED>'],
      ['Error "Authorization":"[REDACTED AUTHORIZATION]"' + padding + '\r\n  TEST_B', 'Error "Authorization":<REDACTED>\r\n<REDACTED>'],
      ['Error "Set-Cookie":"<REDACTED>"' + padding + '\n\tsid=TEST_B', 'Error "Set-Cookie":<REDACTED>\n<REDACTED>'],
    ]) {
      assert.equal(redactServerLog(input), expected);
      assert.equal(filterBytes(input), expected);
      assert.equal(redactServerLog(expected), expected);
    }
  }
  for (const input of [
    'Cookie: [REDACTED]; sid=TEST_A',
    'start Cookie:\r\n sid=TEST_B',
    'Error "Cookie":\n [REDACTED] TEST_A',
    'Error "Authorization":[REDACTED AUTHORIZATION] TEST_A',
    'Cookie:[REDACTED]\r\n  sid=TEST_A',
    'Error "Cookie":\n [REDACTED]\n\tsid=TEST_G',
    'Cookie: "first" sid=TEST_D',
    'Error "Cookie":\n a=1; sid=TEST_B\n\tmore=TEST_C',
    'Cookie: a=1;\r\n  sid=TEST_C',
    'Set-Cookie: <REDACTED>; sid=TEST_D',
    'Authorization: [REDACTED AUTHORIZATION] TEST_E',
    'Proxy-Authorization: [REDACTED JWT]\n  TEST_F',
    'Error Cookie: [REDACTED PRIVATE KEY]; sid=TEST_G',
  ]) {
    const text = input + '\nOk: 1';
    const clean = redactServerLog(text);
    assert.equal(filterBytes(text), clean);
    assert.doesNotMatch(clean, /TEST_|sid=|a=1/);
    assert.match(clean, /<REDACTED>\nOk: 1$/);
  }
});

test('diagnostics preserve complete Chinese cleanup reasons across repeated redaction', () => {
  for (const reason of [
    '未能正常停止服务。无法确认原服务进程身份，操作已中止。',
    '未能正常停止服务。没有确认服务已退出。 未能停止新服务。无法确认新服务已退出，已停止恢复数据。',
    '停止服务前，无法核实写入数据的进程，请检查运行记录。组织进程记录不完整。',
    '恢复清理未完成。仍有进程在使用数据库或文件锁未释放，已停止操作。请确认所有组织进程退出后再恢复。',
  ]) {
    const input = 'Cookie: [REDACTED] ' + reason + '\r\n  sid=TEST_B';
    const expected = 'Cookie: <REDACTED> ' + reason + '\r\n<REDACTED>';
    assert.equal(redactServerLog(input), expected);
    assert.equal(filterBytes(input), expected);
    assert.equal(redactServerLog(expected), expected);
  }
});

test('diagnostics retain bounded stop identifiers without exposing header continuations', () => {
  const prefix = 'Error "Cookie": [REDACTED] 未能正常停止服务。';
  const port = '4318 端口被非 SuperJarvis 进程占用，已拒绝停止外部进程。';
  const timeout = '原服务（PID 102）尚未退出，已中止重启，请稍后重试。';
  for (const reason of [
    '原服务进程（PID 1234567890）尚未退出，已取消重复启动，请稍后重试。',
    '原服务（PID 102）尚未确认安全停止，已保留进程及运行记录，请查看状态后重试。',
    timeout, '服务（PID 102）尚未确认退出，请核查运行状态。', port,
  ]) {
    const input = prefix + reason + '\r\n  sid=TEST_B';
    const expected = 'Error "Cookie": <REDACTED> 未能正常停止服务。' + reason + '\r\n<REDACTED>';
    assert.equal(redactServerLog(input), expected);
    assert.equal(filterBytes(input), expected);
    assert.equal(redactServerLog(expected), expected);
  }
  for (const reason of [
    '服务（PID TEST_B）尚未退出。', '服务（PID 12345678901）尚未退出。',
    '服务（PID 102）尚未退出:TEST_B。', '服务（PID 102）身份=TEST_B。',
    '服务（PID 102）TEST_B尚未退出。', port.replace('4318', '123456'), port.replace('SuperJarvis', 'TEST_B'),
    timeout + '; sid=TEST_B', port + '; sid=TEST_B', port + 'sid=TEST_B',
  ]) {
    assert.equal(redactServerLog(prefix + reason), 'Error "Cookie": <REDACTED>');
    assert.equal(filterBytes(prefix + reason), 'Error "Cookie": <REDACTED>');
  }
});

test('diagnostics do not expose cookies after prose or cleanup text inside the header', () => {
  for (const prefix of ['Cookie: [REDACTED] ', 'Error "Cookie": "[REDACTED]"\r\n  ']) {
    const input = prefix + '未能正常停止服务。stop token=TEST_A\r\n  sid=TEST_B\r\nOk: 1';
    const clean = redactServerLog(input);
    assert.equal(filterBytes(input), clean);
    assert.match(clean, /未能正常停止服务。stop token=<REDACTED>\r\n<REDACTED>\r\nOk: 1$/);
  }
  for (const tail of [
    '登录失败。; sid=TEST_B', '登录失败。sid=TEST_B',
    '未能正常停止服务。; sid=TEST_B',
    '未能正常停止服务。没有确认服务已退出。; sid=TEST_B',
    '未能正常停止服务。没有确认服务已退出。TEST_B。',
    '未能正常停止服务。身份:TEST_B。', '未能正常停止服务。身份=TEST_B。',
    '; sid=TEST_B 未能正常停止服务。没有确认服务已退出。',
    '未能正常停止服务。sid=TEST_B', '未能正常停止服务。TEST_B',
    '未能正常停止服务。secret token=TEST_B', '未能正常停止服务。stop token=TEST_A&TEST_B',
    '未能正常停止服务。stop token=TEST_A; sid=TEST_B',
    '; sid=TEST_B 未能正常停止服务。stop token=TEST_A',
  ]) {
    const input = 'Cookie: [REDACTED] ' + tail + '\r\n  id=TEST_C\r\nOk: 1';
    const expected = 'Cookie: <REDACTED>\r\n<REDACTED>\r\nOk: 1';
    assert.equal(redactServerLog(input), expected);
    assert.equal(filterBytes(input), expected);
  }
  const input = 'Error {"Cookie":"[REDACTED]","status":503} retry';
  assert.equal(redactServerLog(input), 'Error {"Cookie":<REDACTED>,"status":503} retry');
  assert.equal(filterBytes(input), redactServerLog(input));
});

test('diagnostics mask every structured credential in a record across single-byte writes', () => {
  for (const line of [
    'Error {"authorization":"x","set-cookie":[\n"a=y","sid=TEST_A"]}',
    'Error {\\"set-cookie\\":[\\"a=x\\",\n\\"sid=TEST_B\\"]}',
    'Error {"token":["x","TEST_C"]}',
    'Error {"secret":{"items":["]}",\r\n{"other":"TEST_D"}]}, "cookie":\n["TEST_E"]}',
    'Error {\\"authorization\\":\\"x\\",\\"token\\":{\\"a\\":[\\"x]\\",\n\\"TEST_F\\"]}}',
    'Error {"token":"abc\\"\\\nTEST_G","secret":[{"value":"TEST_H"}]}',
    'Error {\\"secret\\":\\"line one\nTEST_I\\"}',
    'Error token=Bearer TEST_J secret=Basic TEST_K',
    'Error {"token"\n: ["x", "TEST_L"]}',
    'Error {"authorization":"Basic x", "set-cookie"\r\n: ["x", "TEST_M"]}',
    'Error {\\"token\\"\n \n: [\n{"x":"TEST_N"}\n]}',
    'Error "Cookie": a=1; b=TEST_O',
    'Error "Cookie": a=1 ; b=TEST_O',
    'Error "Authorization": Custom TEST_O',
    'Error {"secret":"first\x60\\" TEST_R"} retry',
    'Error token=<REDACTED>TEST_S',
    'Error {\\"password\\":123456,\\"pin\\":123456,\\"csrf\\":TEST_P}',
    'Error token=Bearer "with spaces TEST_Q" app_secret=123456',
  ]) {
    const trace = '组织-a ' + line + '\nNext: 2\n    at resume (file:///app/start.mjs:15:3)\nOk: 1';
    for (const clean of [redactServerLog(trace), filterBytes(trace)]) {
      assert.doesNotMatch(clean, /TEST_|123456/);
      assert.match(clean, /组织-a Error [\s\S]*REDACTED/);
      assert.match(clean, /Next: 2\n    at resume .*start.mjs:15:3\)\nOk: 1$/);
    }
  }
});

test('structured log fields respect the same sensitive names as persisted records', () => {
  for (const name of ['github_token', 'modelKey', 'privateKey', 'csrf', 'sessionToken', 'pin', 'api_key',
    'app_ticket', 'app_secret', 'encrypt_key', 'verification_token', 'tenant_access_token', 'app_access_token',
    'user_access_token', 'feishu.app_ticket', 'lark-app-ticket', 'lark_app_ticket', 'lark.tenant_access_token']) {
    const trace = 'Error {"org":"组织-b","' + name + '":["Bearer a\\" ] TEST_F",\n{"value":"TEST_X"}],"status":503} retry\nNext';
    for (const clean of [redactServerLog(trace), filterBytes(trace)]) {
      assert.doesNotMatch(clean, /TEST_/);
      assert.match(clean, /组织-b[\s\S]*REDACTED[\s\S]*"status":503} retry\nNext$/);
    }
  }
});

test('diagnostics remove cookie arrays, folded headers and truncated or escaped values without losing context', () => {
  const lines = [
    'Error: org-a {"set-cookie":["id=ONE","sid=TWO"]}',
    'Error: Cookie: a=1\r\n  b=SECRET_1; other=SECRET_2\r\nOk: 1',
    'Authorization:\r\nCustom SECRET_1',
    'cookie: "a=1\\\n; b=SECRET_2"',
    '    at resume (file:///app/start.mjs:15:3)',
    '{"headers":{"cookie":"a=1; b=SECRET_2',
    '    at verify (file:///app/check.mjs:27:1)',
  ];
  const text = lines.join('\n');
  for (const clean of [redactServerLog(text), filterBytes(text)]) {
    assert.doesNotMatch(clean, /ONE|TWO|SECRET_[12]/);
    assert.match(clean, /org-a/);
    assert.match(clean, /Ok: 1/);
    assert.match(clean, /at resume .*start.mjs:15:3/);
    assert.match(clean, /at verify .*check.mjs:27:1/);
  }
  for (const line of lines) assert.doesNotMatch(redactServerLog(line), /ONE|TWO|SECRET_[12]/);
});

test('diagnostics mask every cookie and authorization value even after an exception prefix', () => {
  const trace = [
    'Error: org-1 Cookie: sid=hiddenFirst; other=hiddenSecond',
    'request Set-Cookie: a=hiddenThird; extra=hiddenFourth',
    'response Authorization: Bearer hiddenFifth',
    'request Cookie: "sid=hiddenSixth;\nother=hiddenLast"',
    '    at resume (file:///app/start.mjs:15:3)',
  ].join('\n');
  const clean = redactServerLog(trace);
  assert.doesNotMatch(clean, /hidden/);
  assert.match(clean, /org-1/);
  assert.match(clean, /at resume .*start.mjs:15:3/);
});

test('diagnostics preserve the failed step and scrub nested credentials and launch URLs', () => {
  const text = redactServerLog(JSON.stringify({ step: 'checkExecution', request: {
    token: 'hiddenToken', headers: { cookie: 'sid=hiddenId; session=hiddenSession' },
    url: 'http://127.0.0.1:4318/?token=hiddenLaunch', password: 'hiddenPassword',
  } }));
  assert.doesNotMatch(text, /hidden/);
  assert.equal(JSON.parse(text).step, 'checkExecution');
});
