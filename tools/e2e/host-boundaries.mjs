// 第二轮独立复核：仅在已停止的临时宿主注入 SQLite 故障。
import path from 'node:path'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { sandbox as dir } from './support/base.mjs'
import { startHost } from './support/host.mjs'
import { client, node, edge } from './support/workflow.mjs'
const n=(id,mod,config={})=>node(id,'text-tools/'+mod,config)
const data=(a,b,from='text')=>edge(a,from,b,'text_in')
const ctl=(a,b,label)=>({...edge(a,'route',b,'control'),kind:'control',label})
const cases=[
  ['budget',null,[n('upper','upper'),n('gate','loop_gate',{route:'retry'})],
    [data('seed','upper'),data('upper','gate'),{...ctl('gate','upper','retry'),loop:{max_iterations:2}}]],
  ['late','node.succeeded',[n('report','report')],[data('seed','report')]],
  ['cache','node.succeeded',[n('upper','upper')],[data('seed','upper')]],
  ['artifact','node.artifact',[n('report','report')],[data('seed','report')]],
  ['authorization','node.interaction_resolved',[n('gate','approve',{mode:'authorize'}),n('report','report')],
    [data('seed','gate'),data('gate','report','text_out')]],
  ['routing','control.signal',[n('choice','router',{route:'left'}),n('report','report')],
    [data('seed','report'),ctl('choice','report','left')]]
]
async function inspect([name,kind,nodes,edges]){
  const folder=path.join(dir,name)
  const start=()=>startHost(folder,{runtime:'auto_resume = false\n'})
  let host=await start()
  const mutate=sql=>{
    const db=new DatabaseSync(path.join(folder,'kemo.db'))
    try{db.exec(sql)}finally{db.close()}
  }
  try{
    let c=client(host.base)
    const {route}=await c.save('boundary '+name,[n('seed','constant',{value:name}),...nodes],edges)
    const target = {budget:'gate', artifact:'report', authorization:'gate', routing:'choice', late:'report',cache:'upper'}[name]
    const runs = []
    if(name==='cache'){
      const warm = await c.api(route+'/runs',{})
      await c.state(warm.run_id,'succeeded')
      runs.push(warm.run_id)
    }
    if(kind){
      await host.stop()
      mutate("CREATE TRIGGER test_fault BEFORE INSERT ON events WHEN json_extract(NEW.event_json,'$.type')='"+kind+"' AND json_extract(NEW.event_json,'$.node_id')='"+target+"' BEGIN SELECT RAISE(ABORT,'review fault'); END")
      host=await start()
      c=client(host.base)
    }
    const {run_id:id}=await c.api(route+'/runs',{})
    if(name==='authorization'){
      await c.state(id,'waiting_interaction')
      const ticket=(await c.events(id)).find(e=>e.type==='node.interaction_requested').payload.interaction_id
      await c.api('runs/'+id+'/interactions/'+ticket,{decision:{approved:true}})
    }
    const parent=await c.state(id,'failed')
    assert.equal(parent.error?.code,kind?'runtime_error':'LOOP_BUDGET_EXCEEDED')
    const before=(await c.api('runs/'+id+'/nodes')).nodes
    const sourceEvents=await c.events(id)
    if(kind)assert.ok(!sourceEvents.some(e=>e.type===kind && e.node_id===target))
    if(name==='cache')assert.ok(sourceEvents.some(e=>e.type==='node.cache_hit'))
    if(name==='late')assert.deepEqual((await c.api('assets')).assets,[])
    console.log(name,'parent',parent.error.code,before.map(n=>[n.node_id,n.state,n.attempt]))
    if(kind){
      await host.stop()
      mutate('DROP TRIGGER test_fault')
      host=await start()
      c=client(host.base)
    }
    const res=await fetch(host.base+'/api/runs/'+id+'/resume',{method:'POST',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(10000)})
    const reply=await res.json()
    assert.equal(res.status, 409, JSON.stringify(reply))
    assert.equal(reply.error.code, name === 'budget' ? 'loop_budget_exceeded' : 'checkpoint_invalid')
    assert.deepEqual((await c.api('runs')).runs.map(r=>r.run_id).sort(), [id,...runs].sort())
    assert.notEqual(before.find(n=>n.node_id===target)?.state,'succeeded')
    assert.ok(!sourceEvents.some(e=>e.type==='node.artifact'))
    if(name==='authorization')assert.ok(!sourceEvents.some(e=>e.node_id==='report'&&e.type==='node.started'))
    console.log(name,'blocked',reply.error.code,'no child, no delivery')
  }finally{await host.stop()}
}
for(const test of cases){
  try{await inspect(test)}catch(e){console.error(test[0],e);process.exitCode=1}
}

// 控制记录完整时允许连续恢复；删除信号或篡改继承集合时不得把下游当成跳过。
async function continuity() {
  const folder = path.join(dir, 'continuity')
  const start = () => startHost(folder, { runtime: 'auto_resume = false\n' })
  let host = await start()
  try {
    let c = client(host.base)
    const flow = await c.save('恢复分支', [
      n('seed', 'constant', {value: 'ok'}), n('choice', 'router', {route: 'left'}),
      n('gate', 'approve'), n('report', 'report'),
    ], [data('seed','gate'), ctl('choice','gate','left'), data('gate','report','text_out')])
    const launch = async () => (await c.api(flow.route + '/runs', {})).run_id
    const resume = async id => (await c.api('runs/' + id + '/resume', {})).run_id
    const cancel = async id => {
      await c.state(id, 'waiting_interaction')
      await c.api('runs/' + id + '/cancel', {})
      await c.state(id, 'cancelled')
    }
    const good = await launch()
    await cancel(good)
    const second = await resume(good)
    await cancel(second)
    const final = await resume(second)
    await c.state(final, 'waiting_interaction')
    const ticket = (await c.events(final)).find(e=>e.type==='node.interaction_requested').payload.interaction_id
    await c.api('runs/'+final+'/interactions/'+ticket,{decision:{approved:true}})
    await c.state(final,'succeeded')
    const events = await c.events(final)
    assert.deepEqual(events.filter(e=>e.type==='node.started').map(e=>e.node_id),['gate','report'])
    const files=events.filter(e=>e.type==='node.artifact')
    assert.equal(files.length,1)
    assert.match((await c.download(files[0])).toString(),/已批准：ok/)
    const lost=await launch()
    await cancel(lost)
    const previous=await launch()
    await cancel(previous)
    const changed=await resume(previous)
    await cancel(changed)
    await host.stop()
    const db=new DatabaseSync(path.join(folder,'kemo.db'))
    try {
      assert.equal(db.prepare("UPDATE events SET event_json=json_set(event_json,'$.payload.route','right') WHERE run_id=? AND json_extract(event_json,'$.type')='control.signal'").run(lost).changes,1)
      assert.equal(db.prepare("UPDATE events SET event_json=json_remove(event_json,'$.payload.activated_controls') WHERE run_id=? AND seq=1").run(changed).changes,1)
      assert.equal(db.prepare("UPDATE runs SET snapshot_json=json_set(snapshot_json,'$.nodes[3].config.file_name','changed') WHERE run_id=?").run(final).changes,1)
    } finally { db.close() }
    host=await start()
    c=client(host.base)
    for (const id of [lost,changed,final]) {
      const denied=await c.api('runs/'+id+'/resume',{},409)
      assert.equal(denied.error.code,'checkpoint_invalid')
    }
    assert.equal((await c.api('runs')).runs.length,6)
    console.log('PASS 两次接续仍交付一次；篡改路由、继承控制集合、报告目标均不新建运行')
  } finally { await host.stop() }
}
await continuity()
