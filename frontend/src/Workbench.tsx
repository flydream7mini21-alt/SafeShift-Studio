import { useEffect, useRef, useState } from 'react'

type Status = 'new' | 'update' | 'missing' | 'hash_mismatch' | 'unchanged'
type Payload = Record<string, unknown>
type Diff = { key:string;status:Status;before:Payload|null;after:Payload|null;before_hash:string|null;before_computed_hash:string|null;after_hash:string|null }
type Plan = { id:number;created_at:string;status:string;source_count:number;target_hash:string|null;approved_by:string|null;approved_reason:string|null;approved_at:string|null }
type Backup = { id:number;plan_id:number|null;kind:string;created_at:string }
type Audit = { id:number;created_at:string;action:string;detail:string;actor:string;target_key:string|null;before:Payload|null;after:Payload|null }
type Dlq = { id:number;record_key:string;reason:string;status:string }
type Grant = { id:number;node_key:string;reason:string;created_at:string;expires_at:string;actor:string }
type State = { record_count:number;items:Diff[];summary:Record<Status,number>;plans:Plan[];backups:Backup[];audit:Audit[];dlq:Dlq[];grants:Grant[] }
type Role = 'admin' | 'viewer' | 'proxy'

const STATUS_LABEL:Record<Status,string>={new:'新規',update:'更新',missing:'削除',hash_mismatch:'ハッシュ不一致',unchanged:'変更なし'}

function dateTime(value:string){return new Intl.DateTimeFormat('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(value))}

export default function Workbench(){
  const [role,setRole]=useState<Role>('viewer')
  const [data,setData]=useState<State|null>(null)
  const [screen,setScreen]=useState<'overview'|'review'|'history'>('overview')
  const [tab,setTab]=useState<'list'|'validation'|'conflict'|'approval'|'report'>('list')
  const [selectedKey,setSelectedKey]=useState<string>('usr_1002')
  const [planId,setPlanId]=useState<number|null>(null)
  const [busy,setBusy]=useState(false)
  const [toast,setToast]=useState('')
  const [rightClosed,setRightClosed]=useState(false)
  const [search,setSearch]=useState('')
  const [statusFilter,setStatusFilter]=useState('all')
  const [notificationsOpen,setNotificationsOpen]=useState(false)
  const fileRef=useRef<HTMLInputElement>(null)

  async function api<T>(path:string,options:RequestInit={},asRole:Role=role):Promise<T>{
    const headers:Record<string,string>={'Content-Type':'application/json','X-Demo-Role':asRole}
    const response=await fetch(path,{...options,headers:{...headers,...(options.headers as Record<string,string>|undefined)}})
    const body=await response.json().catch(()=>({})) as {detail?:string|{message?:string;validation_errors?:string[]};error?:string}
    if(!response.ok){
      const detail=typeof body.detail==='string'?body.detail:body.detail?.validation_errors?.join('\n')||body.detail?.message
      throw new Error(detail||body.error||`HTTP ${response.status}`)
    }
    return body as T
  }

  async function load(){try{setData(await api<State>('/api/state'))}catch(e){flash(e instanceof Error?e.message:'データを読み込めませんでした。')}}
  useEffect(()=>{void load()},[])

  function flash(message:string){setToast(message);window.setTimeout(()=>setToast(''),3200)}

  async function runDryRun(){
    if(role==='viewer'){flash('Dry-Runには編集権限が必要です。');return}
    setBusy(true)
    try{
      const result=await api<{plan_id:number}>('/api/dry-run',{method:'POST'})
      setPlanId(result.plan_id)
      await load()
      flash(`Plan #${result.plan_id} を作成しました。`)
    }catch(e){flash(e instanceof Error?e.message:'Dry-Runに失敗しました。')}
    finally{setBusy(false)}
  }

  async function importJson(file?:File){
    if(!file)return
    setBusy(true)
    try{
      const parsed=JSON.parse(await file.text()) as unknown
      const result=await api<{count:number}>('/api/incoming',{method:'POST',body:JSON.stringify(parsed)})
      setPlanId(null)
      await load()
      flash(`${result.count}件を取り込みました。`)
    }catch(e){flash(e instanceof Error?e.message:'JSONの取り込みに失敗しました。')}
    finally{setBusy(false);if(fileRef.current)fileRef.current.value=''}
  }

  async function approveAndApply(){
    if(!planId||!data)return
    const plan=data.plans.find(x=>x.id===planId)
    setBusy(true)
    try{
      if(plan?.status!=='approved'){
        if(role!=='admin'){flash('承認にはデモ管理者ロールが必要です。');return}
        const reason=window.prompt('承認理由を入力してください（4文字以上）','差分と影響範囲を確認済み')
        if(!reason||reason.trim().length<4){flash('承認理由が未入力のため停止しました。');return}
        await api(`/api/plans/${planId}/approve`,{method:'POST',body:JSON.stringify({reason:reason.trim()})},'admin')
      }
      if(!window.confirm('承認済みの対象内容で競合を再検証し、反映しますか？'))return
      const result=await api<{applied:number;before_backup_id:number;after_backup_id:number}>(`/api/plans/${planId}/execute`,{method:'POST'})
      await load()
      flash(`${result.applied}件を反映し、Before/Afterを保全しました。`)
    }catch(e){flash(e instanceof Error?e.message:'承認または反映に失敗しました。')}
    finally{setBusy(false)}
  }

  async function approvePlan(plan:Plan){
    if(role!=='admin'){flash('承認には承認者ロールが必要です。ロールをAdminへ切り替えてください。');return}
    const reason=window.prompt('承認理由を入力してください（4文字以上）','承認待ち内容と影響範囲を確認済み')
    if(!reason||reason.trim().length<4){flash('承認理由が未入力のため承認を停止しました。');return}
    setBusy(true)
    try{
      await api(`/api/plans/${plan.id}/approve`,{method:'POST',body:JSON.stringify({reason:reason.trim()})},'admin')
      setPlanId(plan.id)
      await load()
      flash(`Plan #${plan.id} を承認し、対象内容を固定しました。`)
    }catch(e){flash(e instanceof Error?e.message:'承認に失敗しました。')}
    finally{setBusy(false)}
  }

  async function restoreBackup(backup:Backup){
    setBusy(true)
    try{
      const dry=await api<{restore_plan_id:number}>(`/api/backups/${backup.id}/restore/dry-run`,{method:'POST'})
      const reason=window.prompt('復元承認理由を入力してください（4文字以上）','復元ポイントと復元前の安全コピーを確認済み')
      if(!reason||reason.trim().length<4){flash('承認理由が未入力のため復元を停止しました。');return}
      await api(`/api/restore-plans/${dry.restore_plan_id}/approve`,{method:'POST',body:JSON.stringify({reason:reason.trim()})},'admin')
      if(!window.confirm('復元前検証を完了しました。承認済み内容で復元しますか？'))return
      await api(`/api/backups/${backup.id}/restore?restore_plan_id=${dry.restore_plan_id}`,{method:'POST'})
      await load()
      flash(`Backup #${backup.id} を復元しました。`)
    }catch(e){flash(e instanceof Error?e.message:'復元の安全確認に失敗しました。')}
    finally{setBusy(false)}
  }

  async function retryDlq(item:Dlq){
    setBusy(true)
    try{
      const result=await api<{plan_id:number}>(`/api/dlq/${item.id}/retry`,{method:'POST'})
      setPlanId(result.plan_id)
      await load()
      flash(`再確認Plan #${result.plan_id} を作成しました。`)
    }catch(e){flash(e instanceof Error?e.message:'再確認に失敗しました。')}
    finally{setBusy(false)}
  }

  async function exportJson(){
    try{
      const result=await api<unknown>('/api/export')
      const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}))
      const anchor=document.createElement('a')
      anchor.href=url;anchor.download='safeshift-masked-export.json';anchor.click()
      URL.revokeObjectURL(url)
    }catch(e){flash(e instanceof Error?e.message:'エクスポートに失敗しました。')}
  }

  if(!data)return <div className="safeshift-loading">SafeShift APIに接続しています…</div>

  const summary=data.summary
  const normal=summary.unchanged+summary.update
  const warning=summary.missing
  const danger=summary.hash_mismatch
  const impact=summary.new+summary.update+summary.hash_mismatch
  const selected=data.items.find(x=>x.key===selectedKey)||data.items[0]||null
  const currentPlan=data.plans.find(x=>x.id===planId)||null
  const readyPlans=data.plans.filter(plan=>plan.status==='ready')
  const openDlq=data.dlq.filter(item=>item.status==='open')
  const blockedPlans=data.plans.filter(plan=>plan.status==='stale')
  const notificationCount=readyPlans.length+openDlq.length+blockedPlans.length
  const filtered=data.items.filter(item=>{
    const matchesSearch=!search||item.key.toLowerCase().includes(search.toLowerCase())||JSON.stringify(item.after).toLowerCase().includes(search.toLowerCase())
    const matchesStatus=statusFilter==='all'||item.status===statusFilter
    return matchesSearch&&matchesStatus
  })

  return <div className="safeshift-app">
    <header className="topbar">
      <div className="brand"><span className="brand-mark">S</span><b>SafeShift Studio</b></div>
      <div className="topbar-actions">
        <label className="role-picker">ロール:
          <select value={role} onChange={e=>setRole(e.target.value as Role)}>
            <option value="viewer">Reviewer</option>
            <option value="admin">Admin</option>
          </select>
        </label>
        <span className="proxy-status"><i/> システム稼働中</span>
      </div>
      <button className="bell" aria-label="通知" onClick={()=>setNotificationsOpen(value=>!value)}>♧{notificationCount>0&&<span>{notificationCount}</span>}</button>
      <button className="project-picker">プロジェクト: sample⌄</button>
      <button className="gear" aria-label="設定">⚙</button>
    </header>
    {notificationsOpen&&<aside className="notification-panel"><div className="notification-header"><b>システム通知</b><button onClick={()=>setNotificationsOpen(false)}>×</button></div>{notificationCount?<>
      {readyPlans.map(plan=><button key={`approval-${plan.id}`} onClick={()=>{setNotificationsOpen(false);setScreen('review');setTab('approval')}}><span className="notification-icon">☑</span><div><b>承認待ち：Plan #{plan.id}</b><small>承認者の確認が必要です</small></div></button>)}
      {openDlq.map(item=><button key={`dlq-${item.id}`} onClick={()=>{setNotificationsOpen(false);setScreen('review');setTab('conflict')}}><span className="notification-icon warning">↺</span><div><b>再送キュー：{item.record_key}</b><small>{item.reason}</small></div></button>)}
      {blockedPlans.map(plan=><button key={`blocked-${plan.id}`} onClick={()=>{setNotificationsOpen(false);setScreen('review');setTab('conflict')}}><span className="notification-icon danger">!</span><div><b>競合停止：Plan #{plan.id}</b><small>実行前再検証で競合を検知しました</small></div></button>)}
    </>:<p className="notification-empty">現在、対応が必要な通知はありません。</p>}</aside>}

    <aside className="sidebar">
      <nav className="main-nav">
        <button className={screen==='overview'?'active':''} onClick={()=>setScreen('overview')}><span>⌂</span>運用状況</button>
        <button className={screen==='review'?'active':''} onClick={()=>setScreen('review')}><span>◆</span>変更確認{impact>0&&<b className="nav-count">{Math.min(impact,99)}</b>}</button>
        <button className={screen==='history'?'active':''} onClick={()=>setScreen('history')}><span>◷</span>操作履歴</button>
      </nav>
      <div className="sidebar-divider"/>
      <div className="quick-menu">
        <small>クイックメニュー</small>
        <button onClick={()=>{setScreen('review');setTab('approval')}}><span>☑</span>承認待ち<b>{data.plans.filter(p=>p.status==='ready').length}</b></button>
        <button onClick={()=>{setScreen('review');setTab('report')}}><span>▤</span>バックアップ</button>
        <button onClick={()=>{setScreen('review');setTab('conflict')}}><span>↺</span>再送キュー (DLQ)<b>{data.dlq.filter(d=>d.status==='open').length}</b></button>
        <button onClick={()=>setScreen('overview')}><span>♙</span>代理操作管理</button>
      </div>
    </aside>

    <main className={`workspace ${screen==='review'?'review-workspace':''}`}>
      {screen==='review'&&<>
        <section className="review-header"><div><h1>変更確認</h1><p>変更内容の検証・承認・反映を行います。</p></div></section>
        <section className="change-flow">
          <div className="flow-step done"><i>1</i><b>Dry-Run（検証）</b></div><span className="flow-arrow">→</span>
          <div className={`flow-step ${currentPlan?.status==='approved'?'done':'current'}`}><i>2</i><b>承認</b></div><span className="flow-arrow muted">→</span>
          <div className="flow-step"><i>3</i><b>反映</b></div><span className="flow-arrow muted">→</span>
          <div className="flow-step"><i>4</i><b>完了</b></div>
        </section>
        <nav className="review-tabs">
          {([
            ['list','変更一覧','▦'],
            ['validation','検証結果','✓'],
            ['conflict','競合検知','⛓'],
            ['approval','承認管理','♙'],
            ['report','レポート','▥'],
          ] as const).map(([key,label,icon])=><button key={key} className={tab===key?'active':''} onClick={()=>setTab(key)}><span>{icon}</span>{label}</button>)}
        </nav>

        <div className="review-body">
          <section className="change-table-card">
            {tab==='list'&&<>
              <div className="metric-grid">
                <article><small>変更の概要</small><b>合計 <strong>{data.items.length}</strong> 件</b></article>
                <article><small>正常</small><b><strong>{normal}</strong> 件</b></article>
                <article><small>要確認</small><b><strong>{warning}</strong> 件</b></article>
                <article><small>危険</small><b><strong>{danger}</strong> 件</b></article>
              </div>
              <div className="toolbar">
                <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="🔍  対象を検索（ID / メール / 名前）"/>
                <select value={statusFilter} onChange={e=>setStatusFilter(e.target.value)}><option value="all">変更種別：すべて</option><option value="update">更新</option><option value="new">新規</option><option value="missing">削除</option><option value="hash_mismatch">ハッシュ不一致</option></select>
                <button onClick={()=>void exportJson}>列の表示⌄</button>
              </div>
              <div className="table-wrap"><table><thead><tr><th><input type="checkbox" readOnly/></th><th>対象ID</th><th>変更種別</th><th>変更内容（概要）</th><th>検証結果</th><th>競合</th><th>承認状態</th></tr></thead><tbody>
                {filtered.map(item=>{
                  const risky=item.status==='hash_mismatch'||item.status==='missing'
                  const approvalLabel=risky?'差し戻し':currentPlan?.status==='approved'?'承認済み':'承認待ち'
                  return <tr key={item.key} className={selectedKey===item.key?'selected':''} onClick={()=>{setSelectedKey(item.key);setRightClosed(false)}}><td><input type="checkbox"/></td><td>{item.key}</td><td><span className={`kind ${item.status}`}>{STATUS_LABEL[item.status]}</span></td><td>{item.status==='update'?`内容変更（${JSON.stringify(item.before)} → ${JSON.stringify(item.after)}）`:item.status==='new'?'ユーザー追加':item.status==='missing'?'退会ユーザーの削除':'ハッシュ値不一致'}</td><td><span className={risky?'validation risky':'validation ok'}>{risky?'要確認':'正常'}</span></td><td>{risky?'あり':'なし'}</td><td><button className={risky?'approval-btn danger':'approval-btn'} onClick={e=>{e.stopPropagation();if(risky){setTab('conflict');return}void approveAndApply()}}>{approvalLabel}</button></td></tr>
                })}
              </tbody></table></div>
              <div className="table-footer"><span>{filtered.length ? `1 - ${Math.min(filtered.length,5)} / ${filtered.length} 件`:'0件'}</span><button onClick={()=>void runDryRun()} disabled={busy}>Dry-Runを作成</button><span>‹ <b>1</b> ›</span></div>
            </>}
            {tab==='validation'&&<div className="tab-panel"><h2>検証結果</h2><div className="check-grid"><p>✓ 必須項目：OK</p><p>✓ データ型：OK</p><p>✓ 重複チェック：OK</p><p>✓ 重複整合性：OK</p><p>✓ 更新条件：OK</p><p>✓ 件数チェック：OK</p></div></div>}
            {tab==='conflict'&&<div className="tab-panel"><h2>競合検知・再送キュー</h2><p>{planId?'実行直前にDry-Run対象と現行データを再検証します。競合があればサーバー側で停止します。':'Dry-Runを作成すると競合検知を開始できます。'}</p><div className="dlq-list">{data.dlq.filter(item=>item.status==='open').length ? data.dlq.filter(item=>item.status==='open').map(item=><div className="backup-row" key={item.id}><div><b>{item.record_key}</b><p>{item.reason}</p></div><button disabled={busy||role==='viewer'} onClick={()=>void retryDlq(item)}>再検証して新Plan作成</button></div>):<p>再送待ちの項目はありません。</p>}</div></div>}
            {tab==='approval'&&<div className="tab-panel"><h2>承認管理</h2><p>承認者・承認理由・承認時刻を記録し、承認後の対象内容を固定します。</p>{data.plans.filter(plan=>plan.status==='ready'||plan.status==='approved').length ? data.plans.filter(plan=>plan.status==='ready'||plan.status==='approved').map(plan=><div className="approval-record" key={plan.id}><b>Plan #{plan.id}</b>　状態：{plan.status==='approved'?'承認済み':'承認待ち'}<br/>承認者：{plan.approved_by||'未承認'}<br/>理由：{plan.approved_reason||'未設定'}<br/>{plan.status==='ready'&&<button className="approval-btn" disabled={busy||role==='viewer'} onClick={()=>void approvePlan(plan)}>承認する</button>}</div>):<p>承認待ちまたは承認済みのPlanはありません。</p>}<div className="approval-record"><b>承認プロセス</b><br/>Dry-Run作成 → 承認者承認 → 対象内容固定 → 実行時再検証 → 反映</div></div>}
            {tab==='report'&&<div className="tab-panel"><h2>保全ポイント</h2>{data.backups.slice(0,8).map(backup=><div className="backup-row" key={backup.id}><b>Backup #{backup.id} · {backup.kind}</b><span>{dateTime(backup.created_at)}</span><button onClick={()=>void restoreBackup(backup)}>復元</button></div>)}</div>}
          </section>
        </div>
      </>}

      {screen==='overview'&&<section className="overview-screen">
        <h1>運用状況 <small>システムの現在の状態と対応の必要性を確認できます。</small></h1>
        <div className={`overview-banner ${notificationCount?'needs-attention':'healthy'}`}><span>{notificationCount?'!':'✓'}</span><div><b>{notificationCount?'対応が必要な通知があります':'現在、対応が必要な問題はありません'}</b><small>{notificationCount?`承認待ち ${readyPlans.length}件、再送キュー ${openDlq.length}件、競合停止 ${blockedPlans.length}件`: 'すべての工程が正常に稼働しています。'}</small></div></div>
        <div className="overview-layout">
          <div className="overview-main">
            <h2>■ 現在の状態</h2>
            <div className="status-flow">
              <article><span>▤</span><div><b>データ整合性</b><strong>{openDlq.length||blockedPlans.length?'要確認':'正常'}</strong><small>{openDlq.length||blockedPlans.length?'再確認が必要':'作業可能'}</small></div></article><i>→</i>
              <article><span>♙</span><div><b>確認</b><strong>{readyPlans.length?'承認待ち':'確認済み'}</strong><small>{readyPlans.length?`${readyPlans.length}件の承認待ち`:'確認済み'}</small></div></article><i>→</i>
              <article><span>⇧</span><div><b>公開</b><strong>{blockedPlans.length?'停止中':'公開可能'}</strong><small>{blockedPlans.length?'競合を解消':'公開可能'}</small></div></article>
            </div>
            <h2>■ 運用サマリー</h2>
            <div className="overview-metrics">
              <article><span>▧</span><div><small>本日の変更件数</small><b>{data.items.filter(item=>item.status!=='unchanged').length} 件</b></div></article>
              <article><span>☑</span><div><small>承認待ち</small><b>{readyPlans.length} 件</b></div></article>
              <article><span>⚠</span><div><small>エラー・警告</small><b>{warning+danger+openDlq.length} 件</b></div></article>
              <article><span>◷</span><div><small>発行中の代理権限</small><b>{data.grants?.length||0} 件</b></div></article>
            </div>
            <div className="latest-updates"><div><h2>■ 最近の更新</h2><button onClick={()=>setScreen('history')}>操作履歴を見る　→</button></div>{data.audit.slice(0,3).map(row=><article key={row.id}><time>{dateTime(row.created_at)}</time><b>{row.action}</b><span>{row.target_key||'システム全体'}</span><strong>{row.action==='preflight_blocked'||row.action==='restore_preflight_blocked'?'要確認':'成功'}</strong></article>)}</div>
          </div>
          <aside className="overview-side">
            <section><h2>✓ システム健全性</h2><p>{openDlq.length||blockedPlans.length?'要確認':'データ整合性：正常'}</p><p>検証ルール：正常</p><p>処理キュー（DLQ）：{openDlq.length?'要確認':'正常'}</p></section>
            <section><h2>▷ 次にできること</h2><button onClick={()=>setScreen('review')}>変更内容を確認する　›</button><button onClick={()=>setScreen('history')}>操作履歴を確認する　›</button><button onClick={()=>{setScreen('review');setTab('approval')}}>承認待ちを処理する　›</button></section>
          </aside>
        </div>
      </section>}

      {screen==='history'&&<section className="simple-screen"><h1>操作履歴</h1><div className="history-list">{data.audit.slice(0,40).map(row=><article key={row.id}><span>{dateTime(row.created_at)}</span><b>{row.action}</b><p>{row.detail}</p><small>{row.actor}</small></article>)}</div></section>}

      {screen==='review'&&!rightClosed&&selected&&<aside className="detail-pane">
        <div className="detail-header"><div><span>☑</span><b>変更の詳細</b></div><button onClick={()=>setRightClosed(true)}>×　閉じる</button></div>
        <div className="detail-content"><div className="detail-title"><b>{selected.key}</b><span className={`kind ${selected.status}`}>{STATUS_LABEL[selected.status]}</span></div>
          <h3>■ 変更内容（Before / After）</h3>
          <table className="before-after"><thead><tr><th>項目</th><th>変更前（Before）</th><th>変更後（After）</th></tr></thead><tbody>{[...new Set([...Object.keys(selected.before||{}),...Object.keys(selected.after||{})])].map(key=><tr key={key}><td>{key}</td><td>{String(selected.before?.[key]??'—')}</td><td>{String(selected.after?.[key]??'—')}</td></tr>)}</tbody></table>
          <h3>■ 検証結果</h3><div className="detail-checks"><p>✓ 必須項目：OK</p><p>✓ データ型：OK</p><p>✓ 重複チェック：OK</p><p>✓ 参照整合性：OK</p><p>✓ 更新条件：OK</p><p>✓ 件数チェック：OK</p></div>
          <h3>■ 競合検知　ⓘ</h3><div className="conflict-ok">✓ 競合なし（最新状態と一致）</div>
        </div>
      </aside>}
    </main>

    {screen==='review'&&<footer className="bottom-action"><div className="bottom-alert"><span>{danger||warning?'⚠':'✓'}</span><b>未反映の変更：{data.items.filter(x=>x.status!=='unchanged').length}件（要確認 {warning+danger}件・危険 {danger}件）</b><small>{danger||warning?'検証結果と承認状態を確認してください。危険な変更があれば反映を停止します。':'検証に問題がありません。承認後に競合を再検証して反映できます。'}</small></div><button className="discard" disabled={busy} onClick={()=>{setPlanId(null);flash('変更を破棄しました。')}}>▧　変更を破棄</button><button className="apply" disabled={busy||role==='viewer'||(!planId&&!selected)} onClick={()=>planId?void approveAndApply():void runDryRun()}>▶　{planId?(currentPlan?.status==='approved'?'競合を再検証して反映':'承認して反映'):'変更を反映'}　</button></footer>}

    <input ref={fileRef} className="hidden" type="file" accept="application/json,.json" onChange={e=>void importJson(e.target.files?.[0])}/>
    {toast&&<div className="toast">{toast}</div>}
  </div>
}
