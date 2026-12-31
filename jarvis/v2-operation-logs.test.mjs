import test from 'node:test'
import assert from 'node:assert/strict'
import { LogStore, computeTimelineStates, computeWallClockBuckets } from './operation-logs/store.mjs'
import { readFileSync as readTimelineFile } from 'node:fs'
import { JSDOM as TimelineDOM } from 'jsdom'

const timelineEpoch = 1700000000000
const timelineAt = ms => new Date(timelineEpoch + ms).toISOString()
const totalMs = values => Object.values(values).reduce((sum, value) => sum + value, 0)
function timelineArchive(t) {
  const store = new LogStore(':memory:')
  t.after(() => store.close())
  const trace = 'work:root:timeline'
  let n = 0
  function add(ms, event, { org = 'root', refs = {}, record, detail, role = 'worker', level = 'info', traceId = trace } = {}) {
    const result = store.append({ at: timelineAt(ms), event, organizationId: org, organizationName: '部门 ' + org,
      title: '进展', summary: event, refs, role, level, traceId, detail: detail ?? (record ? { record } : {}) }, 'clock-' + ++n)
    assert.ok(result.inserted)
  }
  return { add, read: () => store.timeline({ trace }), trace, store }
}

test('eight wall clock states conserve elapsed time with parallel work, clipped transfers and missing measurements', () => {
  const states = ['intake','routing','review','executing','waiting_children','waiting_slot_or_material','waiting_human','idle']
  const segments = states.map((state, i) => ({ state, from: i * 20, to: i * 20 + 20 }))
  const spans = [
    { from: 61, to: 78, kind: 'modelMs' }, { from: 65, to: 71, kind: 'toolMs' },
    { from: 68, to: 76, kind: 'toolMs' }, { from: 100, to: 105, kind: 'slotWaitMs' },
    { from: 104, to: 111, kind: 'waitingMaterialsMs' }, { from: 110, to: 120, kind: 'handoffWaitMs' },
  ]
  const input = { from: 0, to: 160, segments, spans }
  const actual = computeWallClockBuckets(input)
  assert.deepEqual(actual.intervals, computeTimelineStates(input))
  assert.deepEqual(actual.states, Object.fromEntries(states.map(state => [state, 20])))
  assert.equal(actual.buckets.modelMs, 6)
  assert.equal(actual.buckets.toolMs, 11)
  assert.equal(actual.buckets.slotWaitMs, 5)
  assert.equal(actual.buckets.waitingMaterialsMs, 6)
  assert.equal(actual.buckets.handoffWaitMs, 9)
  assert.equal(totalMs(actual.buckets), 160)
  assert.equal(totalMs(actual.percentages), 100)
  assert.equal(totalMs(actual.statePercentages), 100)
  assert.deepEqual(actual.intervals.map(i => i.isWorking), actual.intervals.map(i => i.to <= 80))
  const merged = computeWallClockBuckets({ from: 0, to: 173,
    segments: [...actual.intervals, { state: 'executing', from: 75, to: 94 }] })
  assert.equal(merged.buckets.unclassifiedMs, 13)
  assert.equal(merged.states.waiting_children, 6)
  assert.equal(totalMs(merged.states), 173)
  assert.equal(totalMs(merged.buckets), 173)
  assert.equal(totalMs(merged.percentages), 100)
  const instant = computeWallClockBuckets({ from: 4, to: 4, segments })
  assert.equal(totalMs(instant.percentages), 0)
})

test('the lifecycle trace closes the matching crashed router, keeps the restart gap idle and the next review separate', t => {
  t.mock.timers.enable({ apis: ['Date'], now: timelineEpoch + 4_000_000 })
  const { add, read } = timelineArchive(t)
  const refs = { sessionId: 's', historyId: 'h', nativeTurn: 1, pid: 123 }
  const resumed = 61 * 60_000
  add(0, 'turn/start', { role: 'router', refs })
  add(5, 'instance/exit', { traceId: 'lifecycle:root:1:1', role: 'runtime', refs: { pid: 124, timeBasis: 'source' } })
  add(20, 'instance/exit', { traceId: 'lifecycle:root:1:2', role: 'runtime', refs: { pid: 123, timeBasis: 'source' } })
  add(resumed, 'turn/start', { role: 'router', refs: { ...refs, nativeTurn: 2 } })
  add(resumed + 1, 'user/message', { role: 'router', refs: { ...refs, nativeTurn: 2, reviewRelay: 'review' } })
  add(resumed + 10, 'turn/end', { role: 'router', refs: { ...refs, nativeTurn: 2, reason: 'stop' } })
  const page = read()
  const [lane] = page.lanes
  assert.deepEqual(lane.segments.map(s => s.state), ['routing','idle','review'])
  assert.ok(lane.segments[0].missingEnd && lane.segments[0].inferredEnd && lane.segments[0].interrupted)
  assert.equal(page.wallClock.states.routing, 20)
  assert.equal(page.wallClock.states.review, 10)
  assert.equal(page.wallClock.states.idle, resumed - 20)
  assert.equal(page.totalDurationMs, resumed + 10)
  assert.equal(totalMs(page.wallClock.buckets), page.totalDurationMs)
  assert.deepEqual(page, read())
})

test('a first material receipt includes the measured wait and a same-trace stop closes open calls without inventing a return', t => {
  const { add, read } = timelineArchive(t)
  const refs = { sessionId: 's', historyId: 'h', nativeTurn: 1 }
  add(150, 'instance/process-runtime/material-pull/snapshot', { refs: { waitingMaterials: false, waitingMaterialsMs: 150 } })
  add(200, 'turn/start', { role: 'router', refs })
  add(230, 'tool/call', { role: 'router', refs: { ...refs, callId: 'open' } })
  add(250, 'instance/stop', { role: 'runtime' })
  add(1_000, 'turn/start', { refs: { ...refs, nativeTurn: 2 } })
  add(1_010, 'core/ticket/snapshot', { record: { ended: { outcome: 'completed', at: timelineAt(1_010) } } })
  add(1_020, 'turn/end', { refs: { ...refs, nativeTurn: 2, reason: 'stop' } })
  const page = read()
  assert.equal(page.startedAt, timelineAt(0))
  assert.equal(page.wallClock.buckets.waitingMaterialsMs, 150)
  assert.equal(page.wallClock.states.routing, 50)
  assert.equal(page.wallClock.states.idle, 800)
  assert.equal(page.health.openCommand, null)
  assert.equal(page.breakdown.toolMs, 0)
  assert.equal(page.lanes[0].segments.filter(s => s.missingEnd).length, 1)
})

test('an unanswered question stays out of stall time and parallel peak until the answer arrives', t => {
  t.mock.timers.enable({ apis: ['Date'], now: timelineEpoch + 400_000 })
  const { add, read } = timelineArchive(t)
  add(0, 'core/ticket/snapshot', { record: { id: 't', attention: { id: 'question' } } })
  const waiting = read()
  assert.equal(waiting.health.code, 'waiting_human')
  assert.equal(waiting.health.parallelPeak, 0)
  assert.equal(waiting.wallClock.buckets.waitingHumanMs, 400_000)
  assert.equal(waiting.wallClock.percentages.waitingHumanMs, 100)
  add(400_000, 'user/message', { role: 'jarvis' })
  t.mock.timers.tick(180_000)
  assert.equal(read().health.code, 'attention')
  t.mock.timers.tick(1)
  assert.equal(read().health.code, 'stalled')
  add(580_001, 'core/ticket/snapshot', { record: { waitingHuman: true } })
  t.mock.timers.tick(200_000)
  assert.equal(read().health.code, 'waiting_human')
})

test('department waits never inflate productive concurrency, errors retain the phase, measured waits survive aggregation', t => {
  t.mock.timers.enable({ apis: ['Date'], now: timelineEpoch + 120 })
  const { add, read } = timelineArchive(t)
  add(0, 'core/ticket/snapshot', { refs: { waitingHuman: true } })
  add(0, 'core/ticket/snapshot', { org: 'queue', record: { assignments: [{ state: 'pending' }] } })
  add(0, 'core/ticket/snapshot', { org: 'child', record: { state: 'idle' } })
  add(0, 'core/ticket/snapshot', { org: 'parent', record: { state: 'waiting_children' } })
  add(0, 'instance/process-runtime/material-pull/snapshot', { org: 'files', refs: { waitingMaterials: true } })
  assert.equal(read().health.parallelPeak, 0)
  add(40, 'turn/start', { org: 'active', role: 'router' })
  add(45, 'tool/result', { org: 'active', level: 'error' })
  add(60, 'core/decision/snapshot', { org: 'active', role: 'router', refs: { slotWaitMs: 7 } })
  add(75, 'core/decision/snapshot', { org: 'active', role: 'router', refs: { handoffWaitMs: 5 } })
  add(90, 'core/decision/snapshot', { org: 'active', role: 'router', refs: { waitingMaterialsMs: 4 } })
  const page = read()
  const lane = page.lanes.find(item => item.id === 'active')
  assert.equal(page.health.parallelPeak, 1)
  assert.equal(page.health.activeLaneCount, 1)
  assert.equal(lane.segments.length, 1)
  assert.equal(lane.segments[0].errors.length, 1)
  assert.equal(lane.wallClock.states.routing, 64)
  assert.equal(lane.wallClock.buckets.slotWaitMs, 7)
  assert.equal(lane.wallClock.buckets.handoffWaitMs, 5)
  assert.equal(lane.wallClock.buckets.waitingMaterialsMs, 4)
  for (const { wallClock, durationMs } of page.lanes) {
    assert.equal(totalMs(wallClock.buckets), durationMs)
    assert.equal(totalMs(wallClock.percentages), 100)
  }
  assert.equal(totalMs(page.wallClock.buckets), page.totalDurationMs)
  assert.equal(totalMs(page.wallClock.percentages), 100)
})

test('execution chart shows measured elapsed shares, activity and error evidence, and usage filters drill through to requests', async t => {
  const { add, read, trace } = timelineArchive(t)
  add(0, 'turn/start', { role: 'router' })
  add(10, 'core/ticket/snapshot', { record: { waitingHuman: true } })
  add(35, 'user/message', { role: 'jarvis' })
  add(50, 'tool/call', { refs: { callId: 'c' } })
  add(65, 'tool/result', { refs: { callId: 'c' } })
  add(85, 'core/decision/snapshot', { role: 'router', refs: { handoffWaitMs: 20 } })
  add(100, 'core/ticket/snapshot', { record: { ended: { outcome: 'completed', at: timelineAt(100) } } })
  const result = read()
  const labels = ['已自动恢复', '已被新进展覆盖', '等你处理', '待排查异常']
  const rows = ['recovered','superseded','awaiting_human','unresolved'].map((recoveryState, i) =>
    ({ id: i + 1, title: '记录', event: 'tool/result', role: 'worker', level: 'error', at: timelineAt(i), recoveryState,
      refs: { attribution: { workRef: 'JW-0001', ticketId: 'task' } } }))
  const frontend = name => readTimelineFile(new URL('./public/' + name, import.meta.url), 'utf8')
  const { window } = new TimelineDOM(frontend('index.html'), {
    url: 'http://logs.invalid/jarvis/#logs', runScripts: 'outside-only', pretendToBeVisual: true,
  })
  const doc = window.document
  const id = name => doc.getElementById(name)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  t.after(() => { window.operationLogsUI?.leave(); window.close() })
  let query
  window.jarvis = { state: { runtime: 'dsh' }, async api(path) {
    const url = new URL(path, window.location.href)
    if (url.pathname === '/api/logs/timeline') return result
    if (url.pathname === '/api/logs/usage') {
      query = url.searchParams
      return { items: [], nextCursor: null, total: 0, groupBy: query.get('groupBy'), sort: query.get('sort'),
        allocations: { unattributed: { requests: 1, totalTokens: 53 } },
        summary: { countedRequests: 0, missingRequests: 0, sharedRequests: 0, unverifiedRequests: 0,
          verifiedTotalTokens: 0, verifiedInputTokens: 0, verifiedOutputTokens: 0, verifiedCacheReadTokens: 0 } }
    }
    return { items: rows, total: rows.length, nextCursor: null, supportsModes: true,
      traces: [{ traceId: trace, title: '测试', latestAt: timelineAt(100), status: 'completed' }] }
  } }
  id('operation-logs-page').hidden = false
  window.eval(frontend('operation-logs.js'))
  window.operationLogsUI.enter()
  await tick()
  for (const label of labels) assert.ok(id('logs-list').textContent.includes(label))
  assert.match(id('logs-list').textContent, /工单 JW-0001/)
  doc.querySelector('[data-mode="timeline"]').click()
  await tick()
  const diagnosis = id('logs-tl-health').textContent
  assert.match(diagnosis, /工具执行 15%/)
  assert.match(diagnosis, /交接等待 20%/)
  assert.match(diagnosis, /等你回复或确认 25%/)
  assert.equal([...diagnosis.matchAll(/(\d+)%/g)].reduce((n,m) => n + Number(m[1]), 0), 100)
  assert.equal(doc.querySelector('[data-activity="toolMs"]').style.width, '15%')
  assert.ok(doc.querySelector('[data-state="waiting_human"]'))
  assert.match(doc.querySelector('.logs-tl-legend').textContent, /分派决策.*结果审核/)
  doc.querySelector('[data-mode="usage"]').click()
  await tick()
  const allocation = id('logs-usage-allocation')
  allocation.value = 'unattributed'
  allocation.dispatchEvent(new window.Event('change'))
  await tick()
  assert.equal(query.get('allocation'), 'unattributed')
  assert.equal(query.get('groupBy'), 'request')
  assert.match(id('logs-usage-summary').textContent, /未绑定具体事项的公共调用 1 次 · 53 Token/)
})

import { OperationLogs, rebuildOperationLogsAttribution } from './operation-logs/index.mjs'
import { parseQuery, classifyOperationError } from './operation-logs/store.mjs'
import { nativeHash } from './process-runtime/native-journal.mjs'
import { notificationText } from './dsh/gateway.mjs'

function attributionArchive(t) {
  const logs = new OperationLogs({}, {dataFile:':memory:'})
  logs.store=new LogStore(':memory:')
  t.after(()=>logs.store.close())
  const store=logs.store
  const org={organizationId:'root',organizationName:'集团'}
  let n=0
  function append(event, refs, {role='router',detail={},traceId='unassigned',at=timelineAt(n),level='info',attribution}={}) {
    assert.ok(store.append({...org,event,level,traceId,at,refs,detail,role,attribution,title:event},'source-'+(++n)).inserted)
    return n
  }
  function bind(role='router', sessionId='s') {
    return {...org,sessionId,role,historyId:nativeHash([sessionId]),refs:{}}
  }
  function emit(binding,seq,type,data,attribution) {
    const event={type,data,seq,time:timelineEpoch+seq,...(attribution && {attribution})}
    assert.ok(logs.sessionEvent(binding,event,true)?.inserted)
    return store.db.prepare('SELECT max(id) AS id FROM entries').get().id
  }
  function model(binding,seq,turn,attribution,total=11) {
    return emit(binding,seq,'assistant/message',{turn,step:seq,message:{source:{kind:'model',provider:'example',model:'example'}},
      usage:{inputTokens:10,outputTokens:1,totalTokens:total}},attribution)
  }
  return {store,logs,append,bind,emit,model}
}

import { Correlations } from './operation-logs/correlation.mjs'
import { Sources } from './operation-logs/sources.mjs'

function logFixture(t) {
  const archive=attributionArchive(t)
  archive.logs.links=new Correlations(archive.store)
  archive.logs.sources=new Sources(archive.logs)
  t.after(()=>archive.logs.sources.close())
  return archive
}

test('producer envelopes stay in the right department, history and turn, including the daily and router sources', t=>{
  const {store,logs,bind,emit,model}=logFixture(t)
  for(const role of ['jarvis','router']){
    const binding=bind(role,role),attribution={workRef:'work-'+role,instanceId:'root',ticketId:'t-'+role,assignmentId:'a',role}
    emit(binding,0,'turn/start',{turn:1})
    emit(binding,1,'user/message',{turn:1,role:'user',source:{kind:'superjarvis-process',instanceId:'root',attribution}})
    const id=model(binding,2,1)
    assert.deepEqual(store.detail(id).refs.attribution,attribution)
    assert.equal(store.detail(id).traceId,'work:root:work-'+role)
    assert.equal(store.usage({ticketId:'t-'+role}).summary.verifiedTotalTokens,11)
    const foreign=model(binding,3,2,{...attribution,instanceId:'other'})
    assert.equal(store.detail(foreign).refs.workRef,undefined)
    emit(binding,4,'user/message',{turn:3,source:{kind:'user',attribution},content:[{type:'text',text:JSON.stringify({attribution})}]})
    assert.equal(store.detail(model(binding,5,3)).refs.attribution,undefined)
    assert.equal(store.detail(model({...binding,historyId:'other-'+role},6,1)).refs.workRef,undefined)
  }
  const attribution={instanceId:'root',role:'router',workRef:'W',ticketId:'T'}
  logs.sources.processRow({key:'process-runtime:request:1',value:JSON.stringify({role:'router',attribution})},bind())
  assert.equal(store.list(parseQuery({trace:'work:root:W'})).total,1)
})

test('historical replay checks the native admission, ticket, assignment and sequence before charging worker help or a ready notification', t=>{
  const {append,store,bind,model,emit}=logFixture(t),binding=bind()
  const refs={sessionId:'s',ticketId:'ticket'}
  const role='router',trace='work:root:historic'
  append('core/ticket/snapshot',{ticketId:refs.ticketId},{role:'worker',traceId:trace,
    detail:{record:{id:'ticket',assignments:[{id:'assignment'}]}}})
  function send(kind,turn,assignment='assignment',corrupt=false) {
    const requestId=nativeHash(kind+turn).slice(0,32)
    const input={sessionId:'s',requestId,mode:'steer',text:JSON.stringify({kind,ticket_id:refs.ticketId,assignment_id:assignment})}
    const id=nativeHash([input.sessionId,requestId])
    append('instance/native-delivery/snapshot',{sessionId:'s',deliveryId:id},{role,
      detail:{record:{id,input,hash:corrupt?'wrong':nativeHash(input),state:'acknowledged',authority:{role:'orchestrator'}}}})
    const seq=turn*10
    emit(binding,seq,'turn/start',{turn})
    emit(binding,seq+1,'user/message',{role:'user',turn,id:'dsh-superagent:'+requestId,
      source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text:input.text}]})
    return model(binding,seq+2,turn)
  }
  const first=send('worker_help',1),second=send('department_ready',2)
  const bad=send('worker_help',3,'not-the-assignment'),forged=send('department_ready',4,'assignment',true)
  const before=store.db.prepare('SELECT * FROM entries ORDER BY id').all()
  const report=rebuildOperationLogsAttribution(store)
  assert.equal(report.allocations.exclusive.totalTokens,22)
  assert.equal(report.allocations.unattributed.totalTokens,22)
  for(const id of [first,second]){
    assert.equal(store.detail(id).traceId,trace)
    assert.equal(store.detail(id).refs.attribution.assignmentId,'assignment')
    assert.ok(store.list(parseQuery({trace})).items.some(row=>row.id===id))
    assert.ok(store.list(parseQuery({trace:'ticket:root:ticket'})).items.some(row=>row.id===id))
  }
  for(const id of [bad,forged])assert.equal(store.detail(id).attributionBucket,'unattributed')
  assert.deepEqual(store.db.prepare('SELECT * FROM entries ORDER BY id').all(),before)
  assert.equal(store.rebuildOperationLogsAttribution().changedTurns,0)
  store.db.exec("DELETE FROM entries WHERE event='core/ticket/snapshot'")
  assert.equal(store.rebuildOperationLogsAttribution().allocations.exclusive.requests,0)
  assert.equal(store.detail(first).attributionBucket,'unattributed')
})

test('legacy candidate and resume relays cannot cross a scoped session department or work reference', t=>{
  const {append,store,bind,emit,model}=logFixture(t)
  const traceId='work:parent:JW-7'
  append('core/ticket/snapshot',{ticketId:'child'},{role:'worker',traceId,detail:{record:{
    id:'child',origin:{triggerId:'trigger'},mandate:{basis:{via:'delegation',delegation:{delegationId:'child/work'}}},
  }}})
  const send=(sessionId,kind)=>{
    const binding=bind('router',sessionId),requestId=nativeHash([kind,sessionId]).slice(0,32)
    const input={sessionId,requestId,mode:'steer',text:JSON.stringify({kind,trigger_id:'trigger'})}
    const id=nativeHash([sessionId,requestId])
    append('instance/native-delivery/snapshot',{sessionId,deliveryId:id},{detail:{record:{
      id,input,hash:nativeHash(input),state:'acknowledged',authority:{role:'orchestrator'},
    }}})
    emit(binding,0,'turn/start',{turn:1})
    emit(binding,1,'user/message',{turn:1,role:'user',id:'dsh-superagent:'+requestId,
      source:{kind:'dsh-superagent',form:'relay'},content:[{type:'text',text:input.text}]})
    return model(binding,2,1)
  }
  const good=[send('legacy','candidate'),send('router/root/child%2Fwork/e1','candidate'),send('router/root/JW-7/e1','resume_candidate')]
  const bad=[send('router/other/child%2Fwork/e1','candidate'),send('router/root/other/e1','resume_candidate'),
    send('router/root/%xx/e1','candidate')]
  const result=store.rebuildOperationLogsAttribution()
  for(const id of good)assert.equal(store.detail(id).traceId,traceId)
  for(const id of bad)assert.equal(store.detail(id).attributionBucket,'unattributed')
  assert.deepEqual(result.allocations.exclusive,{requests:3,totalTokens:33})
  assert.deepEqual(result.allocations.unattributed,{requests:3,totalTokens:33})
})

function explicitRouter(t,defaultForm) {
  const {append,store,logs,bind,emit,model}=logFixture(t)
  const sessionId='router/root/JW-7/e1',binding=bind('router',sessionId)
  const owner={role:'router',instanceId:'root',workRef:'JW-7',ticketId:'one',assignmentId:'a'}
  for(const id of ['one','two'])append('core/ticket/snapshot',{ticketId:id},{role:'worker',traceId:'work:root:JW-7',
    detail:{record:{id,origin:{triggerId:'trigger-'+id},assignments:[{id:'a'},{id:'b'}]}}})
  let turn=0
  const send=({saved=owner,ack=owner,explicit=owner,corrupt=false,card,form=defaultForm}={})=>{
    const seq=++turn*3,requestId='logical-'+turn
    const nativeRequestId=nativeHash([sessionId,requestId,String(turn)]).slice(0,32)
    if(saved)logs.sources.processRow({key:'router:request:'+nativeHash(['root',requestId]).slice(0,32),
      value:JSON.stringify({...saved,requestId,sessionId,routerRequestSeq:turn,epoch:1})},binding)
    const input={sessionId,requestId:nativeRequestId,text:card?JSON.stringify(card):'核对进度',
      mode:form==='relay'?'steer':{inject:'进度'},attribution:ack}
    const id=nativeHash([sessionId,nativeRequestId])
    append('instance/native-delivery/snapshot',{sessionId,deliveryId:id},{detail:{record:{
      id,input,hash:nativeHash(input),state:'acknowledged',authority:{role:'orchestrator'},
    }}})
    emit(binding,seq,'turn/start',{turn})
    emit(binding,seq+1,'user/message',{turn,role:'user',id:'dsh-superagent:'+nativeRequestId,
      source:{kind:'dsh-superagent',form},content:[{type:'text',text:corrupt?'不同内容':input.text}]},explicit)
    return model(binding,seq+2,turn)
  }
  return {send,store,owner}
}

for(const form of ['relay','notice']) test('explicit router '+form+' ownership must agree with the saved request and acknowledged delivery',t=>{
  const {send,store,owner}=explicitRouter(t,form)
  const card=form==='relay'?{kind:'worker_help',ticket_id:'one',assignment_id:'a'}:{ticket_ended:{ticket_id:'one'}}
  const good=[send(),send({saved:null}),send({ack:null}),send({card,saved:null,ack:null})]
  const other={...owner,ticketId:'two'}
  const bad=[send({explicit:other}),send({saved:other}),send({ack:other}),send({ack:{...owner,assignmentId:'b'}}),
    send({explicit:{...owner,assignmentId:'b'}}),send({corrupt:true}),send({explicit:{...owner,instanceId:'other'}}),
    send({card,saved:null,ack:null,explicit:other}),send({card:{kind:'result_review'},saved:null,explicit:other})]
  const result=store.rebuildOperationLogsAttribution()
  for(const id of good)assert.equal(store.detail(id).refs.ticketId,'one')
  for(const id of bad)assert.equal(store.detail(id).attributionBucket,'unattributed')
  assert.equal(result.allocations.exclusive.requests,good.length)
  assert.equal(result.allocations.unattributed.requests,bad.length)
  assert.equal(store.rebuildOperationLogsAttribution().changedTurns,0)
})

for(const [kind,build] of [
  ['candidate',id=>({kind:'candidate',trigger_id:'trigger-'+id})],
  ['resume_candidate',id=>({kind:'resume_candidate',trigger_id:'trigger-'+id})],
  ['worker_attention',id=>({kind:'worker_attention',ticket:{ticket_id:id}})],
  ['worker_report',id=>({kind:'worker_report',ticket:{ticket_id:id},trigger_id:'trigger-'+id})],
  ['ticket_ended',id=>({ticket_ended:id})],
]) test('explicit router ownership must agree with the '+kind+' card even on the same work', t=>{
  const {send,store}=explicitRouter(t,kind==='ticket_ended'?'notice':'relay')
  const good=[send({card:build('one')}),send({card:build('one'),saved:null,ack:null})]
  const bad=[send({card:build('two')}),send({card:build('two'),saved:null,ack:null}),
    send({card:build('two'),form:kind==='ticket_ended'?'relay':'notice'})]
  if(kind==='candidate')bad.push(send({card:{...build('one'),batch:[build('two')]}}))
  if(kind==='worker_report'||kind==='worker_attention')bad.push(send({card:{...build('one'),trigger_id:'trigger-two'}}))
  if(kind==='worker_attention')bad.push(send({card:{...build('one'),ticket_id:'two'}}))
  const {allocations}=store.rebuildOperationLogsAttribution()
  for(const id of good)assert.equal(store.detail(id).refs.ticketId,'one')
  for(const id of bad)assert.equal(store.detail(id).attributionBucket,'unattributed')
  assert.equal(allocations.exclusive.requests,good.length)
  assert.equal(allocations.unattributed.requests,bad.length)
  assert.equal(store.rebuildOperationLogsAttribution().changedTurns,0)
})

test('gateway delivery replay requires the exact session, generation, delivery ID, body and an admitted manifest', t=>{
  const {append,store,bind,model,emit}=logFixture(t),binding=bind('jarvis')
  binding.refs={conversationId:'conversation',generation:1}
  for (const [i,variant] of ['single','batch','unadmitted','different','wrong-body'].entries()){
    const deliveryId='batch-'+i
    const events=(variant==='batch'?['A','B']:['A']).map(workRef=>({workRef,kind:'progress',text:'处理进展',conversationId:'conversation'}))
    const record={...binding.refs,events,deliveryId,state:variant==='unadmitted'?'reserved':'admitted',
      sessionId:variant==='different'?'other':'s'}
    append('gateway/deliveries/snapshot',{deliveryId},{role:'gateway',detail:{record}})
    emit(binding,i*3,'user/message',{turn:i,role:'user',id:'jarvis-gateway:'+deliveryId,
      source:{kind:'jarvis-gateway',form:'relay',deliveryId},
      content:[{type:'text',text:notificationText(record)+(variant==='wrong-body'?'!':'')}]})
    model(binding,i*3+1,i)
  }
  const result=store.rebuildOperationLogsAttribution()
  assert.deepEqual(result.allocations.exclusive,{requests:1,totalTokens:11})
  assert.deepEqual(result.allocations.shared,{requests:1,totalTokens:11})
  assert.deepEqual(result.allocations.unattributed,{requests:3,totalTokens:33})
  assert.equal(store.usage({workRef:'A'}).summary.verifiedTotalTokens,11)
  assert.equal(store.usage({workRef:'B'}).summary.verifiedTotalTokens,0)
  assert.equal(store.usage({groupBy:'request',allocation:'unattributed'}).total,3)
  assert.equal(store.usage({groupBy:'request'}).summary.verifiedTotalTokens,55)
})

test('a dirty request does not hide unrelated later verified requests in list, detail, usage or timeline', t=>{
  const {store,bind,model}=logFixture(t),binding=bind('worker')
  binding.refs={ticketId:'t',workRef:'w'}
  const first=model(binding,0,0),bad=model(binding,1,1,undefined,90),last=model(binding,2,2)
  assert.equal(store.usage({groupBy:'request',allocation:'unverified'}).items[0].latestId,bad)
  store.db.prepare('INSERT INTO usage_dirty VALUES (?)').run(first)
  assert.equal(store.detail(last).modelUsage.usage.totalTokens,11)
  assert.equal(store.timeline({trace:'work:root:w'}).breakdown.verifiedTotalTokens,11)
  const page=store.usage({groupBy:'request'})
  assert.equal(page.allocations.exclusive.totalTokens,22)
  assert.equal(page.allocationByEntry[last],'exclusive')
  assert.equal(page.allocations.unverified.requests,1)
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM usage_allocations').get().n,3)
  assert.equal(store.list(parseQuery({})).items.find(row=>row.id===last).modelUsage.usage.totalTokens,11)
  assert.throws(()=>store.usage({allocation:'suspicious'}))
})

test('four recovery states use subsequent evidence from the same operation, never a sibling or a previous attempt',t=>{
  const {append,store}=logFixture(t)
  const refs={ticketId:'one',assignmentId:'a',sessionId:'s',nativeTurn:2,historyId:'h',sessionSeq:1}
  const fail=(ticketId,seq)=>append('assistant/attempt',{...refs,sessionSeq:seq,ticketId},{level:'error',at:timelineAt(seq)})
  const first=fail('one',1),second=fail('two',3),third=fail('three',5),fourth=fail('four',7)
  append('assistant/message',{...refs,sessionSeq:2},{at:timelineAt(2),
    detail:{sessionEvent:{data:{message:{source:{kind:'model'}}}}}})
  append('core/ticket/snapshot',{ticketId:'two'},{at:timelineAt(8),role:'worker',
    detail:{record:{id:'two',ended:{outcome:'completed',at:timelineAt(8)}}}})
  append('core/ticket/snapshot',{ticketId:'three'},{at:timelineAt(9),role:'worker',
    detail:{record:{id:'three',attention:{id:'question'}}}})
  const expected=['recovered','superseded','awaiting_human','unresolved']
  assert.deepEqual([first,second,third,fourth].map(id=>store.detail(id).recoveryState),expected)
  assert.deepEqual(store.db.prepare('SELECT recoveryState FROM v_classified_errors ORDER BY id').all().map(r=>r.recoveryState),expected)
  assert.deepEqual(store.list(parseQuery({level:'error'})).items.map(r=>r.recoveryState).reverse(),expected)
  assert.equal(classifyOperationError(store.detail(first),[{...store.detail(second),level:'info',event:'turn/end',data:{reason:{kind:'stop'}}}]),'unresolved')
})

for (const [variant,nativeRequestId] of [
  ['legacy',undefined],
  ['first attempt with native relay',nativeHash(['router-retry:review:1']).slice(0,32)],
  ['invalid saved ID','invalid'],
]) test(`the saved router request and matching native delivery bind only the calls after the relay (${variant})`,t=>{
  const {append,store,logs,bind,emit,model}=logFixture(t)
  const sessionId='router/root/work%2F42/e1',workRef='work/42',binding=bind('router',sessionId)
  const row={instanceId:'root',requestId:'logical',workRef,epoch:1,routerRequestSeq:7,sessionId,ticketId:'T',assignmentId:'A',
    state:'active',attempt:1,nativeRequestId}
  const name='router:request:'+nativeHash(['root',row.requestId]).slice(0,32)
  const requestId=variant==='first attempt with native relay'?nativeRequestId:nativeHash([sessionId,row.requestId,'7']).slice(0,32)
  const input={requestId,sessionId,mode:'steer',text:'分派请求'}
  const id=nativeHash([sessionId,requestId])
  logs.sources.processRow({key:name,value:JSON.stringify(row)},binding)
  emit(binding,0,'turn/start',{turn:0})
  const early=model(binding,1,0)
  emit(binding,2,'user/message',{turn:0,id:'dsh-superagent:'+requestId,role:'user',source:{kind:'dsh-superagent',form:'relay'},
    content:[{type:'text',text:input.text}]})
  const late=model(binding,3,0)
  assert.equal(store.rebuildOperationLogsAttribution().allocations.exclusive.requests,0)
  append('instance/native-delivery/snapshot',{sessionId,deliveryId:id},{detail:{record:{id,input,hash:nativeHash(input),
    authority:{role:'orchestrator'},state:'acknowledged'}}})
  assert.equal(store.rebuildOperationLogsAttribution({ifDirty:true}).allocations.exclusive.requests,1)
  assert.equal(store.detail(early).refs.workRef,undefined)
  assert.deepEqual(store.detail(late).refs.attribution,{role:'router',instanceId:'root',workRef,ticketId:'T',assignmentId:'A'})
  assert.equal(store.rebuildOperationLogsAttribution({ifDirty:true}),undefined)
  assert.equal(store.usage({groupBy:'request',ticketId:'T'}).summary.verifiedTotalTokens,11)
})

test('a late daily request can identify an earlier user message without trusting a work reference from its text',t=>{
  const {store,logs,bind,emit,model}=logFixture(t),binding=bind('jarvis')
  const attribution={instanceId:'root',role:'jarvis',workRef:'daily',ticketId:'T'}
  emit(binding,0,'turn/start',{turn:1})
  emit(binding,1,'user/message',{turn:1,source:{kind:'user',rpcId:'rpc',attribution:{...attribution,workRef:'other'}}})
  const request=model(binding,2,1)
  assert.equal(store.rebuildOperationLogsAttribution().allocations.unattributed.requests,1)
  logs.links.userRequest('root',{id:'user-id',requestId:'rpc',conversationId:'conv',attribution})
  assert.equal(store.rebuildOperationLogsAttribution({ifDirty:true}).allocations.exclusive.requests,1)
  assert.equal(store.detail(request).refs.workRef,'daily')
})

test('a restart recovers a saved start envelope only in the matching turn and history, after its sequence',t=>{
  const {store,logs,bind,emit,model}=logFixture(t),binding=bind('router','persistent')
  const attribution={instanceId:'root',role:'router',workRef:'persisted',ticketId:'T'}
  emit(binding,5,'turn/start',{turn:2},attribution)
  logs.links=new Correlations(store)
  assert.equal(store.turnContext(binding.sessionId,2,4,binding.historyId),undefined)
  assert.equal(store.turnContext(binding.sessionId,2,6,'other'),undefined)
  assert.equal(store.turnContext(binding.sessionId,3,6,binding.historyId),undefined)
  assert.deepEqual(store.detail(model(binding,6,2)).refs.attribution,attribution)
})

test('a pending page of earlier requests does not exclude the verified tail from group totals',t=>{
  const {store,bind,model}=logFixture(t),binding=bind('worker')
  binding.refs={ticketId:'tail',workRef:'tail'}
  store.db.exec('BEGIN')
  for(let seq=0;seq<150;seq++)model(binding,seq,seq)
  const last=model(binding,150,150)
  store.db.exec('COMMIT')
  store.rebuildOperationLogsAttribution()
  store.db.prepare('INSERT INTO usage_dirty SELECT entry_id FROM usage_facts WHERE entry_id<?').run(last)
  const page=store.usage({groupBy:'request',ticketId:'tail',limit:'200'})
  const pending=store.db.prepare('SELECT count(*) n FROM usage_dirty').get().n
  assert.ok(pending>0)
  assert.equal(page.allocations.exclusive.requests,151-pending)
  assert.equal(page.summary.verifiedTotalTokens,(151-pending)*11)
  assert.equal(page.allocationByEntry[last],'exclusive')
  assert.equal(store.detail(last).modelUsage.usage.totalTokens,11)
  assert.equal(store.timeline({trace:'work:root:tail'}).breakdown.verifiedTotalTokens,(151-pending)*11)
})
