# SafeShift Studio

SafeShift Studio はデータ整合性・運用保守・BCPを支援するWebアプリです。新しい構成ではPython/FastAPIとReact/TypeScriptをバックエンド・フロントエンドに分けています。画面はTailwind CSSでスタイルを管理し、現行データと移行元データをSQLite上の2系統で模擬します。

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

欠損レコードは自動削除しません。PIIらしい値は画面とJSONエクスポートでマスキングします。復元用のSQLiteデータとバックアップには元の値を保存します。

## 主なAPI

- `GET /api/state` 差分・監査ログ・バックアップ状態
- `POST /api/incoming` 比較元JSONを取り込み
- `POST /api/dry-run` 比較プランを作成
- `POST /api/plans/{id}/execute` 実行前チェック後に反映
- `POST /api/backups/{id}/restore` バックアップを復元
- `POST /api/dlq/{id}/retry` DLQ対象を再検証し、新しいDry-Runプランを作成
- `GET /api/export` PIIマスキング済みJSONを出力

## セキュリティ上の範囲

新しいFastAPIサーバーも `127.0.0.1` でのローカル利用を前提にしています。JIT一時権限やPC限定の欠員引き継ぎを実運用するには、認証・役割ベース認可・PC判定・期限切れ処理・改ざん防止監査ログを別途接続してください。本アプリ単体はそれらを提供しません。ローカルSQLiteファイルには暗号化や暗号学的な改ざん防止機能がないため、本番ネットワークへそのまま公開しないでください。
