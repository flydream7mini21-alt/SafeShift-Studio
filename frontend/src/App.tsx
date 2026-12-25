import { useEffect, useRef, useState, type RefObject } from 'react'

type Status = 'new' | 'update' | 'missing' | 'hash_mismatch' | 'unchanged'
type Payload = Record<string, unknown>
type DiffItem = { key: string; status: Status; before: Payload | null; after: Payload | null; before_hash: string | null; before_computed_hash: string | null; after_hash: string | null }
type Summary = Record<Status, number>
type Backup = { id: number; plan_id: number; kind: string; created_at: string }
type Audit = { id: number; created_at: string; action: string; detail: string; actor: string; target_key: string | null; before: Payload | null; after: Payload | null }
type Dlq = { id: number; created_at: string; record_key: string; reason: string; status: string }
type State = { summary: Summary; record_count: number; items: DiffItem[]; plans: {id:number;created_at:string;status:string}[]; backups: Backup[]; audit: Audit[]; dlq: Dlq[] }
type ApiError = { detail?: string | { message?: string; stale_keys?: string[] }; error?: string }
type DemoRole = 'admin' | 'viewer'
let currentRole: DemoRole = 'viewer'

const labels: Record<Status, string> = { new: '新規', update: '更新', missing: '欠損', hash_mismatch: 'ハッシュ不一致', unchanged: '変更なし' }

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', 'X-Demo-Role': currentRole, ...options?.headers } })
  const body = await response.json().catch(() => ({})) as ApiError
  if (!response.ok) {
    const detail = typeof body.detail === 'string' ? body.detail : body.detail?.message
    throw new Error(detail || body.error || `API error ${response.status}`)
  }
  return body as T
}

function dateTime(value: string) {
  return new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value))
}

function hashLabel(value: string | null) {
  return value ? `${value.slice(0, 8)}…${value.slice(-4)}` : '—'
}

function App() {
  const [data, setData] = useState<State | null>(null)
  const [role, setRole] = useState<DemoRole>('viewer')
  const [screen, setScreen] = useState<'overview' | 'review' | 'audit'>('overview')
  const [planId, setPlanId] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const [detail, setDetail] = useState<DiffItem | null>(null)

  async function refresh() {
    try { setData(await api<State>('/api/state')) }
    catch (error) { notify(error instanceof Error ? error.message : '読み込みに失敗しました。') }
  }
  function notify(message: string) {
    setToast(message)
    window.setTimeout(() => setToast(''), 3000)
  }
  useEffect(() => { void refresh() }, [])

  async function runDryRun() {
    if (role !== 'admin') { notify('Dry-Runの作成にはデモ管理者ロールが必要です。'); return }
    setBusy(true)
    try {
      const result = await api<{plan_id:number}>('/api/dry-run', { method: 'POST' })
      setPlanId(result.plan_id)
      await refresh()
      notify(`Plan #${result.plan_id} の差分を作成しました。`)
    } catch (error) { notify(error instanceof Error ? error.message : 'Dry-Runに失敗しました。') }
    finally { setBusy(false) }
  }

  async function applyPlan() {
    if (role !== 'admin') { notify('反映にはデモ管理者ロールが必要です。'); return }
    if (!planId || !data) return
    const c = data.summary
    const message = `Plan #${planId} を反映します。\n\n新規 ${c.new}件 / 更新 ${c.update}件 / ハッシュ不一致 ${c.hash_mismatch}件\n欠損 ${c.missing}件は削除せず保持します。\nBefore / Afterを保存します。\n\n続けますか？`
    if (!window.confirm(message)) return
    setBusy(true)
    try {
      const result = await api<{applied:number;before_backup_id:number;after_backup_id:number}>(`/api/plans/${planId}/execute`, { method: 'POST' })
      setPlanId(null)
      await refresh()
      notify(`${result.applied}件を反映。Before #${result.before_backup_id} / After #${result.after_backup_id} を保全しました。`)
    } catch (error) { notify(error instanceof Error ? error.message : '反映に失敗しました。') }
    finally { setBusy(false) }
  }

  async function importJson(file?: File) {
    if (role !== 'admin') { notify('JSON取り込みにはデモ管理者ロールが必要です。'); return }
    if (!file) return
    setBusy(true)
    try {
      const contents = JSON.parse(await file.text()) as { records?: unknown[] }
      const result = await api<{count:number}>('/api/incoming', { method: 'POST', body: JSON.stringify(contents) })
      setPlanId(null)
      await refresh()
      notify(`${result.count}件を比較元に取り込みました。Dry-Runを実行してください。`)
    } catch (error) { notify(error instanceof Error ? error.message : 'JSONの取り込みに失敗しました。') }
    finally { setBusy(false); if (fileRef.current) fileRef.current.value = '' }
  }

  async function restoreBackup(backup: Backup) {
    if (role !== 'admin') { notify('復元にはデモ管理者ロールが必要です。'); return }
    if (!window.confirm(`Backup #${backup.id} の状態で現行データ全体を置き換えます。復元直前の状態も自動保全します。\n\n復元しますか？`)) return
    setBusy(true)
    try {
      await api(`/api/backups/${backup.id}/restore`, { method: 'POST' })
      setPlanId(null)
      await refresh()
      notify(`Backup #${backup.id} を復元しました。`)
    } catch (error) { notify(error instanceof Error ? error.message : '復元に失敗しました。') }
    finally { setBusy(false) }
  }

  async function retry(item: Dlq) {
    if (role !== 'admin') { notify('再確認にはデモ管理者ロールが必要です。'); return }
    setBusy(true)
    try {
      const result = await api<{plan_id:number;message:string}>(`/api/dlq/${item.id}/retry`, { method: 'POST' })
      setPlanId(result.plan_id)
      await refresh()
      notify(`${result.message} Plan #${result.plan_id}`)
    } catch (error) { notify(error instanceof Error ? error.message : '再確認に失敗しました。') }
    finally { setBusy(false) }
  }

  async function exportJson() {
    try {
      const result = await api<unknown>('/api/export')
      const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }))
      const anchor = document.createElement('a')
      anchor.href = url; anchor.download = 'safeshift-masked-export.json'; anchor.click(); URL.revokeObjectURL(url)
      notify('PIIマスキング済みのデータを書き出しました。')
    } catch (error) { notify(error instanceof Error ? error.message : '書き出しに失敗しました。') }
  }

  if (!data) return <div className="min-h-screen grid place-items-center text-sm text-slate-500">SafeShift APIに接続しています…</div>
  const c = data.summary
  const actionable = c.new + c.update + c.hash_mismatch

  return <div className="min-h-screen bg-[#f4f6f4] text-[#25362d] md:flex">
    <aside className="sidebar-shell flex w-full flex-col border-r border-[#e8ede9] bg-white md:fixed md:inset-y-0 md:w-60">
      <a href="#top" className="flex items-center gap-2.5 px-5 py-5 font-bold tracking-tight"><span className="grid size-9 place-items-center rounded-xl bg-[#e7f2ea] text-lg text-[#2c744f]">S</span><span>SafeShift<small className="block text-[8px] tracking-[.2em] text-slate-400">OPS CONTROL</small></span></a>
      <div className="px-5 pt-7 text-[9px] tracking-widest text-slate-400">WORKSPACE</div>
      <div className="mx-4 mt-2 flex items-center gap-2 rounded-lg border border-slate-100 px-3 py-2.5 text-[11px] text-slate-600"><span className="size-2 rounded-full bg-emerald-500"/>本番データ運用<span className="ml-auto">⌄</span></div>
      <div className="px-5 pb-2 pt-7 text-[9px] tracking-widest text-slate-400">OPERATIONS</div>
      <nav className="grid gap-1 px-3 text-[11px]">
        <button className={`nav-link text-left ${screen === 'overview' ? 'active' : ''}`} onClick={() => setScreen('overview')}><span>◫</span>運用概要</button><button className={`nav-link text-left ${screen === 'review' ? 'active' : ''}`} onClick={() => setScreen('review')}><span>⇄</span>変更レビュー</button><button className={`nav-link text-left ${screen === 'audit' ? 'active' : ''}`} onClick={() => setScreen('audit')}><span>≡</span>監査ログ</button>
      </nav>
      <div className="mt-auto mx-3 mb-3 rounded-xl border border-[#e8efe9] bg-[#f5f8f5] p-3.5"><div className="text-[10px] font-semibold">⌑　セーフガード有効</div><p className="mb-2 mt-2 text-[9px] leading-relaxed text-slate-500">実行前チェックとPIIマスキングが有効です。</p><span className="text-[8px] text-emerald-700">● ローカル運用環境</span></div>
      <div className="flex items-center gap-2 border-t border-slate-100 px-4 py-4"><span className="grid size-8 place-items-center rounded-full bg-slate-100 text-xs">O</span><span className="text-[9px] font-semibold">Operations<small className="block pt-0.5 text-[8px] font-normal text-slate-400">運用ワークスペース</small></span></div>
    </aside>
    <main id="top" className="min-w-0 flex-1 md:ml-60">
      <header className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-white px-5 py-2 md:px-10"><div className="text-[10px] text-slate-500">運用ワークスペース <span className="px-2 text-slate-300">/</span>{screen === 'audit' ? '監査ログ' : screen === 'review' ? '変更レビュー' : 'データ整合性'}</div><div className="flex items-center gap-2"><label className="flex items-center gap-1.5 text-[8px] text-slate-500">デモロール<select aria-label="デモロール" className="rounded border border-slate-200 bg-white px-2 py-1 text-[9px]" value={role} onChange={e => { const next = e.target.value as DemoRole; currentRole = next; setRole(next); notify(next === 'admin' ? 'デモ管理者に切り替えました。' : '閲覧ロールに切り替えました。') }}><option value="viewer">閲覧</option><option value="admin">デモ管理者</option></select></label><span className="rounded-full bg-emerald-50 px-2.5 py-1 text-[8px] tracking-wider text-emerald-700">● DEMO</span></div></header>
      {screen === 'audit' ? <AuditScreen audit={data.audit}/> : screen === 'review' ? <ReviewScreen data={data} role={role} planId={planId} busy={busy} fileRef={fileRef} onDryRun={() => void runDryRun()} onApply={() => void applyPlan()} onImport={() => fileRef.current?.click()} onExport={() => void exportJson()} onFile={file => void importJson(file)} onOpen={setDetail}/> : <div id="overview" className="mx-auto max-w-[1240px] px-3 pb-6 pt-6 sm:px-6 lg:px-10">
        <div className="mb-5 flex items-end justify-between gap-3"><div><div className="text-[8px] font-semibold tracking-[.19em] text-slate-400">DATA INTEGRITY &amp; SAFE OPERATIONS</div><h1 className="mb-1 mt-1 text-2xl font-semibold tracking-tight">運用コントロール</h1><p className="text-[10px] text-slate-500">変更を確認してから実行。データと復元ポイントをひと目で管理します。</p></div><button className="btn-primary shrink-0" disabled={busy || role !== 'admin'} onClick={() => void runDryRun()}>▷ <span>Dry-Run を実行</span></button></div>
        <div className="mb-3 flex items-start gap-2.5 rounded-xl border border-emerald-100 bg-emerald-50/70 p-3"><span className="grid size-6 shrink-0 place-items-center rounded-lg bg-emerald-100 text-emerald-700">✓</span><div><b className="text-[10px]">実行前チェックが有効です</b><p className="mt-0.5 text-[9px] text-slate-500">差分をプレビューし、実行直前にデータが変わっていないか再検査します。</p></div><span className="ml-auto hidden rounded border border-emerald-100 px-2 py-1 text-[7px] tracking-widest text-emerald-700 sm:block">PROTECTED</span></div>
        <section className="mb-3 grid grid-cols-2 gap-2.5 xl:grid-cols-4">
          <Metric label="現行レコード" value={data.record_count} note="ターゲットデータ" icon="▤" color="green"/><Metric label="新規" value={c.new} note="追加されるレコード" icon="＋" color="blue"/><Metric label="更新" value={c.update} note="内容に変更あり" icon="↻" color="violet"/><Metric label="確認が必要" value={c.missing+c.hash_mismatch} note="欠損・ハッシュ不一致" icon="!" color="amber"/>
        </section>
        <section id="diff" className="overflow-hidden rounded-xl border border-slate-200/80 bg-white">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 pb-3 pt-4"><div><div className="flex items-center gap-2"><h2 className="text-xs font-semibold">Dry-Run 差分プレビュー</h2><span className="rounded bg-slate-100 px-1.5 py-1 text-[7px] text-slate-500">{planId ? `Plan #${planId} · READY` : '未実行'}</span></div><p className="mt-1 text-[9px] text-slate-500">取り込み元と現行データを比較。PIIは画面上でマスキングしています。</p></div><div className="flex gap-1.5"><input ref={fileRef} className="hidden" type="file" accept="application/json,.json" onChange={e => void importJson(e.target.files?.[0])}/><button className="btn-secondary" disabled={busy || role !== 'admin'} onClick={() => fileRef.current?.click()}>↑ <span>JSONを取り込む</span></button><button className="btn-secondary" onClick={() => void exportJson()}>↓ <span>エクスポート</span></button></div></div>
          <div className="flex gap-4 overflow-x-auto border-y border-slate-100 px-4 py-2 text-[9px] text-slate-500"><Legend color="bg-emerald-500" label="新規" value={c.new}/><Legend color="bg-blue-500" label="更新" value={c.update}/><Legend color="bg-amber-500" label="欠損" value={c.missing}/><Legend color="bg-rose-500" label="ハッシュ不一致" value={c.hash_mismatch}/><Legend color="bg-slate-400" label="変更なし" value={c.unchanged}/></div>
          <div className="overflow-x-auto"><table className="w-full min-w-[760px] border-collapse text-left"><thead><tr className="text-[8px] text-slate-400"><th className="px-4 py-2 font-medium">レコード ID</th><th className="px-2 py-2 font-medium">判定</th><th className="px-2 py-2 font-medium">変更内容</th><th className="px-2 py-2 font-medium">整合性</th><th className="px-3 py-2"/></tr></thead><tbody>{data.items.map(item => <DiffRow key={item.key} item={item} onOpen={() => setDetail(item)}/>)}</tbody></table></div>
          <div className="flex justify-between px-4 py-2 text-[8px] text-slate-400"><span>{data.items.length}件を比較対象として表示</span><span>欠損データは自動削除されません</span></div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/70 px-4 py-3"><div><b className="text-[9px]">{planId ? `Plan #${planId} を実行できます` : '実行前に差分を確認してください'}</b><p className="mt-1 text-[8px] text-slate-500">{planId ? '実行時に差分を再検査し、Before / Afterを自動保全します。' : 'Dry-Runで影響範囲とチェック結果を作成します。'}</p></div><button className="btn-primary" disabled={!planId || !actionable || busy || role !== 'admin'} onClick={() => void applyPlan()}>確認して反映　→</button></div>
        </section>
        <section className="mt-3 grid gap-3 lg:grid-cols-2">
          <article id="backups" className="rounded-xl border border-slate-200/80 bg-white p-4"><PanelHeading title="保全ポイント" description="実行前後の状態を保持。必要な時に復元できます。" icon="◷"/><div className="mt-3">{data.backups.length ? data.backups.map(b => <div key={b.id} className="flex items-center gap-2 border-t border-slate-100 py-2"><span className={`grid size-6 place-items-center rounded-md text-[10px] ${b.kind === 'before' ? 'bg-blue-50 text-blue-700' : b.kind === 'after' ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>{b.kind === 'before' ? '←' : b.kind === 'after' ? '→' : '↶'}</span><span className="text-[8px]"><b className="block">{b.kind === 'before' ? '実行前スナップショット' : b.kind === 'after' ? '実行後スナップショット' : '復元前の安全コピー'}</b><small className="mt-0.5 block text-slate-400">Backup #{b.id} · {dateTime(b.created_at)}</small></span><button className="btn-secondary ml-auto" disabled={busy || role !== 'admin'} onClick={() => void restoreBackup(b)}>復元</button></div>) : <p className="border-t border-slate-100 py-4 text-[9px] text-slate-400">反映するとBefore / Afterがここに保存されます。</p>}</div></article>
          <article id="audit" className="rounded-xl border border-slate-200/80 bg-white p-4"><PanelHeading title="監査ログ" description="操作と実行結果の記録" icon="≡"/><div className="mt-2">{data.audit.length ? data.audit.slice(0, 6).map(a => <div key={a.id} className="flex gap-2 border-t border-slate-100 py-2"><span className="grid size-5 shrink-0 place-items-center rounded-full bg-emerald-50 text-[9px] text-emerald-700">{a.action === 'plan_applied' ? '✓' : a.action === 'preflight_blocked' ? '!' : '·'}</span><div className="min-w-0 text-[8px]"><b className="block font-medium text-slate-600">{a.detail}</b><small className="mt-0.5 block text-slate-400">{dateTime(a.created_at)}</small></div></div>) : <p className="py-4 text-[9px] text-slate-400">操作ログはまだありません。</p>}</div></article>
        </section>
        <section className="mt-3 rounded-xl border border-slate-200/80 bg-white p-4"><PanelHeading title="再送キュー" description="実行前チェックで停止した項目を再検証して処理します。" icon="↻" badge={String(data.dlq.filter(d => d.status === 'open').length)}/>{data.dlq.length ? data.dlq.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2 border-t border-slate-100 py-2 text-[8px]"><b>{item.record_key}</b><span className="text-slate-500">{item.reason}</span><span className="ml-auto text-amber-700">{item.status}</span>{item.status === 'open' && <button className="btn-secondary" disabled={busy || role !== 'admin'} onClick={() => void retry(item)}>再確認</button>}</div>) : <p className="pt-3 text-[9px] text-slate-400">現在、再送待ちの項目はありません。</p>}</section>
        <footer className="py-5 text-center text-[8px] text-slate-400"><span className="tracking-widest">SAFESHIFT STUDIO</span>　•　データの変更を、確かな手順で。</footer>
      </div>}
    </main>
    {detail && <div className="fixed inset-0 z-40 grid place-items-center bg-slate-950/40 p-4" onClick={() => setDetail(null)}><section className="max-h-[85vh] w-full max-w-xl overflow-auto rounded-xl bg-white p-5 shadow-2xl" onClick={e => e.stopPropagation()}><div className="flex items-start justify-between"><div><div className="text-[8px] tracking-widest text-slate-400">RECORD DETAIL</div><h2 className="mt-1 text-lg font-semibold">{detail.key}</h2></div><button className="btn-secondary" onClick={() => setDetail(null)}>閉じる</button></div><div className="mt-4 grid gap-3 md:grid-cols-2"><PayloadView title="Before" payload={detail.before}/><PayloadView title="After" payload={detail.after}/></div><div className="mt-3 grid gap-2 rounded bg-slate-50 p-2 font-mono text-[7px] text-slate-500"><span>Before 保存済み: {hashLabel(detail.before_hash)}</span><span className={detail.before_hash!==detail.before_computed_hash?'font-bold text-rose-600':''}>Before 再計算: {hashLabel(detail.before_computed_hash)} {detail.before_hash!==detail.before_computed_hash?'· 不一致':''}</span><span>After SHA-256: {hashLabel(detail.after_hash)}</span></div><p className="mt-2 text-[8px] text-slate-400">PIIはマスキング表示です。</p></section></div>}
    {toast && <div role="status" className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-[#293d30] px-4 py-3 text-center text-[10px] text-white shadow-lg">{toast}</div>}
  </div>
}

function ReviewScreen({data,role,planId,busy,fileRef,onDryRun,onApply,onImport,onExport,onFile,onOpen}:{data:State;role:DemoRole;planId:number|null;busy:boolean;fileRef:RefObject<HTMLInputElement|null>;onDryRun:()=>void;onApply:()=>void;onImport:()=>void;onExport:()=>void;onFile:(file?:File)=>void;onOpen:(item:DiffItem)=>void}) {
  const c=data.summary
  const impact=c.new+c.update+c.hash_mismatch
  const overwrite=c.update+c.hash_mismatch
  return <div className="mx-auto max-w-[1240px] px-3 pb-6 pt-6 sm:px-6 lg:px-10">
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3"><div><div className="text-[8px] font-semibold tracking-[.18em] text-slate-400">PRE-APPLY IMPACT REVIEW</div><h1 className="mb-1 mt-1 text-2xl font-semibold">変更レビュー</h1><p className="text-[10px] text-slate-500">適用範囲と破壊操作を確認してから実行します。</p></div><button className="btn-primary" disabled={busy||role!=='admin'} onClick={onDryRun}>↻　差分を再計算</button></div>
    <input ref={fileRef} className="hidden" type="file" accept="application/json,.json" onChange={e=>onFile(e.target.files?.[0])}/>
    <section className="mb-3 grid gap-3 md:grid-cols-2">
      <article className="rounded-xl border border-slate-200/80 bg-white p-4"><div className="flex items-start justify-between"><div><div className="text-[9px] text-slate-500">適用前の影響件数</div><div className="mt-1 text-3xl font-semibold">{impact}<small className="ml-1 text-xs font-normal text-slate-400">件</small></div></div><span className="rounded-md bg-blue-50 px-2 py-1 text-[8px] font-semibold text-blue-700">IMPACT</span></div><div className="mt-3 grid grid-cols-3 gap-2 border-t border-slate-100 pt-3 text-[9px]"><div><span className="text-slate-400">新規</span><b className="ml-2">{c.new}</b></div><div><span className="text-slate-400">更新</span><b className="ml-2">{c.update}</b></div><div><span className="text-slate-400">ハッシュ異常</span><b className="ml-2 text-rose-600">{c.hash_mismatch}</b></div></div></article>
      <article className={`rounded-xl border p-4 ${overwrite ? 'border-rose-200 bg-rose-50/60' : 'border-emerald-100 bg-emerald-50/60'}`}><div className="flex items-start justify-between"><div><div className="text-[9px] text-slate-600">破壊操作の警告</div><div className={`mt-1 text-lg font-semibold ${overwrite?'text-rose-700':'text-emerald-700'}`}>{overwrite ? `⚠ 上書き対象 ${overwrite}件` : '✓ 上書き対象なし'}</div></div><span className={`rounded-md px-2 py-1 text-[8px] font-bold tracking-wider ${overwrite?'bg-rose-100 text-rose-700':'bg-emerald-100 text-emerald-700'}`}>{overwrite?'DESTRUCTIVE':'SAFE'}</span></div><div className="mt-3 grid grid-cols-2 gap-2 border-t border-current/10 pt-3 text-[9px]"><div><span className="text-slate-500">上書き（更新・ハッシュ異常）</span><b className="ml-2">{overwrite}</b></div><div><span className="text-slate-500">削除</span><b className="ml-2">0</b></div></div><p className="mt-2 text-[8px] text-slate-600">欠損 {c.missing}件は保持し、自動削除しません。上書き対象はBefore/Afterを監査ログに残します。</p></article>
    </section>
    {c.hash_mismatch>0&&<div className="mb-3 rounded-lg border border-rose-200 bg-white px-3 py-2 text-[9px] text-rose-700"><b>ハッシュ不一致を検出:</b> 保存値と計算値が一致しない {c.hash_mismatch}件を含みます。内容とハッシュを確認してから反映してください。</div>}
    <section className="overflow-hidden rounded-xl border border-slate-200/80 bg-white"><div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"><div><div className="flex items-center gap-2"><h2 className="text-xs font-semibold">差分JSON・ハッシュ比較</h2><span className="rounded bg-slate-100 px-1.5 py-1 text-[7px] text-slate-500">{planId?`Plan #${planId} · READY`:'比較結果'}</span></div><p className="mt-1 text-[8px] text-slate-500">レコードを選択するとマスキング済みBefore / Afterを表示します。</p></div><div className="flex gap-1.5"><button className="btn-secondary" disabled={busy||role!=='admin'} onClick={onImport}>JSONを取り込む</button><button className="btn-secondary" onClick={onExport}>マスク済みで出力</button></div></div><div className="overflow-x-auto"><table className="w-full min-w-[860px] border-collapse text-left"><thead><tr className="bg-slate-50 text-[8px] text-slate-400"><th className="px-4 py-2">ID</th><th className="px-2 py-2">判定</th><th className="px-2 py-2">影響</th><th className="px-2 py-2">Before 保存値</th><th className="px-2 py-2">Before 再計算</th><th className="px-2 py-2">After SHA-256</th><th className="px-3 py-2"/></tr></thead><tbody>{data.items.map(item=><tr key={item.key} className="border-t border-slate-100 text-[8px]"><td className="px-4 py-2 font-mono">{item.key}</td><td className="px-2"><span className={`status-pill ${item.status}`}>{labels[item.status]}</span></td><td className="px-2 text-slate-500">{item.status==='new'?'追加':item.status==='update'||item.status==='hash_mismatch'?'上書き':item.status==='missing'?'保持':'なし'}</td><td className={`px-2 font-mono ${item.status==='hash_mismatch'?'text-rose-600':'text-slate-400'}`}>{hashLabel(item.before_hash)}</td><td className={`px-2 font-mono ${item.before_hash!==item.before_computed_hash?'text-rose-600':'text-slate-400'}`}>{hashLabel(item.before_computed_hash)}</td><td className="px-2 font-mono text-slate-400">{hashLabel(item.after_hash)}</td><td className="px-3"><button className="rounded px-2 py-1 text-emerald-700 hover:bg-emerald-50" onClick={()=>onOpen(item)}>Before / After</button></td></tr>)}</tbody></table></div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50 px-4 py-3"><div><b className="text-[9px]">{planId?`Plan #${planId} · 影響 ${impact}件 · 破壊操作 ${overwrite}件`:'反映前にDry-Runを実行してください'}</b><p className="mt-1 text-[8px] text-slate-500">実行直前に再チェックし、更新前後の値を監査ログへ記録します。</p></div><button className="btn-primary" disabled={!planId||!impact||busy||role!=='admin'} onClick={onApply}>{role==='viewer'?'閲覧ロールでは反映できません':'警告を確認して反映'}　→</button></div>
    </section>
  </div>
}

function AuditScreen({audit}:{audit:Audit[]}) {
  const [actor,setActor]=useState('all')
  const [action,setAction]=useState('all')
  const [from,setFrom]=useState('')
  const [to,setTo]=useState('')
  const [query,setQuery]=useState('')
  const filtered=audit.filter(row=>{
    const day=row.created_at.slice(0,10)
    const haystack=[row.detail,row.target_key||'',JSON.stringify(row.before),JSON.stringify(row.after)].join(' ').toLowerCase()
    return (actor==='all'||row.actor===actor)&&(action==='all'||row.action===action)&&(!from||day>=from)&&(!to||day<=to)&&(!query||haystack.includes(query.toLowerCase()))
  })
  const actions=[...new Set(audit.map(row=>row.action))]
  return <div className="mx-auto max-w-[1240px] px-3 pb-6 pt-6 sm:px-6 lg:px-10"><div className="mb-5"><div className="text-[8px] font-semibold tracking-[.18em] text-slate-400">AUDIT TRAIL</div><h1 className="mb-1 mt-1 text-2xl font-semibold">監査ログ</h1><p className="text-[10px] text-slate-500">誰が・いつ・何を変更したかを、Before / Afterと一緒に確認します。PIIはマスキング表示です。</p></div>
    <section className="mb-3 rounded-xl border border-slate-200/80 bg-white p-4"><div className="mb-3 flex items-center justify-between"><h2 className="text-xs font-semibold">ログを絞り込む</h2><button className="btn-secondary" onClick={()=>{setActor('all');setAction('all');setFrom('');setTo('');setQuery('')}}>条件をクリア</button></div><div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5"><label className="filter-label">操作者<select value={actor} onChange={e=>setActor(e.target.value)}><option value="all">すべて</option><option value="demo_admin">デモ管理者</option><option value="system">システム</option></select></label><label className="filter-label">操作<select value={action} onChange={e=>setAction(e.target.value)}><option value="all">すべて</option>{actions.map(value=><option key={value} value={value}>{value}</option>)}</select></label><label className="filter-label">開始日<input type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label><label className="filter-label">終了日<input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label><label className="filter-label lg:col-span-1">対象・Before / After<input value={query} onChange={e=>setQuery(e.target.value)} placeholder="レコードID・値・操作内容"/></label></div><p className="mt-2 text-[8px] text-slate-400">{filtered.length} / {audit.length} 件を表示（最大500件）</p></section>
    <section className="overflow-hidden rounded-xl border border-slate-200/80 bg-white"><div className="overflow-x-auto"><table className="w-full min-w-[920px] border-collapse text-left"><thead><tr className="bg-slate-50 text-[8px] text-slate-400"><th className="px-3 py-2">いつ</th><th className="px-3 py-2">誰が</th><th className="px-3 py-2">何を</th><th className="px-3 py-2">対象</th><th className="px-3 py-2">Before</th><th className="px-3 py-2">After</th></tr></thead><tbody>{filtered.map(row=><tr key={row.id} className="border-t border-slate-100 align-top text-[8px]"><td className="whitespace-nowrap px-3 py-2 text-slate-500">{dateTime(row.created_at)}</td><td className="px-3 py-2"><span className={`rounded px-1.5 py-1 ${row.actor==='demo_admin'?'bg-blue-50 text-blue-700':'bg-slate-100 text-slate-600'}`}>{row.actor==='demo_admin'?'デモ管理者':row.actor}</span></td><td className="max-w-48 px-3 py-2"><b>{row.action}</b><p className="mt-1 text-slate-500">{row.detail}</p></td><td className="px-3 py-2 font-mono">{row.target_key||'—'}</td><td className="max-w-64 px-3 py-2"><JsonCell value={row.before}/></td><td className="max-w-64 px-3 py-2"><JsonCell value={row.after}/></td></tr>)}</tbody></table>{filtered.length===0&&<p className="p-8 text-center text-[10px] text-slate-400">条件に一致するログはありません。</p>}</div></section>
  </div>
}
function JsonCell({value}:{value:Payload|null}) { return value ? <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-50 p-2 font-mono text-[7px] leading-relaxed text-slate-600">{JSON.stringify(value,null,2)}</pre> : <span className="text-slate-300">—</span> }

function Metric({label,value,note,icon,color}:{label:string;value:number;note:string;icon:string;color:string}) { const colorClass:Record<string,string>={green:'bg-emerald-50 text-emerald-700',blue:'bg-blue-50 text-blue-700',violet:'bg-violet-50 text-violet-700',amber:'bg-amber-50 text-amber-700'}; return <article className="rounded-xl border border-slate-200/80 bg-white p-3"><div className="flex items-center justify-between text-[9px] text-slate-500">{label}<span className={`grid size-6 place-items-center rounded-md ${colorClass[color]}`}>{icon}</span></div><div className="mt-1 text-2xl font-semibold tracking-tight">{value}<small className="ml-1 text-[8px] font-normal text-slate-400">{note}</small></div></article> }
function Legend({color,label,value}:{color:string;label:string;value:number}) { return <span className="whitespace-nowrap"><i className={`mr-1 inline-block size-1.5 rounded-full ${color}`}/>{label} <b className="ml-1 text-slate-700">{value}</b></span> }
function PanelHeading({title,description,icon,badge}:{title:string;description:string;icon:string;badge?:string}) { return <div className="flex items-center justify-between"><div><h2 className="text-xs font-semibold">{title} {badge && <span className="ml-1 rounded-full bg-slate-100 px-1.5 py-0.5 text-[8px] text-slate-500">{badge}</span>}</h2><p className="mt-1 text-[8px] text-slate-500">{description}</p></div><span className="text-base text-emerald-800/60">{icon}</span></div> }
function DiffRow({item,onOpen}:{item:DiffItem;onOpen:()=>void}) {
  let change = '変更なし'
  if (item.status === 'new') change = '+ レコードを追加'
  else if (item.status === 'missing') change = '取り込み元にありません。現行データは保持'
  else if (item.before && item.after) {
    const changed = [...new Set([...Object.keys(item.before), ...Object.keys(item.after)])].filter(k => JSON.stringify(item.before?.[k]) !== JSON.stringify(item.after?.[k]))
    change = changed.length ? changed.slice(0, 3).map(k => `${k}: ${String(item.before?.[k] ?? '—')} → ${String(item.after?.[k] ?? '—')}`).join('　') : '内容は同一'
  }
  return <tr className="border-t border-slate-100 text-[8px]"><td className="px-4 py-2"><b className="font-mono text-slate-600">{item.key}</b><small className="mt-0.5 block text-[7px] text-slate-400">JSON record</small></td><td className="px-2"><span className={`status-pill ${item.status}`}>{labels[item.status]}</span></td><td className="max-w-[350px] truncate px-2 text-slate-500">{change}</td><td className={`px-2 font-mono ${item.status === 'hash_mismatch' ? 'text-rose-600' : 'text-slate-400'}`}>{item.status === 'hash_mismatch' ? '⚠ ' : ''}{hashLabel(item.after_hash || item.before_hash)}</td><td className="px-3"><button className="rounded px-2 py-1 text-slate-400 hover:bg-slate-100" aria-label={`${item.key} の差分詳細`} onClick={onOpen}>⋯</button></td></tr>
}
function PayloadView({title,payload}:{title:string;payload:Payload|null}) { return <div className="rounded-lg border border-slate-200 bg-slate-50 p-3"><b className="text-[9px] text-slate-500">{title}</b><pre className="mt-2 whitespace-pre-wrap break-words text-[9px] leading-relaxed text-slate-700">{payload ? JSON.stringify(payload,null,2) : '（レコードなし）'}</pre></div> }

export default App
