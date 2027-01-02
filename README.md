# SafeShift Studio

SafeShift Studio はデータ整合性・運用保守・BCPを支援するWebアプリです。新しい構成ではPython/FastAPIとReact/TypeScriptをバックエンド・フロントエンドに分けています。画面はTailwind CSSでスタイルを管理し、現行データと移行元データをSQLite上の2系統で模擬します。

PC画面は左に工程DAG、中央に選択工程とDry-Run、右にBefore/After・復元ポイント・監査ログを置く3ペイン構成です。体験ミッション、影響工程ハイライト、期限付きデモ代理パスと引き継ぎ案内コピーも含みます。

## ディレクトリ

- `backend/` FastAPI、差分抽出、SHA-256検証、PIIマスキング、監査・バックアップAPI
- `frontend/` React + TypeScript + Vite + Tailwind CSS
- `app.py` と `static/` 以前のFlask版。移行用にそのまま残しています。

## 初回セットアップ

Python 3.10以降とNode.js 20.19以降を用意してください。

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r backend\requirements.txt
cd frontend
npm install
npm run build
cd ..
```

## 起動

ビルド済み画面をFastAPIから一つのアプリとして配信します。

```powershell
python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

ブラウザで <http://127.0.0.1:8000> を開きます。初回に `safeshift_ops.sqlite3` とデモデータが作られます。開発時はバックエンドとフロントエンドを別ターミナルで起動できます。

```powershell
# ターミナル1: プロジェクトルート
python -m uvicorn backend.main:app --reload --host 127.0.0.1 --port 8000

# ターミナル2: frontend/
npm run dev
```

Viteは `/api` をFastAPIへプロキシします。開発画面は <http://127.0.0.1:5173> です。
ビルド元は `frontend/index.html`、生成される画面ファイルは `frontend/dist/studio.html` です。確認用プレビューでは <http://127.0.0.1:4173/studio.html> を開きます。

## Renderへデプロイ

リポジトリの `render.yaml` にRender Web Serviceの設定があります。Build Commandは `pip install -r requirements.txt`、Start Commandは `uvicorn backend.main:app --host 0.0.0.0 --port $PORT` です。Renderの設定画面から起動する場合も、Start Commandをこの値にしてください。`gunicorn app:app` は以前のFlask版を起動する設定です。

Reactのビルド済みファイルを `frontend/dist/` に含めているため、RenderではPython依存関係を入れればFastAPIから画面も配信できます。フロントエンドを変更した場合は `cd frontend; npm run build` を実行し、生成された `dist/` の更新もコミットしてください。

Render Freeのファイルシステムは永続化されず、サービスの再起動・スリープ・再デプロイでSQLiteデータが失われます。公開デモ用として使い、保持が必要なデータは無料インスタンスに保存しないでください。[Renderの無料プラン仕様](https://render.com/docs/free)ではFree Web Serviceに永続ディスクを使えません。

## 運用フロー

1. JSONを取り込み、移行元データを更新します。
2. Dry-Runで新規・更新・欠損・ハッシュ不一致を確認します。
3. 影響を確認して反映します。実行直前にもデータの変化を再チェックします。
4. Before/Afterスナップショットを保全ポイントから復元できます。復元前の状態も自動で保存します。

変更レビュー画面では影響件数、更新・ハッシュ不一致による上書き数、削除数を適用前に表示します。現在の削除数は常に0件で、欠損レコードは保持します。監査ログ画面では操作者、操作、期間、レコードID、Before/Afterの値で絞り込めます。レコード単位で保存済みBeforeハッシュと再計算値も比較します。

画面右上のデモロールを「閲覧」にすると、取り込み・Dry-Run作成・反映・復元・DLQ再確認をAPI側でも拒否します。「デモ管理者」でこれらの操作を試せます。ロール切替は権限制御UIのサンプルで、本人確認を行う認証機能ではありません。

取り込みJSON:

```json
{
  "records": [
    {"key": "usr_2001", "payload": {"name": "佐藤 花子", "email": "hanako@example.test", "status": "active"}}
  ]
}
```

変更ライフサイクル:

- 取り込み時はレコードID、必須項目、型、メール形式、プラン値、ステータス値、メール重複をサーバー側で検証します。
- Dry-Runの対象内容は承認時に固定され、承認者と理由が監査ログへ記録されます。閲覧ロールでは承認・反映できません。
- 実行直前にDry-Run対象と現行データを再検証し、差分が変わっていた場合は停止します。
- バックアップの復元は復元Dry-Run・承認・現行データ再検証を経て実行されます。復元直前の状態は自動保全します。

欠損レコードは自動削除しません。PIIらしい値は画面とJSONエクスポートでマスキングします。復元用のSQLiteデータとバックアップには元の値を保存します。

## 主なAPI

- `GET /api/state` 差分・監査ログ・バックアップ状態
- `POST /api/incoming` 比較元JSONを取り込み
- `POST /api/dry-run` 比較プランを作成
- `POST /api/plans/{id}/execute` 実行前チェック後に反映
- `POST /api/backups/{id}/restore` バックアップを復元
- `POST /api/dlq/{id}/retry` DLQ対象を再検証し、新しいDry-Runプランを作成
- `POST /api/proxy-grants` 30分または2時間のデモ代理パスを発行
- `POST /api/proxy-grants/{id}/expire` 代理パス失効と403拒否を確認
- `POST /api/reset` 比較データを初期化（実行前データは保全、監査ログ・履歴は維持）
- `GET /api/export` PIIマスキング済みJSONを出力

## セキュリティ上の範囲

画面上のロールと代理パスは、権限シミュレーションを体験するためのデモ機能です。期限付きトークンとAPI側の403拒否は動作しますが、本人確認がないため、誰でもデモロールや代理パスを選べます。実データや本番業務には使わず、本番化時は認証・認可・PC制御・改ざん防止監査ログを接続してください。SQLiteファイルは暗号化されず、Render Freeではファイルシステムが永続化されません。

Set-Location "C:\SafeShift Studio_課題"

.\.venv\Scripts\python.exe -m uvicorn backend.main:app --reload --host 127.0.0.1 --port 8000
