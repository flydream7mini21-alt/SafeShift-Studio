import { useEffect, useMemo, useRef, useState } from 'react'

type Role = 'admin' | 'viewer' | 'proxy'
type Payload = Record<string, unknown>
type Status = 'new' | 'update' | 'missing' | 'hash_mismatch' | 'unchanged'
type Diff = { key:string;status:Status;before:Payload|null;after:Payload|null;before_hash:string|null;before_computed_hash:string|null;after_hash:string|null }
type Audit = { id:number;created_at:string;action:string;detail:string;actor:string;target_key:string|null;before:Payload|null;after:Payload|null }
type Backup = { id:number;plan_id:number|null;kind:string;created_at:string }
type Grant = { id:number;node_key:string;reason:string;created_at:string;expires_at:string;actor:string }
type State = { record_count:number;items:Diff[];summary:Record<Status,number>;audit:Audit[];backups:Backup[];dlq:{id:number;record_key:string;reason:string;status:string}[];grants:Grant[] }

const STATUS:Record<Status,string>={new:'新規',update:'更新',missing:'欠損',hash_mismatch:'ハッシュ不一致',unchanged:'変更なし'}
const NODE_LABEL:Record<string,string>={A:'データ整理',B:'確認',C:'公開'}

function prettyTime(value:string){return new Intl.DateTimeFormat('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(value))}
function hashShort(value:string|null){return value?`${value.slice(0,8)}…${value.slice(-4)}`:'—'}
function reasonFor(item:Diff){
  if(item.status==='hash_mismatch')return '保存されているハッシュと、現在の内容から再計算した値が一致しません。上書き前にデータの出所を確認してください。'
  if(item.status==='update')return '移行元の値が現行データと異なります。反映すると現行値を上書きします。'
  if(item.status==='new')return '移行元にだけ存在するレコードです。反映すると新しいレコードを追加します。'
  if(item.status==='missing')return '移行元に見つかりません。安全のため現行レコードは保持され、自動削除されません。'
  return '保存値と移行元の内容は一致しています。反映による変更はありません。'
}

export default function Workbench(){
  const hashParams=useMemo(()=>new URLSearchParams(window.location.hash.replace(/^#/,'')),[])
  const bootToken=hashParams.get('pass')
  const bootGrant=Number(hashParams.get('grant'))||null
  const [role,setRole]=useState<Role>(bootToken?'proxy':'viewer')
  const [proxyToken,setProxyToken]=useState<string|null>(bootToken)
  const [grantId,setGrantId]=useState<number|null>(bootGrant)
  const [data,setData]=useState<State|null>(null)
  const [selectedNode,setSelectedNode]=useState<string|null>(null)
  const [selectedKey,setSelectedKey]=useState<string|null>(null)
  const [planId,setPlanId]=useState<number|null>(null)
  const [applied,setApplied]=useState(false)
  const [reviewed,setReviewed]=useState<Set<string>>(new Set())
  const [reason,setReason]=useState('欠員のため、工程Bの確認作業を一時引き継ぐ')
  const [ttl,setTtl]=useState(30)
  const [grant,setGrant]=useState<Grant|null>(null)
  const [grantModal,setGrantModal]=useState(false)
  const [auditWho,setAuditWho]=useState('all')
  const [auditFilter,setAuditFilter]=useState('')
  const [auditDate,setAuditDate]=useState('')
  const [toast,setToast]=useState('')
  const [now,setNow]=useState(Date.now())
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const fileRef=useRef<HTMLInputElement>(null)

  async function api<T>(path:string,options:RequestInit={},asRole:Role=role,token:string|null=proxyToken):Promise<T>{
    const headers:Record<string,string>={'Content-Type':'application/json','X-Demo-Role':asRole}
    if(token)headers['X-Proxy-Token']=token
    const response=await fetch(path,{...options,headers:{...headers,...(options.headers as Record<string,string>|undefined)}})
    const body=await response.json().catch(()=>({})) as {detail?:string|{message?:string};error?:string}
    if(!response.ok){const detail=typeof body.detail==='string'?body.detail:body.detail?.message;throw Object.assign(new Error(detail||body.error||`HTTP ${response.status}`),{status:response.status})}
    return body as T
  }
  async function load(asRole:Role=role,token:string|null=proxyToken){
    try{const result=await api<State>('/api/state',{},asRole,token);setData(result);setError('')}
    catch(e){setError(e instanceof Error?e.message:'APIに接続できません。')}
  }
  useEffect(()=>{void load(role,proxyToken)},[role,proxyToken])
  useEffect(()=>{const timer=window.setInterval(()=>setNow(Date.now()),1000);return()=>window.clearInterval(timer)},[])
  useEffect(()=>{if(data&&!selectedKey){const preferred=data.items.find(x=>x.status==='hash_mismatch')||data.items.find(x=>x.status!=='unchanged');if(preferred)setSelectedKey(preferred.key)}},[data,selectedKey])
  useEffect(()=>{if(data&&grantId){const active=data.grants.find(x=>x.id===grantId);if(active)setGrant(active)}},[data,grantId])

  function flash(message:string){setToast(message);window.setTimeout(()=>setToast(''),3200)}
  const selected=data?.items.find(x=>x.key===selectedKey)||null
  const summary=data?.summary??{new:0,update:0,missing:0,hash_mismatch:0,unchanged:0}
  const impact=summary?summary.new+summary.update+summary.hash_mismatch:0
  const overwrites=summary?summary.update+summary.hash_mismatch:0
  const expiresMs=grant?new Date(grant.expires_at).getTime():0
  const secondsLeft=grant?Math.max(0,Math.floor((expiresMs-now)/1000)):0
  const grantActive=Boolean(grant&&secondsLeft>0&&role==='proxy'&&proxyToken)
  const mission=[selectedNode==='B',grantActive,Boolean(planId&&(reviewed.size>0||applied))]
  const activeStage=mission.findIndex(x=>!x)
  const changed=data?.items.filter(x=>x.status!=='unchanged')||[]
  const affected=new Set<string>()
  for(const item of changed){const direct=item.key==='usr_1001'?'A':item.key==='usr_1004'||item.key==='usr_1005'?'C':'B';affected.add(direct);if(direct==='A'){affected.add('B');affected.add('C')}if(direct==='B')affected.add('C')}
  const currentGrant=grant||((grantId&&data?.grants.find(x=>x.id===grantId))||null)
  const filteredAudit=(data?.audit||[]).filter(row=>{
    const actor=auditWho==='all'||(auditWho==='proxy'?row.actor.startsWith('proxy:'):row.actor===auditWho)
    const day=row.created_at.slice(0,10)
    const date=!auditDate||day===auditDate
    const text=[row.detail,row.action,row.target_key||'',JSON.stringify(row.before),JSON.stringify(row.after)].join(' ').toLowerCase()
    return actor&&date&&(!auditFilter||text.includes(auditFilter.toLowerCase()))
  }).slice(0,8)

  async function runDryRun(){setBusy(true);try{const result=await api<{plan_id:number}>('/api/dry-run',{method:'POST'});setPlanId(result.plan_id);setApplied(false);setReviewed(new Set());await load();flash(`Plan #${result.plan_id} を作成しました。影響範囲を確認してください。`)}catch(e){flash(e instanceof Error?e.message:'Dry-Runに失敗しました。')}finally{setBusy(false)}}
  async function importJson(file?:File){if(!file)return;setBusy(true);try{const parsed=JSON.parse(await file.text());const result=await api<{count:number}>('/api/incoming',{method:'POST',body:JSON.stringify(parsed)});setPlanId(null);await load();flash(`${result.count}件を比較元に取り込みました。`)}catch(e){flash(e instanceof Error?e.message:'JSONの取り込みに失敗しました。')}finally{setBusy(false);if(fileRef.current)fileRef.current.value=''}}
  async function issueGrant(){setBusy(true);try{const result=await api<{id:number;token:string;node_key:string;reason:string;created_at:string;expires_at:string;minutes:number}>('/api/proxy-grants',{method:'POST',body:JSON.stringify({node_key:`node-${selectedNode||'B'}`,reason,minutes:ttl})});setGrantId(result.id);setProxyToken(result.token);setRole('proxy');const newGrant:Grant={id:result.id,node_key:result.node_key,reason:result.reason,created_at:result.created_at,expires_at:result.expires_at,actor:'demo_viewer'};setGrant(newGrant);const url=new URL(window.location.href);url.hash=new URLSearchParams({grant:String(result.id),pass:result.token}).toString();window.history.replaceState(null,'',url.toString());const pack=`SafeShift Studio 引き継ぎ\n工程: ${NODE_LABEL[selectedNode||'B']} (${result.node_key})\n有効期限: ${prettyTime(result.expires_at)}（${result.minutes}分）\n理由: ${result.reason}\n代理パスURL: ${url.toString()}`;try{await navigator.clipboard.writeText(pack);flash('代理パスを発行し、引き継ぎパックをコピーしました。')}catch{flash('代理パスを発行しました。URLを共有してください。')}setGrantModal(false);await load('proxy',result.token)}catch(e){flash(e instanceof Error?e.message:'代理パスを発行できませんでした。')}finally{setBusy(false)}}
  async function testExpired(){if(!grantId||!proxyToken)return;setBusy(true);try{await api(`/api/proxy-grants/${grantId}/expire`,{method:'POST'},'proxy',proxyToken);try{await api('/api/dry-run',{method:'POST'},'proxy',proxyToken);flash('期限切れ後も通過しました。確認が必要です。')}catch(e){const status=(e as Error&{status?:number}).status;flash(status===403?'403確認成功: 期限切れ代理パスをAPIが拒否しました。':(e instanceof Error?e.message:'拒否を確認できませんでした。'))}await load('proxy',proxyToken)}catch(e){flash(e instanceof Error?e.message:'期限切れテストに失敗しました。')}finally{setBusy(false)}}
  async function applyPlan(){if(!planId||!data)return;if(!window.confirm(`影響${impact}件、上書き${overwrites}件を反映します。欠損は削除しません。Before/Afterを保存します。続けますか？`))return;setBusy(true);try{const result=await api<{applied:number;before_backup_id:number;after_backup_id:number}>(`/api/plans/${planId}/execute`,{method:'POST'});setApplied(true);await load();flash(`${result.applied}件を反映。Before #${result.before_backup_id} / After #${result.after_backup_id} を保全しました。`)}catch(e){flash(e instanceof Error?e.message:'反映に失敗しました。')}finally{setBusy(false)}}
  async function restoreBackup(backup:Backup){if(!window.confirm(`Backup #${backup.id} の状態に復元しますか？復元直前の状態も保全します。`))return;setBusy(true);try{await api(`/api/backups/${backup.id}/restore`,{method:'POST'});await load();flash(`Backup #${backup.id} を復元しました。`)}catch(e){flash(e instanceof Error?e.message:'復元できませんでした。')}finally{setBusy(false)}}
  async function resetDemo(){if(!window.confirm('比較データと代理パスを初期状態に戻します。現在のデータは新しいバックアップへ保全し、監査ログと過去のバックアップは残します。続けますか？'))return;setBusy(true);try{const result=await api<{safety_backup_id:number}>('/api/reset',{method:'POST'},'admin',null);setRole('viewer');setProxyToken(null);setGrantId(null);setGrant(null);setPlanId(null);setApplied(false);setReviewed(new Set());window.history.replaceState(null,'',window.location.pathname+window.location.search);await load('viewer',null);flash(`デモを初期化し、Backup #${result.safety_backup_id} に直前の状態を保全しました。`)}catch(e){flash(e instanceof Error?e.message:'初期化できませんでした。')}finally{setBusy(false)}}
  async function exportJson(){try{const result=await api<unknown>('/api/export');const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));const anchor=document.createElement('a');anchor.href=url;anchor.download='safeshift-masked-export.json';anchor.click();URL.revokeObjectURL(url);flash('マスキング済みJSONを保存しました。')}catch(e){flash(e instanceof Error?e.message:'保存に失敗しました。')}}
  async function retryDlq(id:number){try{const result=await api<{plan_id:number;message:string}>(`/api/dlq/${id}/retry`,{method:'POST'});setPlanId(result.plan_id);await load();flash(`${result.message} Plan #${result.plan_id}`)}catch(e){flash(e instanceof Error?e.message:'再確認に失敗しました。')}}

  if(!data)return <div className="grid min-h-screen place-items-center bg-[#f4f6f4] text-sm text-slate-500">{error||'SafeShift APIに接続しています…'}</div>
  return <div className="min-h-screen bg-[#f2f5f2] text-[#26372e]">
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 shadow-sm backdrop-blur"><div className="flex min-h-14 flex-wrap items-center justify-between gap-2 px-3 md:px-5"><div className="flex items-center gap-2"><span className="grid size-8 place-items-center rounded-lg bg-emerald-50 font-bold text-emerald-800">S</span><b className="text-xs">SafeShift Studio</b><span className="hidden rounded bg-emerald-50 px-2 py-1 text-[7px] tracking-wider text-emerald-700 sm:inline">DEMO ENV</span></div><div className="flex flex-wrap items-center gap-2"><span className="hidden text-[8px] text-slate-400 sm:inline">ロール</span><select className="rounded-md border border-slate-200 bg-white px-2 py-1.5 text-[9px]" value={role} onChange={e=>{const next=e.target.value as Role;if(next==='proxy'&&!proxyToken){flash('代理パスを発行してください。');return}setRole(next);if(next!=='proxy'){setProxyToken(null);setGrantId(null);setGrant(null)}}}><option value="viewer">Viewer / 閲覧</option><option value="admin">Admin / デモ管理者</option><option value="proxy" disabled={!proxyToken}>Proxy / 代理担当</option></select><span className={`rounded-full px-2 py-1 text-[8px] ${grantActive?'bg-emerald-50 text-emerald-700':role==='proxy'?'bg-rose-50 text-rose-700':'bg-slate-100 text-slate-500'}`}>{grantActive?`有効 ${String(Math.floor(secondsLeft/60)).padStart(2,'0')}:${String(secondsLeft%60).padStart(2,'0')}`:role==='proxy'?'期限切れ / 403':'権限パスなし'}</span><button className="rounded border border-slate-200 px-2 py-1.5 text-[8px] text-slate-600 disabled:opacity-40" disabled={role!=='admin'||busy} onClick={()=>void resetDemo()}>リセット</button></div></div>
      <div className="border-t border-slate-100 px-3 py-2 md:px-5"><div className="mb-1 flex items-center justify-between"><b className="text-[8px] font-medium text-slate-500">1分でわかる体験ミッション</b><span className="text-[7px] text-slate-400">{mission.filter(Boolean).length} / 3 完了</span></div><div className="grid grid-cols-3 gap-1">{['欠員ノードを選ぶ','期限付き代理パス','Dry-Run差分を確認'].map((title,i)=><button key={title} onClick={()=>{if(i===0)setSelectedNode('B');if(i===1)setGrantModal(true);if(i===2){setSelectedNode('B');document.getElementById('workspace')?.scrollIntoView({behavior:'smooth'})}}} className={`flex items-center gap-1.5 border-t-2 px-1 pt-1.5 text-left text-[7px] sm:text-[8px] ${mission[i]?'border-emerald-500 text-emerald-800':activeStage===i?'border-amber-500 text-amber-800':'border-slate-200 text-slate-400'}`}><span>{mission[i]?'✓':`0${i+1}`}</span>{title}</button>)}</div></div>
    </header>
    <div className="pc-grid">
      <aside className="pane left-pane"><div className="pane-heading"><div><small>PROCESS MAP</small><h2>工程フロー</h2></div><span className="rounded bg-slate-100 px-2 py-1 text-[7px] text-slate-500">DAG</span></div><p className="pane-caption">差分のある工程と後続工程をハイライト</p>
        <div className="dag-wrap">{(['A','B','C'] as const).map((node,index)=><div key={node} className="dag-block"><button onClick={()=>setSelectedNode(node)} className={`dag-node ${selectedNode===node?'selected':''} ${affected.has(node)?'affected':''} ${node==='B'?'vacant':''}`}><span className="dag-letter">{node}</span><span className="min-w-0"><b>{NODE_LABEL[node]}</b><small>{node==='A'?'入力データ整備':node==='B'?'担当者欠員・確認待ち':'反映前レビュー'}</small></span><i className={`node-state ${node==='B'?'warn':affected.has(node)?'impacted':'ok'}`}>{node==='B'?'欠員':affected.has(node)?'影響':'正常'}</i></button>{index<2&&<div className={`dag-edge ${affected.has(index===0?'B':'C')?'lit':''}`}><span>↓</span>{affected.has(index===0?'B':'C')&&<small>影響伝播</small>}</div>}</div>)}</div>
        <div className="mt-4 rounded-lg border border-amber-100 bg-amber-50/60 p-3"><b className="text-[9px] text-amber-900">工程B: 欠員ノード</b><p className="mt-1 text-[8px] leading-relaxed text-amber-800/80">確認担当が不在です。代理パスを発行すると、指定工程だけ期限付きで操作できます。</p><button className="mt-2 text-[8px] font-semibold text-emerald-800 underline" onClick={()=>{setSelectedNode('B');setGrantModal(true)}}>引き継ぎを始める →</button></div>
        <div className="mt-auto border-t border-slate-100 pt-3 text-[8px] text-slate-500"><div className="flex justify-between"><span>比較対象</span><b>{data.items.length} records</b></div><div className="mt-1 flex justify-between"><span>影響ノード</span><b>{affected.size} / 3</b></div></div>
      </aside>

      <main id="workspace" className="pane center-pane"><div className="pane-heading"><div><small>WORKSPACE · NODE {selectedNode||'—'}</small><h1>{selectedNode?`${NODE_LABEL[selectedNode]} の作業場`:'工程を選択してください'}</h1></div><span className={`status-pill ${planId?(applied?'new':'update'):'unchanged'}`}>{planId?`Plan #${planId} · ${applied?'APPLIED':'READY'}`:'サンプル比較済み / 未実行'}</span></div>
        <section className="work-status"><div><small>現在のステータス</small><b>{selectedNode==='B'?(grantActive?'代理担当が一時引き継ぎ中':'欠員 / 代理パス未発行'):selectedNode?`${NODE_LABEL[selectedNode]} · ${affected.has(selectedNode)?'差分の影響あり':'待機中'}`:'左の工程フローから工程Bを選ぶと作業を始められます。'}</b></div><span className={`status-pill ${grantActive?'new':'missing'}`}>{grantActive?'JIT ACTIVE':'NEEDS HANDOFF'}</span></section>
        <div className="permission-strip"><span className="permission-ok">閲覧 OK</span><span className={role==='admin'||grantActive?'permission-ok':'permission-need'}>編集 {role==='admin'?'管理者':grantActive?'代理パス有効':'代理パスが必要'}</span><span className="permission-block">失効後 API 403</span></div>
        <section className="grant-inline"><div><b className="text-[10px]">期限付き代理パス</b><p className="mt-1 text-[8px] text-slate-500">理由・工程・有効期限をセットにして引き継ぎパックを発行します。</p></div><div className="flex flex-wrap items-center gap-2"><span className="text-[8px] text-slate-500">{grantActive?`${currentGrant?.reason} · ${currentGrant?prettyTime(currentGrant.expires_at):''}`:'現在のロール: '+(role==='admin'?'デモ管理者':role==='proxy'?'代理担当':'閲覧')}</span><button className="btn-secondary" disabled={busy||role==='proxy'} onClick={()=>setGrantModal(true)}>代理パスを発行</button>{role==='proxy'&&grantActive&&<button className="btn-danger" disabled={busy} onClick={()=>void testExpired()}>期限切れをテスト（403）</button>}</div></section>
        {selectedNode==='B'?<><div className="impact-strip"><div><small>今回の影響件数</small><b>{impact}件</b></div><span className="impact-part">+{summary.new} 新規</span><span className="impact-part">~{summary.update} 更新</span><span className="impact-part bad">!{summary.hash_mismatch} ハッシュ不一致</span><span className={`danger-badge ${overwrites?'danger':'safe'}`}>{overwrites?`⚠ 上書き ${overwrites}件`:'✓ 破壊操作なし'}</span><span className="impact-part">削除 0件</span></div>
          {changed.length>0&&<div className="flow-alert"><b>後続工程に影響:</b> {affected.has('C')?'工程C「公開」へ影響が伝播します。':'差分は工程B内で完結します。'} DAGの矢印を確認してください。</div>}
          <div className="center-actions"><div><h2>Dry-Run / Before-After</h2><p>行を選ぶと右ペインに理由と値の差分が表示されます。</p></div><div className="flex gap-1.5"><button className="btn-secondary" disabled={role==='viewer'||busy} onClick={()=>fileRef.current?.click()}>JSONを取り込む</button><button className="btn-primary" disabled={role==='viewer'||busy} onClick={()=>void runDryRun()}>{planId?'差分を再計算':'Dry-Runを作成'}</button><input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={e=>void importJson(e.target.files?.[0])}/></div></div>
          <div className="diff-list">{data.items.map(item=><button key={item.key} onClick={()=>setSelectedKey(item.key)} className={`diff-item ${selectedKey===item.key?'current':''} ${item.status==='hash_mismatch'?'integrity-alert':''}`}><span className={`status-pill ${item.status}`}>{STATUS[item.status]}</span><b className="diff-key">{item.key}</b><span className="diff-note">{reasonFor(item)}</span><span className={`diff-hash ${item.before_hash!==item.before_computed_hash?'hash-bad':''}`}>{item.status==='hash_mismatch'?'保存値 ≠ 再計算値':item.status==='update'?'現行値を上書き':item.status==='new'?'新規追加':item.status==='missing'?'削除せず保持':'一致'}</span><span className="row-arrow">›</span></button>)}</div>
          <div className="mission-note">{role==='viewer'?'閲覧ロールは差分を参照できます。編集には期限付き代理パスかデモ管理者ロールが必要です。':grantActive?'代理パスの期限内です。期限切れテストでAPIの403拒否を確認できます。':'デモ管理者として操作中です。代理パスの動線は閲覧ロールへ切り替えて試してください。'}</div>
        </>:<div className="node-placeholder"><div className="node-placeholder-icon">{selectedNode||'?'}</div><h2>{selectedNode?NODE_LABEL[selectedNode]+' 工程':'工程を選択してください'}</h2><p>工程Bの欠員とDry-Run差分を使って、期限付き引き継ぎと影響伝播を体験できます。</p><button className="btn-primary" onClick={()=>setSelectedNode('B')}>工程Bの確認へ進む →</button></div>}
      </main>

      <aside className="pane right-pane"><div className="pane-heading"><div><small>DETAILS · HISTORY</small><h2>詳細・履歴</h2></div><button className="btn-secondary" onClick={()=>void exportJson()}>JSON保存</button></div>
        <section className="right-section"><div className="right-section-title"><b>選択中の差分</b>{selected&&<span className={`status-pill ${selected.status}`}>{STATUS[selected.status]}</span>}</div>{selected?<><p className="reason-callout">{reasonFor(selected)}</p><div className="json-diff"><JsonDiff title="Before" before={selected.before} after={selected.after}/></div><div className="hash-block"><div><span>保存済み</span><code title={selected.before_hash||''}>{hashShort(selected.before_hash)}</code></div><div className={selected.before_hash!==selected.before_computed_hash?'hash-bad':''}><span>再計算</span><code title={selected.before_computed_hash||''}>{hashShort(selected.before_computed_hash)}</code></div><div><span>移行元</span><code title={selected.after_hash||''}>{hashShort(selected.after_hash)}</code></div></div><label className="review-check"><input type="checkbox" checked={reviewed.has(selected.key)} onChange={e=>{const next=new Set(reviewed);e.target.checked?next.add(selected.key):next.delete(selected.key);setReviewed(next)}}/>この差分を確認済みにする</label></>:<p className="pane-caption">中央の差分行を選択してください。</p>}</section>
        <section className="right-section"><div className="right-section-title"><b>復元ポイント</b><span className="text-[7px] text-slate-400">Before / After</span></div>{data.backups.slice(0,4).map(backup=><div className="snapshot-row" key={backup.id}><span className={`snapshot-mark ${backup.kind==='before'?'blue':''}`}>{backup.kind==='before'?'←':backup.kind==='after'?'→':'↶'}</span><div><b>Backup #{backup.id} · {backup.kind}</b><small>{prettyTime(backup.created_at)}</small></div><button className="mini-action" disabled={busy||role==='viewer'} onClick={()=>void restoreBackup(backup)}>戻す</button></div>)}{!data.backups.length&&<p className="pane-caption">反映時にBefore/Afterを保全します。</p>}<p className="restore-hint">反映前の状態は監査ログにも残り、ここから復元できます。</p></section>
        <section className="right-section audit-mini"><div className="right-section-title"><b>監査ログ</b><span className="text-[7px] text-slate-400">最新500件</span></div><div className="audit-filter-row"><select value={auditWho} onChange={e=>setAuditWho(e.target.value)} aria-label="操作者で絞り込み"><option value="all">全操作者</option><option value="demo_admin">Admin</option><option value="demo_viewer">Viewer</option><option value="proxy">Proxy</option><option value="system">System</option></select><input type="date" value={auditDate} onChange={e=>setAuditDate(e.target.value)} aria-label="日付で絞り込み"/></div><input className="audit-search" value={auditFilter} onChange={e=>setAuditFilter(e.target.value)} placeholder="操作・ID・Before/Afterを検索"/><div className="audit-mini-list">{filteredAudit.map(row=><details key={row.id}><summary><span className="audit-dot"/><span className="audit-summary"><b>{row.action}</b><small>{row.actor.startsWith('proxy:')?'Proxy '+row.actor.slice(6):row.actor} · {prettyTime(row.created_at)}{row.target_key?` · ${row.target_key}`:''}</small></span></summary><p>{row.detail}</p>{(row.before||row.after)&&<div className="audit-values"><JsonMini title="Before" value={row.before}/><JsonMini title="After" value={row.after}/></div>}</details>)}</div></section>
        {data.dlq.filter(x=>x.status==='open').map(item=><button key={item.id} className="dlq-inline" disabled={role==='viewer'} onClick={()=>void retryDlq(item.id)}>再確認: {item.record_key} →</button>)}
      </aside>
    </div>
    <footer className="fixed-bar"><div><b>{planId?`Plan #${planId} · ${applied?'反映完了':'READY'}`:'Dry-Run未実行'}</b><span>影響 {impact}件 · 上書き {overwrites}件 · 削除 0件</span></div><button className="btn-primary" disabled={busy||role==='viewer'||applied||(!planId&&!selectedNode)} onClick={()=>planId?void applyPlan():void runDryRun()}>{role==='viewer'?'代理パスを発行して編集':applied?'反映済み':planId?'警告を確認して反映':'Dry-Runを実行'}　→</button></footer>
    {grantModal&&<div className="modal-backdrop" onClick={()=>setGrantModal(false)}><section className="grant-modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><small>JIT HANDOFF</small><h2>期限付き代理パスを発行</h2><p>工程・理由・期限をまとめて、引き継ぎ文をコピーします。</p></div><button className="close-modal" onClick={()=>setGrantModal(false)}>×</button></div><label>引き継ぐ工程<select value={selectedNode||'B'} onChange={e=>setSelectedNode(e.target.value)}><option value="A">工程A · データ整理</option><option value="B">工程B · 確認</option><option value="C">工程C · 公開</option></select></label><label>有効期限<select value={ttl} onChange={e=>setTtl(Number(e.target.value))}><option value={30}>30分</option><option value={120}>2時間</option></select></label><label>引き継ぎ理由<textarea value={reason} maxLength={240} onChange={e=>setReason(e.target.value)}/></label><p className="modal-warning">デモ用の代理パスです。URLを知っている人は期限内に操作できます。</p><div className="modal-actions"><button className="btn-secondary" onClick={()=>setGrantModal(false)}>戻る</button><button className="btn-primary" disabled={busy||reason.trim().length<4} onClick={()=>void issueGrant()}>発行して案内をコピー</button></div></section></div>}
    {toast&&<div role="status" className="toast-message">{toast}</div>}
  </div>
}

function JsonDiff({title,before,after}:{title:string;before:Payload|null;after:Payload|null}){
  const keys=[...new Set([...Object.keys(before||{}),...Object.keys(after||{})])]
  if(!keys.length)return <div className="json-panel"><b>{title}</b><p>{before?'値がありません':'新規レコード'}</p></div>
  return <div className="json-panel"><b>{title}</b>{keys.map(key=>{const oldValue=before?.[key],newValue=after?.[key],changed=JSON.stringify(oldValue)!==JSON.stringify(newValue);return <div key={key} className={`json-field ${changed?'changed':''}`}><span>{key}</span><code>{changed?`${oldValue===undefined?'—':String(oldValue)} → ${newValue===undefined?'—':String(newValue)}`:String(oldValue??'—')}</code></div>})}</div>
}
function JsonMini({title,value}:{title:string;value:Payload|null}){return <div><b>{title}</b><code>{value?JSON.stringify(value):'—'}</code></div>}
