// ひさめの小部屋・本番版 Worker（骨組み）
// - 依存ライブラリなし。素の fetch ハンドラのみで書く。
// - 認証情報の実値はコードに書かない。env（secret / vars）から読む:
//     env.ADMIN_PASSWORD  … secret（管理パスワード）
//     env.SESSION_SECRET  … secret（ログインcookieの署名鍵）
//     env.ADMIN_PATH      … vars（管理ページのパス。推測されにくい文字列）
//     env.CLAP_CAP_PER_VISITOR / env.CLAP_BATCH_MAX … vars（数値文字列）
//     env.DB              … D1 binding
//     env.BUCKET          … R2 binding
// - 未完成部分は TODO コメントで明示してある。
// - デプロイ方法B（ダッシュボードへこのファイルを単体で貼る）対応:
//   /style.css と /app.js は、このファイル内に埋め込んだコピー
//   （STYLE_CSS / APP_JS 定数。public/ の内容の埋め込みコピー）から返す。
//   wrangler運用（方法A）で Assets が同パスを配信する場合も、内容は同一。
// - env のフォールバック方針（安全側）:
//     ADMIN_PATH 未設定 → 管理ページ自体を無効化（404。固定の仮パスは使わない）
//     ADMIN_PASSWORD / SESSION_SECRET 未設定 → 管理ログイン不可（fail-closed）
//     CLAP_CAP_PER_VISITOR 未設定・不正値 → 100、CLAP_BATCH_MAX 同 → 20

const VISITOR_COOKIE = "hr_visitor";
const SESSION_COOKIE = "hr_admin";
const SESSION_TTL_SEC = 60 * 60 * 12; // ログイン有効期限 12時間
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // アップロード上限 5MB（SECURITY-NOTES参照）
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

// サムネイル焦点（トリミング位置）の既定値（％）。schema.sql の DEFAULT と一致させる。
// 一覧タイルは正方形切り抜き表示のため、縦長画像では少し上寄り（35%）を既定にする。
const CROP_DEFAULT_X = 50;
const CROP_DEFAULT_Y = 35;

// サムネイルのズーム（拡大）指定。schema.sql の DEFAULT と一致させる。
// 切り抜き辺は min(原画の幅, 高さ) / crop_zoom で決まる（DESIGN.md §3.7）。
const CROP_ZOOM_DEFAULT = 1;
const CROP_ZOOM_MIN = 1;
const CROP_ZOOM_MAX = 3;

// 簡易レート制限（ベストエフォート）: isolate内のメモリで数える。
// Workersは複数拠点に分散するので全体の厳密な制限にはならない。実害封じは
// 「訪問者別上限100＋バッチ上限20」が本命で、これは補助（DESIGN.md §6）。
const clapRateWindow = new Map(); // key: visitorId -> {count, resetAt}
const CLAP_RATE_MAX_PER_MIN = 30; // TODO: 運用を見て調整

// 管理ログインの総当たり対策（SECURITY-NOTES 13）:
// Workersはステートレスなので、失敗記録はD1の login_attempts テーブルに残す。
// 同一送信元（cf-connecting-ip）から直近 LOGIN_FAIL_WINDOW_SEC 秒の間に
// LOGIN_FAIL_MAX 回失敗したら、その間はパスワード照合自体を行わない。
// ログイン成功時はその送信元の失敗記録をリセットする。
const LOGIN_FAIL_WINDOW_SEC = 15 * 60; // 失敗を数える窓: 15分
const LOGIN_FAIL_MAX = 10;             // 窓内の失敗上限

/* ============================== 埋め込み静的ファイル ============================== */
// 以下2定数は public/style.css / public/app.js の内容の埋め込みコピー。
// 正本は public/ 側のファイル。public/ を編集したら、この埋め込みも同じ内容に
// 更新すること（方法B＝ダッシュボードへ index.js 単体を貼る方式では、
// Assets が無いため /style.css と /app.js はこのコピーから返す）。
const STYLE_CSS = "/* ひさめの小部屋・本番版 スタイル（骨組み）\n   世界観: 夜の部屋・月・星・黒猫・緑髪ひさめ（Muse試作版から継承）\n   TODO(design): 本番ではトップ絵イラストを差し込み、色味を最終調整する */\n\n:root {\n  --night-1: #101528;\n  --night-2: #1b2340;\n  --card: #232c4d;\n  --ink: #eef1ff;\n  --ink-dim: #aab4d8;\n  --accent: #7fe3b1;      /* ひさめの緑髪イメージ */\n  --accent-2: #ffd9e8;    /* 差し色の淡ピンク（2Pカラー） */\n  --heart: #ff6b9d;\n  --border: #39436e;\n}\n\n* { box-sizing: border-box; }\n\nbody {\n  margin: 0;\n  font-family: \"Hiragino Maru Gothic ProN\", \"Hiragino Sans\", \"Noto Sans JP\", sans-serif;\n  color: var(--ink);\n  background: linear-gradient(180deg, var(--night-1), var(--night-2) 60%, var(--night-1));\n  min-height: 100vh;\n}\n\n/* 星空（簡易版: 複数の点グラデーション。TODO: 瞬きアニメーションを試作版並みに） */\n.stars {\n  position: fixed;\n  inset: 0;\n  pointer-events: none;\n  background-image:\n    radial-gradient(2px 2px at 20% 15%, #fff 50%, transparent 51%),\n    radial-gradient(1.5px 1.5px at 70% 10%, #fff 50%, transparent 51%),\n    radial-gradient(1.5px 1.5px at 45% 30%, #cfe4ff 50%, transparent 51%),\n    radial-gradient(2px 2px at 85% 35%, #fff 50%, transparent 51%),\n    radial-gradient(1.5px 1.5px at 10% 45%, #ffe9f3 50%, transparent 51%);\n  opacity: 0.8;\n}\n\n.hero {\n  position: relative;\n  text-align: center;\n  padding: 3rem 1rem 1.5rem;\n}\n.hero h1 { margin: 0.5rem 0; font-size: 1.9rem; letter-spacing: 0.08em; }\n.hero h1 a { color: var(--ink); text-decoration: none; }\n.hero .profile { color: var(--ink-dim); }\n\n/* 月（SVGではなくCSSの三日月で仮置き。TODO: イラストに差し替え） */\n.moon {\n  width: 72px; height: 72px;\n  margin: 0 auto;\n  border-radius: 50%;\n  box-shadow: 18px 8px 0 0 #ffeeb8;\n  transform: rotate(-20deg);\n}\n\nmain { max-width: 960px; margin: 0 auto; padding: 0 1rem 3rem; position: relative; }\n\n/* コーデ一覧：正方形タイルのグリッド。\n   切り抜き位置（焦点）は投稿ごとの crop_x / crop_y で決める。\n   原画寸法（img_w / img_h）がある投稿は、crop_zoom を加味した切り抜き範囲を\n   px計算し、タイル内で画像を絶対配置して見せる（object-fit は使わない）。\n   寸法が無い投稿は object-fit: cover ＋ object-position にフォールバックする。\n   詳細は全体表示のまま。計算式の正本は DESIGN.md §3.7。 */\n.grid {\n  display: grid;\n  grid-template-columns: repeat(2, 1fr);\n  gap: 0.8rem;\n}\n@media (min-width: 720px) {\n  .grid { grid-template-columns: repeat(3, 1fr); }\n}\n.tile {\n  position: relative;\n  display: block;\n  aspect-ratio: 1 / 1;\n  background: var(--card);\n  border: 1px solid var(--border);\n  border-radius: 14px;\n  overflow: hidden;\n  text-decoration: none;\n}\n.tile img {\n  width: 100%;\n  height: 100%;\n  object-fit: cover;\n  display: block;\n}\n.tile-overlay {\n  position: absolute;\n  left: 0;\n  right: 0;\n  bottom: 0;\n  display: flex;\n  align-items: flex-end;\n  justify-content: space-between;\n  gap: 0.5rem;\n  padding: 1.8rem 0.6rem 0.55rem;\n  background: linear-gradient(transparent, rgba(5, 8, 20, 0.8));\n  color: #fff;\n}\n.tile-title {\n  font-size: 0.9rem;\n  font-weight: 700;\n  white-space: nowrap;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.tile-claps { font-size: 0.9rem; white-space: nowrap; }\n.comment { color: var(--ink-dim); white-space: pre-wrap; }\n\n/* 詳細 */\n.detail img { width: 100%; border-radius: 16px; }\n.detail .date { color: var(--ink-dim); }\n\n/* いいね（応援ポチポチ） */\n.clap { display: flex; align-items: center; gap: 0.6rem; margin-top: 0.6rem; }\n.clap-btn {\n  position: relative;\n  font-size: 1.3rem;\n  line-height: 1;\n  color: var(--heart);\n  background: #2d3760;\n  border: 1px solid var(--border);\n  border-radius: 999px;\n  padding: 0.45rem 0.8rem;\n  cursor: pointer;\n}\n.clap-btn:active { transform: scale(1.12); }\n.clap-btn:disabled { opacity: 0.5; cursor: default; }\n.clap-count { font-weight: 700; }\n.clap-thanks { color: var(--accent); font-size: 0.9rem; }\n\n/* 飛ぶハート */\n.heart-fly {\n  position: absolute;\n  left: 50%; top: -6px;\n  color: var(--heart);\n  pointer-events: none;\n  animation: heart-up 0.9s ease-out forwards;\n}\n@keyframes heart-up {\n  0%   { transform: translate(-50%, 0) scale(0.7); opacity: 0; }\n  15%  { opacity: 1; }\n  100% { transform: translate(calc(-50% + var(--drift, 0px)), -56px) scale(1.15); opacity: 0; }\n}\n\n/* タグ */\n.tags { margin: 0.4rem 0 0; display: flex; flex-wrap: wrap; gap: 0.35rem; }\n.tag-chip {\n  display: inline-block;\n  font-size: 0.78rem;\n  line-height: 1.5;\n  color: var(--accent);\n  background: #2d3760;\n  border: 1px solid var(--border);\n  border-radius: 999px;\n  padding: 0.1rem 0.55rem;\n  text-decoration: none;\n}\na.tag-chip:hover { border-color: var(--accent); }\n.tag-nav { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 1.2rem; }\n.tag-filter { margin-bottom: 1rem; }\n.tag-filter h2 { font-size: 1.15rem; margin: 0 0 0.3rem; }\n.tag-filter a { color: var(--accent); }\n.detail .tags { margin-bottom: 0.6rem; }\n\n/* 管理ページ */\n.admin { max-width: 560px; margin: 0 auto; }\n.admin li { margin-bottom: 0.7rem; }\n.admin .post-actions {\n  display: inline-flex;\n  flex-wrap: wrap;\n  gap: 0.4rem;\n  align-items: center;\n  margin-left: 0.4rem;\n}\n.admin .post-actions form { display: inline; margin: 0; }\n.admin .post-actions button { padding: 0.25rem 0.7rem; font-size: 0.85rem; }\n.admin .post-actions a { color: var(--accent); }\n.admin .tags { display: inline-flex; margin: 0 0 0 0.3rem; color: var(--ink-dim); font-size: 0.85rem; }\n.admin img { max-width: 100%; border-radius: 10px; display: block; }\n.admin form { display: grid; gap: 0.8rem; margin: 1rem 0 2rem; }\n.admin input[type=\"text\"],\n.admin input[type=\"password\"],\n.admin textarea {\n  width: 100%;\n  padding: 0.55rem;\n  border-radius: 8px;\n  border: 1px solid var(--border);\n  background: #171e38;\n  color: var(--ink);\n}\n.admin button {\n  padding: 0.55rem 1rem;\n  border-radius: 999px;\n  border: 1px solid var(--border);\n  background: var(--accent);\n  color: #0d1526;\n  font-weight: 700;\n  cursor: pointer;\n}\n.error { color: #ff9db4; }\n\n/* サムネイル焦点（トリミング位置）の指定UI（管理ページの作成・編集フォーム） */\n.focus-picker { display: grid; gap: 0.6rem; justify-items: start; }\n.focus-note { color: var(--ink-dim); font-size: 0.85rem; margin: 0; }\n.focus-source {\n  position: relative;\n  display: block;\n  max-width: 100%;\n  border-radius: 10px;\n  overflow: hidden;\n  cursor: crosshair;\n}\n.focus-source img { width: 100%; display: block; }\n.focus-marker {\n  position: absolute;\n  width: 24px;\n  height: 24px;\n  border: 2px solid #fff;\n  border-radius: 50%;\n  box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.5);\n  transform: translate(-50%, -50%);\n  pointer-events: none;\n}\n.focus-preview-label { color: var(--ink-dim); font-size: 0.85rem; margin: 0; }\n.focus-preview {\n  position: relative;\n  width: 140px;\n  height: 140px;\n  border: 1px solid var(--border);\n  border-radius: 12px;\n  overflow: hidden;\n}\n/* max-width: none が必須：管理画面共通の `.admin img { max-width: 100% }` が効くと、\n   ズーム時の絶対配置（app.js が width を 100% 超に広げる）で幅だけ 100% に潰され、\n   left/top のオフセットだけが効いて画像が枠外へ流れてしまうため、ここで打ち消す。\n   app.js 側でも絶対配置時に style.maxWidth = \"none\" を明示する（二重防御）。 */\n.focus-preview img { width: 100%; height: 100%; object-fit: cover; display: block; max-width: none; }\n/* ズーム（拡大）指定：スライダーと数値表示。プレビューの切り抜き計算は app.js 側 */\n.focus-zoom {\n  display: flex;\n  align-items: center;\n  gap: 0.6rem;\n  color: var(--ink-dim);\n  font-size: 0.9rem;\n}\n.focus-zoom input[type=\"range\"] { width: 180px; max-width: 55vw; }\n.focus-zoom-value { color: var(--ink); font-weight: 700; min-width: 3.6em; }\n\n/* いつものタグ（プリセット）：投稿・編集フォームのチップと、管理トップの管理セクション。\n   チップは公開側の .tag-chip と世界観を合わせ、選択中（is-on）はアクセント色で塗る。\n   `.admin button`（特異度 0,1,1）に勝てるよう `.admin .preset-chip`（0,2,0）で書く。 */\n.preset-chips { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; margin: 0.3rem 0 0; }\n.preset-chips-label { color: var(--ink-dim); font-size: 0.85rem; }\n.admin .preset-chip {\n  font-size: 0.82rem;\n  line-height: 1.5;\n  font-weight: 400;\n  color: var(--accent);\n  background: #2d3760;\n  border: 1px solid var(--border);\n  border-radius: 999px;\n  padding: 0.15rem 0.6rem;\n  cursor: pointer;\n}\n.admin .preset-chip.is-on {\n  background: var(--accent);\n  color: #0d1526;\n  font-weight: 700;\n}\n@keyframes preset-shake {\n  0%, 100% { transform: translateX(0); }\n  25% { transform: translateX(-3px); }\n  75% { transform: translateX(3px); }\n}\n.admin .preset-chip.preset-shake { animation: preset-shake 0.25s ease 2; }\n.preset-note { color: var(--ink-dim); font-size: 0.9rem; }\n.admin .preset-list { list-style: none; padding: 0; }\n.admin .preset-list li { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.5rem; }\n.admin .preset-list form { display: inline; margin: 0; }\n.admin .preset-list button { padding: 0.25rem 0.7rem; font-size: 0.85rem; }\n\nfooter { text-align: center; color: var(--ink-dim); padding: 2rem 1rem; }\nfooter a { color: var(--accent); margin: 0 0.6rem; }\n";
const APP_JS = "// ひさめの小部屋・本番版 ブラウザ側JS（骨組み）\n// 役割: いいね（応援ポチポチ）の「即時表示＋ハートアニメーション＋バッチ送信」\n// 仕様の正本は DESIGN.md §5。\n//\n// ポイント:\n// - 押した瞬間に表示を+1し、ハートを飛ばす（サーバー応答を待たない）\n// - 未送信分は pending に貯め、止まってから約3秒／最大でも約5秒ごとにまとめて送る\n// - 1回の送信は最大20（サーバー側 CLAP_BATCH_MAX と合わせる）\n// - ページを離れる時も keepalive で送り切る努力をする\n// - サーバーが capped を返したら打ち止め表示に切り替える\n\nconst FLUSH_DELAY_MS = 3000;   // 最後の押下からこの時間で送信\nconst FLUSH_MAX_WAIT_MS = 5000; // 押し続けていてもこの間隔では送信\nconst BATCH_MAX = 20;\nconst HEART_BURST_LIMIT = 10;  // アニメーションの間引き（短時間に作るハートの上限）\n\nfunction initClap(root) {\n  const postId = Number(root.dataset.postId);\n  const btn = root.querySelector(\"[data-clap-btn]\");\n  const countEl = root.querySelector(\"[data-clap-count]\");\n  const thanksEl = root.querySelector(\"[data-clap-thanks]\");\n  if (!btn || !countEl) return;\n\n  let display = Number(countEl.textContent) || 0;\n  let pending = 0;        // 未送信の増分\n  let sending = false;\n  let capped = false;\n  let firstPendingAt = 0;\n  let timer = null;\n  let heartsInWindow = 0;\n\n  function render() {\n    countEl.textContent = String(display);\n  }\n\n  function spawnHeart() {\n    // ハート生成の間引き（DESIGN.md §6）\n    if (heartsInWindow >= HEART_BURST_LIMIT) return;\n    heartsInWindow += 1;\n    setTimeout(() => { heartsInWindow = Math.max(0, heartsInWindow - 1); }, 800);\n\n    const heart = document.createElement(\"span\");\n    heart.className = \"heart-fly\";\n    heart.textContent = \"♥\";\n    heart.style.setProperty(\"--drift\", `${(Math.random() * 2 - 1) * 30}px`);\n    btn.appendChild(heart);\n    heart.addEventListener(\"animationend\", () => heart.remove());\n  }\n\n  function scheduleFlush() {\n    if (timer) return;\n    const wait = Math.max(\n      0,\n      Math.min(FLUSH_DELAY_MS, FLUSH_MAX_WAIT_MS - (Date.now() - firstPendingAt))\n    );\n    timer = setTimeout(flush, wait);\n  }\n\n  async function flush(useBeacon = false) {\n    if (timer) { clearTimeout(timer); timer = null; }\n    if (sending || pending <= 0 || capped) return;\n    const sendCount = Math.min(pending, BATCH_MAX);\n    pending -= sendCount;\n    sending = true;\n    try {\n      const res = await fetch(\"/api/clap\", {\n        method: \"POST\",\n        headers: { \"Content-Type\": \"application/json\" },\n        body: JSON.stringify({ postId, count: sendCount }),\n        keepalive: useBeacon, // pagehide時も届ける\n      });\n      const data = await res.json().catch(() => null);\n      if (data && data.ok) {\n        // 他人の押下分も含むサーバーの総数に、まだ未送信の自分の分を足して表示する\n        display = data.total + pending;\n        render();\n        if (data.capped) {\n          capped = true;\n          pending = 0;\n          if (thanksEl) thanksEl.hidden = false;\n          btn.disabled = true;\n        }\n      } else {\n        // 失敗したら送った分を pending に戻す（次の機会に再送）\n        pending += sendCount;\n        if (data && data.error === \"rate_limited\") {\n          // TODO: レート制限時は少し長めに待ってから再送する\n        }\n      }\n    } catch {\n      pending += sendCount; // オフライン等。次回フラッシュで再送\n    } finally {\n      sending = false;\n      if (pending > 0 && !capped) {\n        firstPendingAt = Date.now();\n        scheduleFlush();\n      }\n    }\n  }\n\n  btn.addEventListener(\"click\", () => {\n    if (capped) return;\n    display += 1;\n    render();\n    spawnHeart();\n    if (pending === 0) firstPendingAt = Date.now();\n    pending += 1;\n    scheduleFlush();\n  });\n\n  document.addEventListener(\"visibilitychange\", () => {\n    if (document.visibilityState === \"hidden\") flush(true);\n  });\n  window.addEventListener(\"pagehide\", () => flush(true));\n}\n\ndocument.querySelectorAll(\"[data-clap-root]\").forEach(initClap);\n\n/* ============================== サムネイル焦点＋ズームの指定（管理ページ専用） ============================== */\n// 投稿作成・編集フォームで、一覧タイルの正方形トリミングの中心（焦点）と\n// 拡大（ズーム）を指定するUI。仕様の正本は DESIGN.md §3.7。\n//\n// - プレビュー画像をタップ／クリックした位置が焦点になる\n// - 焦点は hidden input（crop_x / crop_y、0〜100・小数可）に反映し、フォーム送信でサーバーへ渡す\n// - ズームはスライダー（1.0〜3.0、刻み0.05）で指定し、hidden input（crop_zoom）で渡す\n// - 画像の実寸（naturalWidth / naturalHeight）も hidden input（img_w / img_h）で渡す\n// - 正方形プレビューは、寸法が分かる間はサーバー側（cropGeometryOf）と同じ計算式で\n//   絶対配置して即時反映し、寸法がまだ分からない（読み込み前）間だけ\n//   従来の object-fit: cover ＋ object-position で見せる\n// - マーカー（丸）で焦点位置を見せる\n// - 要素は管理ページにしか無いので、公開ページでは対象が空で何もしない（ガード済み）\n\n// 切り抜き範囲の計算（純粋関数）：\n// サーバー側（src/index.js の cropGeometryOf）と同一の式・同一のクランプに統一する。\n//   基準辺 base = min(w, h)、切り抜き辺 L = base / zoom（zoom は 1〜3 にクランプ）。\n//   中心は (fx% × w, fy% × h)（fx / fy は 0〜100 にクランプ）、\n//   範囲が画像からはみ出さないよう x0 = clamp(cx - L/2, 0, w - L)、\n//   y0 = clamp(cy - L/2, 0, h - L) に丸める。\n// 戻り値 { L, x0, y0 } は原画px単位。プレビュー・タイルとも、表示幅との比は\n// width = w/L、left = -x0/L、top = -y0/L（いずれも枠幅に対する割合）で一致する。\n// プレビュー描画は初期表示・スライダー操作・焦点タップ・画像読み込み後の\n// どの経路でも、必ずこの関数を通すこと（描画側で式を再実装しない）。\nfunction cropGeometry(w, h, fx, fy, zoom) {\n  const z = Number.isFinite(zoom) ? Math.min(3, Math.max(1, zoom)) : 1;\n  const x = Number.isFinite(fx) ? Math.min(100, Math.max(0, fx)) : 50;\n  const y = Number.isFinite(fy) ? Math.min(100, Math.max(0, fy)) : 35;\n  const L = Math.min(w, h) / z;\n  const cx = (x / 100) * w;\n  const cy = (y / 100) * h;\n  const x0 = Math.min(Math.max(cx - L / 2, 0), w - L);\n  const y0 = Math.min(Math.max(cy - L / 2, 0), h - L);\n  return { L, x0, y0 };\n}\n\nfunction initFocusPicker(root) {\n  const fileInput = root.querySelector(\"[data-focus-file]\");\n  const ui = root.querySelector(\"[data-focus-ui]\");\n  const source = root.querySelector(\"[data-focus-source]\");\n  const sourceImg = root.querySelector(\"[data-focus-source-img]\");\n  const marker = root.querySelector(\"[data-focus-marker]\");\n  const previewImg = root.querySelector(\"[data-focus-preview-img]\");\n  const xInput = root.querySelector(\"[data-crop-x]\");\n  const yInput = root.querySelector(\"[data-crop-y]\");\n  const zoomInput = root.querySelector(\"[data-crop-zoom]\");\n  const zoomSlider = root.querySelector(\"[data-zoom-slider]\");\n  const zoomValue = root.querySelector(\"[data-zoom-value]\");\n  const wInput = root.querySelector(\"[data-img-w]\");\n  const hInput = root.querySelector(\"[data-img-h]\");\n  if (!ui || !source || !sourceImg || !marker || !previewImg || !xInput || !yInput) return;\n\n  function current() {\n    const x = Number.parseFloat(xInput.value);\n    const y = Number.parseFloat(yInput.value);\n    return {\n      x: Number.isFinite(x) ? Math.min(100, Math.max(0, x)) : 50,\n      y: Number.isFinite(y) ? Math.min(100, Math.max(0, y)) : 35,\n    };\n  }\n\n  function currentZoom() {\n    const z = zoomInput ? Number.parseFloat(zoomInput.value) : NaN;\n    return Number.isFinite(z) ? Math.min(3, Math.max(1, z)) : 1;\n  }\n\n  // 画像の実寸（読み込みが終わるまでは null）\n  function dims() {\n    const w = sourceImg.naturalWidth || 0;\n    const h = sourceImg.naturalHeight || 0;\n    return w > 0 && h > 0 ? { w, h } : null;\n  }\n\n  function syncDims() {\n    const d = dims();\n    if (!d) return;\n    if (wInput) wInput.value = String(d.w);\n    if (hInput) hInput.value = String(d.h);\n  }\n\n  function pct(n) { return `${Math.round(n * 100) / 100}%`; }\n\n  function apply() {\n    const { x, y } = current();\n    marker.style.left = `${x}%`;\n    marker.style.top = `${y}%`;\n    const zoom = currentZoom();\n    if (zoomValue) zoomValue.textContent = `${zoom.toFixed(2)}×`;\n    const d = dims();\n    if (d) {\n      // 切り抜き範囲は純粋関数 cropGeometry（サーバー側 cropGeometryOf と同じ式）で計算する\n      const g = cropGeometry(d.w, d.h, x, y, zoom);\n      previewImg.style.position = \"absolute\";\n      previewImg.style.width = pct((d.w / g.L) * 100);\n      previewImg.style.height = \"auto\";\n      previewImg.style.left = pct(-(g.x0 / g.L) * 100);\n      previewImg.style.top = pct(-(g.y0 / g.L) * 100);\n      // 管理画面共通の `.admin img { max-width: 100% }`（style.css）を打ち消す。\n      // これが無いとズーム時に幅だけ 100% へ潰され、left/top だけが効いて\n      // 画像が枠外へ流れてしまう（style.css の .focus-preview img でも打ち消し済み）。\n      previewImg.style.maxWidth = \"none\";\n      previewImg.style.objectFit = \"\";\n      previewImg.style.objectPosition = \"\";\n    } else {\n      // 寸法がまだ分からない間は従来表示（cover ＋ object-position）で見せる\n      previewImg.style.position = \"\";\n      previewImg.style.width = \"\";\n      previewImg.style.height = \"\";\n      previewImg.style.left = \"\";\n      previewImg.style.top = \"\";\n      previewImg.style.maxWidth = \"\";\n      previewImg.style.objectFit = \"cover\";\n      previewImg.style.objectPosition = `${x}% ${y}%`;\n    }\n  }\n\n  function setFocus(clientX, clientY) {\n    const rect = sourceImg.getBoundingClientRect();\n    if (!rect.width || !rect.height) return;\n    const x = Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100));\n    const y = Math.min(100, Math.max(0, ((clientY - rect.top) / rect.height) * 100));\n    xInput.value = String(Math.round(x * 10) / 10);\n    yInput.value = String(Math.round(y * 10) / 10);\n    apply();\n  }\n\n  source.addEventListener(\"click\", (ev) => setFocus(ev.clientX, ev.clientY));\n\n  if (zoomSlider && zoomInput) {\n    // 初期表示は保存済みズーム（hidden input の値）にスライダーを合わせる\n    zoomSlider.value = String(currentZoom());\n    zoomSlider.addEventListener(\"input\", () => {\n      zoomInput.value = zoomSlider.value;\n      apply();\n    });\n  }\n\n  // 画像が読み込めたら実寸を hidden input へ入れ、プレビューを絶対配置に切り替える\n  sourceImg.addEventListener(\"load\", () => { syncDims(); apply(); });\n\n  if (fileInput) {\n    // 作成フォーム：ファイルを選んだら、その画像でプレビューと焦点指定を始める\n    let objectUrl = null;\n    fileInput.addEventListener(\"change\", () => {\n      const file = fileInput.files && fileInput.files[0];\n      if (!file) return;\n      if (objectUrl) URL.revokeObjectURL(objectUrl);\n      objectUrl = URL.createObjectURL(file);\n      sourceImg.src = objectUrl;\n      previewImg.src = objectUrl;\n      ui.hidden = false;\n      apply();\n    });\n  }\n\n  // 編集フォーム等、最初から画像がある場合は正方形プレビューにも同じ画像を見せる\n  if (sourceImg.getAttribute(\"src\")) {\n    if (!previewImg.getAttribute(\"src\")) previewImg.src = sourceImg.src;\n    ui.hidden = false;\n  }\n  // 既に読み込み済み（キャッシュ等）なら load は発火しないので、ここで実寸を取り込む\n  if (sourceImg.complete) syncDims();\n  apply();\n}\n\ndocument.querySelectorAll(\"[data-focus-picker]\").forEach(initFocusPicker);\n\n/* ============================== いつものタグ（プリセット）のトグル（管理ページ専用） ============================== */\n// 投稿・編集フォームのタグ入力欄の近くに並ぶプリセットチップをタップすると、\n// そのラベルがタグ欄へ追加／解除される（トグル）。仕様の正本は DESIGN.md §3.8。\n//\n// - タグ欄の解釈はサーバー側の正規化に合わせ、カンマ（半角 , ／全角 、，）と空白で分解する\n// - 既に含まれているラベルは外し、無いラベルは末尾に足す（重複させない）\n// - タグ上限（最大5個。サーバー側 TAG_MAX_COUNT と合わせる）を超える追加は受け付けず、\n//   チップを一瞬揺らして知らせる\n// - 含まれているチップには is-on を付けて見た目でも分かるようにする\n// - 要素は管理ページにしか無いので、公開ページでは対象が空で何もしない（ガード済み）\n\nconst PRESET_TAG_MAX = 5;\n\nfunction splitTagInput(value) {\n  return String(value ?? \"\")\n    .split(/[\\s,、，]+/u)\n    .map((s) => s.trim().replace(/^#+/u, \"\").trim())\n    .filter(Boolean);\n}\n\nfunction initPresetTags(root) {\n  const input = root.querySelector(\"[data-tags-input]\");\n  if (!input) return;\n  const chips = [...root.querySelectorAll(\"[data-preset-chip]\")];\n  if (!chips.length) return;\n\n  function currentTags() {\n    return [...new Set(splitTagInput(input.value))];\n  }\n\n  function render() {\n    const tags = currentTags();\n    for (const chip of chips) {\n      const on = tags.includes(chip.dataset.tagLabel);\n      chip.classList.toggle(\"is-on\", on);\n      chip.setAttribute(\"aria-pressed\", on ? \"true\" : \"false\");\n    }\n  }\n\n  for (const chip of chips) {\n    chip.addEventListener(\"click\", () => {\n      const label = chip.dataset.tagLabel;\n      if (!label) return;\n      const tags = currentTags();\n      const idx = tags.indexOf(label);\n      if (idx >= 0) {\n        tags.splice(idx, 1);\n      } else {\n        if (tags.length >= PRESET_TAG_MAX) {\n          // 上限を超える追加は受け付けず、揺らして知らせる（アニメーション再発火のため付け直す）\n          chip.classList.remove(\"preset-shake\");\n          void chip.offsetWidth;\n          chip.classList.add(\"preset-shake\");\n          return;\n        }\n        tags.push(label);\n      }\n      input.value = tags.join(\", \");\n      render();\n    });\n  }\n\n  input.addEventListener(\"input\", render);\n  render();\n}\n\ndocument.querySelectorAll(\"[data-preset-tags]\").forEach(initPresetTags);\n";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // ---- 静的ファイル: 埋め込みコピーから返す（方法B対応。上の注意書き参照）
      if (path === "/style.css" && request.method === "GET") {
        return new Response(STYLE_CSS, {
          headers: {
            "Content-Type": "text/css; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (path === "/app.js" && request.method === "GET") {
        return new Response(APP_JS, {
          headers: {
            "Content-Type": "text/javascript; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (path === "/" && request.method === "GET") {
        return await handleHome(env, url.searchParams.get("tag") || "");
      }

      const postMatch = path.match(/^\/post\/(\d+)$/);
      if (postMatch && request.method === "GET") {
        return await handlePostDetail(env, Number(postMatch[1]));
      }

      if (path.startsWith("/img/") && request.method === "GET") {
        return await handleImage(env, path.slice("/img/".length));
      }

      if (path === "/api/clap" && request.method === "POST") {
        return await handleClap(request, env);
      }

      // ---- 管理ページ（パス自体が秘密の一部）
      // ADMIN_PATH 未設定なら管理ページは無効（どのパスでも404に落ちる）。
      // 推測可能な固定の仮パスへは絶対に倒さない。
      const adminPath = getAdminPath(env);
      if (adminPath) {
        const adminBase = "/" + adminPath;
        if (path === adminBase) {
          // 末尾スラッシュ付きに寄せて、フォームの相対actionが正しく解決されるようにする
          return new Response(null, { status: 308, headers: { Location: adminBase + "/" } });
        }
        if (path.startsWith(adminBase + "/")) {
          return await handleAdmin(request, env, path.slice(adminBase.length) || "/");
        }
      }

      return notFound();
    } catch (err) {
      // エラー詳細は利用者に出さない（SECURITY-NOTES 16）。ログにも秘密情報を残さない。
      console.log("error:", err && err.name ? err.name : "unknown");
      return new Response("Internal Server Error", { status: 500 });
    }
  },
};

/* ============================== env設定（フォールバック） ============================== */
// env が未設定・不正値でも落ちず、安全側の既定に倒すための取得関数群。

// 管理パス: 未設定・空白のみなら null（＝管理ページ無効）。
// 前後のスラッシュは取り除いて正規化する。
function getAdminPath(env) {
  const p = String((env && env.ADMIN_PATH) || "").trim().replace(/^\/+|\/+$/g, "");
  return p ? p : null;
}

// 数値系vars: 正の整数として読めなければデフォルト値に倒す。
function envPositiveInt(env, name, fallback) {
  const n = Number(env && env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

// いいね上限（1コーデ・1訪問者あたり）。既定 100。
function getClapCap(env) {
  return envPositiveInt(env, "CLAP_CAP_PER_VISITOR", 100);
}

// いいねAPIの1リクエストあたり加算上限。既定 20。
function getClapBatchMax(env) {
  return envPositiveInt(env, "CLAP_BATCH_MAX", 20);
}

/* ============================== 公開ページ ============================== */

/* ============================== タグ ============================== */
// 保存形式: posts.tags に「空白区切りで正規化した文字列」で持つ（例: "中華 ゆるダボ ピンク"）。
// 入力はカンマ（半角 , ／全角 、，）と空白で分解し、先頭の # 除去・前後空白除去・
// 重複除去・空除去を行い、各タグ最大20文字／全体で最大5個に丸める。
// ※ posts.tags 列は migration-2026-12-03-tags.sql の適用が前提。

const TAG_MAX_COUNT = 5;
const TAG_MAX_LENGTH = 20;

function parseTags(raw) {
  const parts = String(raw ?? "").split(/[\s,、，]+/u);
  const seen = new Set();
  const tags = [];
  for (let part of parts) {
    part = part.trim().replace(/^#+/u, "").trim();
    if (!part) continue;
    if (part.length > TAG_MAX_LENGTH) part = part.slice(0, TAG_MAX_LENGTH);
    if (seen.has(part)) continue;
    seen.add(part);
    tags.push(part);
    if (tags.length >= TAG_MAX_COUNT) break;
  }
  return tags;
}

// 入力文字列 → 保存形式（空白区切り）への正規化
function normalizeTags(raw) {
  return parseTags(raw).join(" ");
}

// 保存形式 → タグ配列
function splitTags(stored) {
  return String(stored ?? "").split(" ").filter(Boolean);
}

// 絞り込み指定（クエリパラメータ）の正規化：単一タグとして整える
function normalizeTagParam(raw) {
  const t = String(raw ?? "").trim().replace(/^#+/u, "").trim();
  return t.slice(0, TAG_MAX_LENGTH);
}

// LIKE パターン内の % _ \ をエスケープする（ESCAPE '\' と対で使う）
function escapeLikePattern(s) {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

/* ============================== いつものタグ（プリセットタグ） ============================== */
// よく使うタグを preset_tags テーブルに登録しておき、投稿・編集フォームで
// タップするだけでタグ欄へ追加／解除できるようにする入力補助（DESIGN.md §3.8）。
// 投稿タグの保存・正規化・絞り込みの仕様は変えず、プリセットはあくまで入力の近道。
// ※ preset_tags テーブルは migration-2026-12-03-preset-tags.sql の適用が前提。

// プリセット1件のラベル整形：投稿タグと同じ正規化（parseTags）を通し、先頭の1件だけを採る
// （前後空白除去・先頭#除去・最大20文字。区切り文字を含む入力は先頭のタグとして整える）。
// 空・区切り文字だけの入力は null を返し、呼び出し側でエラー表示にする。
function normalizePresetLabel(raw) {
  const tags = parseTags(raw);
  return tags.length ? tags[0] : null;
}

// 登録済みプリセットを管理トップの表示順（sort → id）で取得する
async function listPresetTags(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, label FROM preset_tags ORDER BY sort ASC, id ASC"
  ).all();
  return results || [];
}

// 管理トップの投稿一覧（作成・編集・プリセット操作の再描画でも使う）
async function listAdminPosts(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, title, comment, tags, is_published, created_at FROM posts ORDER BY created_at DESC LIMIT 100"
  ).all();
  return results || [];
}

/* ============================== サムネイル焦点（トリミング位置） ============================== */
// 保存形式: posts.crop_x / posts.crop_y に 0〜100 の数値（％）で持つ（DESIGN.md §3.7）。
// 一覧タイルの object-position にそのまま使う（例: "20.5% 80%"）。
// ※ posts.crop_x / crop_y 列は migration-2026-12-03-crop.sql の適用が前提。

// フォーム値・DB値を安全な焦点数値に整える（範囲外は 0〜100 に丸め、不正値・未指定は fallback）
function parseCropValue(raw, fallback) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(0, n));
}

// 投稿行 → object-position 文字列
function cropPositionOf(post) {
  const x = parseCropValue(post && post.crop_x, CROP_DEFAULT_X);
  const y = parseCropValue(post && post.crop_y, CROP_DEFAULT_Y);
  return `${x}% ${y}%`;
}

/* ============================== サムネイルのズーム（拡大）指定 ============================== */
// 保存形式: posts.crop_zoom に 1〜3 の数値で持つ（DESIGN.md §3.7）。
// 原画の実寸 posts.img_w / posts.img_h（px、NULL可）と組み合わせて、
// 一覧タイルの正方形切り抜き範囲を px 計算する。
// ※ posts.crop_zoom / img_w / img_h 列は migration-2026-12-03-zoom.sql の適用が前提。

// フォーム値・DB値を安全なズーム数値に整える（1〜3 に丸め、不正値・未指定は fallback）
function parseCropZoom(raw, fallback = CROP_ZOOM_DEFAULT) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(CROP_ZOOM_MAX, Math.max(CROP_ZOOM_MIN, n));
}

// 画像寸法の整形：正の整数の時だけ数値を返し、それ以外は null
function parseImageDim(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// 切り抜き範囲の計算（DESIGN.md §3.7）:
//   基準辺 base = min(img_w, img_h)、切り抜き辺 L = base / crop_zoom。
//   中心は (crop_x% × img_w, crop_y% × img_h)、範囲が画像からはみ出さないよう
//   x0 = clamp(cx - L/2, 0, img_w - L)、y0 = clamp(cy - L/2, 0, img_h - L)。
// 寸法が無い投稿（移行前の既存投稿など）は null を返し、従来表示にフォールバックする。
function cropGeometryOf(post) {
  const w = parseImageDim(post && post.img_w);
  const h = parseImageDim(post && post.img_h);
  if (!w || !h) return null;
  const zoom = parseCropZoom(post && post.crop_zoom, CROP_ZOOM_DEFAULT);
  const x = parseCropValue(post && post.crop_x, CROP_DEFAULT_X);
  const y = parseCropValue(post && post.crop_y, CROP_DEFAULT_Y);
  const L = Math.min(w, h) / zoom;
  const cx = (x / 100) * w;
  const cy = (y / 100) * h;
  const x0 = Math.min(Math.max(cx - L / 2, 0), w - L);
  const y0 = Math.min(Math.max(cy - L / 2, 0), h - L);
  return { w, h, zoom, L, x0, y0 };
}

// ％表記の整形（小数第2位までに丸め、末尾の 0 は数値化で自然に落とす）
function fmtPct(n) {
  return String(Math.round(n * 100) / 100);
}

// 一覧タイル内の img に当てる style 属性値:
// - 寸法がある投稿: 絶対配置で切り抜き範囲ちょうどを見せる（object-fit は使わない）
// - 寸法が無い投稿: 従来通り object-fit: cover ＋ object-position（ズームは効かない）
function tileImgStyleOf(post) {
  const g = cropGeometryOf(post);
  if (!g) return `object-position: ${cropPositionOf(post)}`;
  const width = (g.w / g.L) * 100;
  const left = -(g.x0 / g.L) * 100;
  const top = -(g.y0 / g.L) * 100;
  return `position: absolute; width: ${fmtPct(width)}%; height: auto; left: ${fmtPct(left)}%; top: ${fmtPct(top)}%`;
}

async function handleHome(env, rawTag = "") {
  const tag = normalizeTagParam(rawTag);
  let sql = `SELECT p.id, p.title, p.comment, p.tags, p.thumb_key, p.crop_x, p.crop_y, p.crop_zoom, p.img_w, p.img_h, p.created_at,
            COALESCE(c.total, 0) AS claps
       FROM posts p
       LEFT JOIN claps c ON c.post_id = p.id
      WHERE p.is_published = 1`;
  const binds = [];
  if (tag) {
    // 空白区切り保存なので、前後に空白を足した文字列へ「空白+タグ+空白」で境界一致させる。
    // タグ自体は必ずバインド変数で渡し、LIKEの特殊文字はエスケープする（インジェクション防止）。
    sql += ` AND (' ' || COALESCE(p.tags, '') || ' ') LIKE ? ESCAPE '\\'`;
    binds.push(`% ${escapeLikePattern(tag)} %`);
  }
  sql += ` ORDER BY p.created_at DESC LIMIT 60`;
  const stmt = env.DB.prepare(sql);
  const { results } = await (binds.length ? stmt.bind(...binds).all() : stmt.all());

  // タグ一覧は公開中投稿からのみ集める（下書きのタグは外に出さない）
  const { results: tagRows } = await env.DB.prepare(
    "SELECT tags FROM posts WHERE is_published = 1"
  ).all();
  const tagSet = new Set();
  for (const row of tagRows || []) {
    for (const t of splitTags(row.tags)) tagSet.add(t);
  }
  const allTags = [...tagSet].sort();

  return htmlResponse(renderHome(results || [], { tag, allTags }));
}

async function handlePostDetail(env, id) {
  const post = await env.DB.prepare(
    `SELECT p.*, COALESCE(c.total, 0) AS claps
       FROM posts p LEFT JOIN claps c ON c.post_id = p.id
      WHERE p.id = ? AND p.is_published = 1`
  ).bind(id).first();
  if (!post) return notFound();
  return htmlResponse(renderPostDetail(post));
}

async function handleImage(env, key) {
  // キー形式を決め打ちで検証し、任意のR2オブジェクトを読ませない
  if (!/^posts\/\d+\/(main|thumb)\.webp$/.test(key) &&
      !/^posts\/\d+\/(main|thumb)\.(jpg|png)$/.test(key)) {
    return notFound();
  }
  // 下書き画像のプライバシー（SECURITY-NOTES 07）:
  // そのキーが「公開中（is_published = 1）」投稿の image_key / thumb_key に
  // 一致する場合だけ配信する。下書き・削除済み・どの投稿にも紐づかないキーは
  // URLが知られていても 404 にする。
  const owner = await env.DB.prepare(
    `SELECT id FROM posts
      WHERE (image_key = ? OR thumb_key = ?) AND is_published = 1
      LIMIT 1`
  ).bind(key, key).first();
  if (!owner) return notFound();
  const obj = await env.BUCKET.get(key);
  if (!obj) return notFound();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("Cache-Control", "public, max-age=86400");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(obj.body, { headers });
}

// 管理プレビュー用画像配信（ログイン済みセッション必須のルートからのみ呼ばれる）。
// キー形式の検証は公開側と同じ。公開状態は問わないが、認証が無いと一切届かない。
async function handleAdminImage(env, key) {
  if (!/^posts\/\d+\/(main|thumb)\.webp$/.test(key) &&
      !/^posts\/\d+\/(main|thumb)\.(jpg|png)$/.test(key)) {
    return notFound();
  }
  const obj = await env.BUCKET.get(key);
  if (!obj) return notFound();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(obj.body, { headers });
}

/* ============================== いいねAPI ============================== */
// POST /api/clap  body: { postId: number, count: number(1..CLAP_BATCH_MAX) }
// 応答: { ok, total, yourCount, capped }
async function handleClap(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "bad_json" }, 400);
  }
  const postId = Number(body && body.postId);
  const batchMax = getClapBatchMax(env);
  const cap = getClapCap(env);
  let count = Number(body && body.count);
  if (!Number.isInteger(postId) || postId <= 0 ||
      !Number.isInteger(count) || count < 1 || count > batchMax) {
    return jsonResponse({ ok: false, error: "bad_input" }, 400);
  }

  // 公開投稿か確認
  const post = await env.DB.prepare(
    "SELECT id FROM posts WHERE id = ? AND is_published = 1"
  ).bind(postId).first();
  if (!post) return jsonResponse({ ok: false, error: "not_found" }, 404);

  // 訪問者ID（無ければ発行）
  const cookies = parseCookies(request);
  let visitorId = cookies[VISITOR_COOKIE];
  const isNewVisitor = !visitorId;
  if (isNewVisitor) visitorId = randomId();

  // 簡易レート制限（補助。DESIGN.md §6）
  if (isRateLimited(visitorId)) {
    return jsonResponse({ ok: false, error: "rate_limited" }, 429);
  }

  // 現在の訪問者累計を見て、上限を超える分は切り捨てる
  const mine = await env.DB.prepare(
    "SELECT count FROM visitor_claps WHERE visitor_id = ? AND post_id = ?"
  ).bind(visitorId, postId).first();
  const already = mine ? mine.count : 0;
  const room = Math.max(0, cap - already);
  const applied = Math.min(count, room);
  const capped = applied < count;
  const now = new Date().toISOString();

  if (applied > 0) {
    // 書き込みは最大2回に抑える（総数＋訪問者別）
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO claps (post_id, total) VALUES (?, ?)
           ON CONFLICT(post_id) DO UPDATE SET total = total + excluded.total`
      ).bind(postId, applied),
      env.DB.prepare(
        `INSERT INTO visitor_claps (visitor_id, post_id, count, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(visitor_id, post_id)
           DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`
      ).bind(visitorId, postId, applied, now),
    ]);
  }

  const row = await env.DB.prepare(
    "SELECT total FROM claps WHERE post_id = ?"
  ).bind(postId).first();

  const res = jsonResponse({
    ok: true,
    total: row ? row.total : applied,
    yourCount: already + applied,
    capped,
  });
  if (isNewVisitor) {
    res.headers.append("Set-Cookie",
      `${VISITOR_COOKIE}=${visitorId}; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax`);
  }
  return res;
}

function isRateLimited(visitorId) {
  const now = Date.now();
  const rec = clapRateWindow.get(visitorId);
  if (!rec || rec.resetAt <= now) {
    clapRateWindow.set(visitorId, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  rec.count += 1;
  return rec.count > CLAP_RATE_MAX_PER_MIN;
}

/* ============================== 管理ページ ============================== */

async function handleAdmin(request, env, subPath) {
  // ADMIN_PATH 未設定なら管理ページは無効（二重の安全弁。ルーティング側でも弾く）
  if (!getAdminPath(env)) return notFound();
  // ログイン済みか
  const authed = await isAdminAuthed(request, env);

  if (subPath === "/login" && request.method === "POST") {
    return await handleAdminLogin(request, env);
  }
  if (subPath === "/logout" && request.method === "POST") {
    const res = new Response(null, { status: 303, headers: { Location: "/" } });
    res.headers.append("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
    return res;
  }

  if (!authed) {
    // 未ログインではフォームを一切出さない（パスを知っていても同じ）
    return htmlResponse(renderAdminLogin());
  }

  if (subPath === "/" && request.method === "GET") {
    const posts = await listAdminPosts(env);
    const presets = await listPresetTags(env);
    return htmlResponse(renderAdminHome(posts, "", presets));
  }

  // いつものタグ（プリセット）の追加・削除。どちらもこの認証チェック通過後にだけ届く。
  if (subPath === "/preset-tags" && request.method === "POST") {
    return await handleAdminCreatePresetTag(request, env);
  }
  const presetDelMatch = subPath.match(/^\/preset-tags\/(\d+)\/delete$/);
  if (presetDelMatch && request.method === "POST") {
    await env.DB.prepare(
      "DELETE FROM preset_tags WHERE id = ?"
    ).bind(Number(presetDelMatch[1])).run();
    return new Response(null, { status: 303, headers: { Location: "/" + getAdminPath(env) + "/" } });
  }

  // 編集画面のプレビュー用画像（この分岐は認証チェック通過後にだけ届く）。
  // 下書きの画像も本人には見せる必要があるため、公開状態は問わない。
  // 公開側 /img/ の「公開中のみ」原則はそちらで維持される（SECURITY-NOTES 07）。
  const adminImgMatch = subPath.match(/^\/img\/(.+)$/);
  if (adminImgMatch && request.method === "GET") {
    return await handleAdminImage(env, adminImgMatch[1]);
  }

  if (subPath === "/posts" && request.method === "POST") {
    return await handleAdminCreatePost(request, env);
  }

  const toggleMatch = subPath.match(/^\/posts\/(\d+)\/toggle$/);
  if (toggleMatch && request.method === "POST") {
    // 下書き⇔公開の切り替え（is_published を反転し、updated_at を更新）
    const id = Number(toggleMatch[1]);
    await env.DB.prepare(
      `UPDATE posts
          SET is_published = CASE WHEN is_published = 1 THEN 0 ELSE 1 END,
              updated_at = ?
        WHERE id = ?`
    ).bind(new Date().toISOString(), id).run();
    return new Response(null, { status: 303, headers: { Location: "/" + getAdminPath(env) + "/" } });
  }

  const editMatch = subPath.match(/^\/posts\/(\d+)\/edit$/);
  if (editMatch && request.method === "GET") {
    const post = await env.DB.prepare(
      "SELECT * FROM posts WHERE id = ?"
    ).bind(Number(editMatch[1])).first();
    if (!post) return notFound();
    const presets = await listPresetTags(env);
    return htmlResponse(renderAdminEdit(post, "", presets));
  }
  if (editMatch && request.method === "POST") {
    return await handleAdminUpdatePost(request, env, Number(editMatch[1]));
  }

  const delMatch = subPath.match(/^\/posts\/(\d+)\/delete$/);
  if (delMatch && request.method === "POST") {
    // TODO: 削除の前に確認画面（GETで確認ページ→POSTで実行）の二段構えにする。
    //       現骨組みは管理ページ側で confirm を出し、ここでは本人のPOSTのみ受け付ける。
    const id = Number(delMatch[1]);
    const post = await env.DB.prepare(
      "SELECT image_key, thumb_key FROM posts WHERE id = ?"
    ).bind(id).first();
    if (post) {
      if (post.image_key) await env.BUCKET.delete(post.image_key);
      if (post.thumb_key) await env.BUCKET.delete(post.thumb_key);
      await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id).run();
      // claps / visitor_claps は FK の ON DELETE CASCADE で消える想定
      // TODO: D1で外部キー制約が有効か（PRAGMA foreign_keys）デプロイ時に確認する。
    }
    return new Response(null, { status: 303, headers: { Location: "/" + getAdminPath(env) + "/" } });
  }

  return notFound();
}

// いつものタグ（プリセット）の追加。ラベルは必ず正規化を通し、
// 重複（UNIQUE制約違反）は 500 にせずエラー表示で管理トップに戻す。
async function handleAdminCreatePresetTag(request, env) {
  const form = await request.formData();
  const label = normalizePresetLabel(form.get("label"));
  const posts = await listAdminPosts(env);
  if (!label) {
    const presets = await listPresetTags(env);
    return htmlResponse(renderAdminHome(posts, "追加するタグを入力してください", presets), 400);
  }
  try {
    await env.DB.prepare(
      "INSERT INTO preset_tags (label, sort, created_at) VALUES (?, 0, ?)"
    ).bind(label, new Date().toISOString()).run();
  } catch (err) {
    const presets = await listPresetTags(env);
    const msg = String((err && err.message) || "").includes("UNIQUE")
      ? `「${label}」はすでに登録されています`
      : "タグを登録できませんでした";
    return htmlResponse(renderAdminHome(posts, msg, presets), 400);
  }
  return new Response(null, { status: 303, headers: { Location: "/" + getAdminPath(env) + "/" } });
}

function getClientIp(request) {
  // Cloudflareが付与する接続元IP。取れない環境（ローカル等）では固定文字列に寄せる
  return request.headers.get("cf-connecting-ip") || "unknown";
}

async function countRecentLoginFailures(env, source) {
  const since = new Date(Date.now() - LOGIN_FAIL_WINDOW_SEC * 1000).toISOString();
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM login_attempts WHERE source = ? AND attempted_at >= ?"
  ).bind(source, since).first();
  return row ? row.n : 0;
}

async function handleAdminLogin(request, env) {
  const source = getClientIp(request);

  // 総当たり対策（SECURITY-NOTES 13）: 窓内の失敗が上限に達していたら、
  // 正しいパスワードでも受け付けず、照合自体を行わない（一時ロック）。
  if (await countRecentLoginFailures(env, source) >= LOGIN_FAIL_MAX) {
    return htmlResponse(
      renderAdminLogin("ログイン試行が続いたため、一時的に受け付けを止めています。しばらく待ってから再度お試しください"),
      429
    );
  }

  const form = await request.formData();
  const password = String(form.get("password") || "");
  // secret未設定なら管理ログインは無効（fail-closed）。パスワード照合は一切行わない。
  // SESSION_SECRET が無いとセッション署名も作れないため、そちらも必須とする。
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) {
    return htmlResponse(
      renderAdminLogin("管理機能はまだ設定されていないため、ログインできません"),
      503
    );
  }
  // タイミング差を減らすため、比較は定数時間寄りの実装にする
  const ok = await safeEqual(password, env.ADMIN_PASSWORD);
  if (!ok) {
    // 失敗を記録し、ついでに窓より古い記録（同一送信元分）を掃除して表を小さく保つ
    const nowIso = new Date().toISOString();
    const windowStart = new Date(Date.now() - LOGIN_FAIL_WINDOW_SEC * 1000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO login_attempts (source, attempted_at) VALUES (?, ?)"
      ).bind(source, nowIso),
      env.DB.prepare(
        "DELETE FROM login_attempts WHERE source = ? AND attempted_at < ?"
      ).bind(source, windowStart),
    ]);
    return htmlResponse(renderAdminLogin("パスワードが違います"), 401);
  }
  // 成功したら、その送信元の失敗記録はリセットする（本人の打ち間違いで締め出さない）
  await env.DB.prepare(
    "DELETE FROM login_attempts WHERE source = ?"
  ).bind(source).run();
  const token = await makeSessionToken(env);
  const res = new Response(null, {
    status: 303,
    headers: { Location: "/" + getAdminPath(env) + "/" },
  });
  res.headers.append("Set-Cookie",
    `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_TTL_SEC}; HttpOnly; Secure; SameSite=Strict`);
  return res;
}

async function handleAdminCreatePost(request, env) {
  const form = await request.formData();
  const title = String(form.get("title") || "").slice(0, 60);
  const comment = String(form.get("comment") || "").slice(0, 200);
  const isPublished = form.get("draft") ? 0 : 1;
  const tags = normalizeTags(form.get("tags"));
  const cropX = parseCropValue(form.get("crop_x"), CROP_DEFAULT_X);
  const cropY = parseCropValue(form.get("crop_y"), CROP_DEFAULT_Y);
  const cropZoom = parseCropZoom(form.get("crop_zoom"), CROP_ZOOM_DEFAULT);
  // 画像寸法はピッカーJSが naturalWidth / naturalHeight から送る。正の整数以外は NULL。
  const imgW = parseImageDim(form.get("img_w"));
  const imgH = parseImageDim(form.get("img_h"));
  const file = form.get("image");

  // 入力検証（SECURITY-NOTES 15）: 種類とサイズをサーバー側で必ず確認する
  const presets = await listPresetTags(env);
  if (!file || typeof file === "string") {
    return htmlResponse(renderAdminHome([], "画像が選ばれていません", presets), 400);
  }
  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    return htmlResponse(renderAdminHome([], "使える画像は JPEG / PNG / WebP だけです", presets), 400);
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return htmlResponse(renderAdminHome([], "画像は5MBまでです", presets), 400);
  }

  const now = new Date().toISOString();
  // 先に posts 行を作ってIDを確定し、そのIDでR2キーを決める
  const inserted = await env.DB.prepare(
    `INSERT INTO posts (title, comment, tags, crop_x, crop_y, crop_zoom, img_w, img_h, image_key, thumb_key, is_published, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)`
  ).bind(title, comment, tags, cropX, cropY, cropZoom, imgW, imgH, isPublished, now, now).run();
  const postId = inserted.meta.last_row_id;

  const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
  const mainKey = `posts/${postId}/main.${ext}`;
  // TODO(thumb): サムネイル生成方式の確定（DESIGN.md §10）。
  //   第一候補: 管理ページのブラウザ側JSで webp サムネイルを作り、別フィールドで一緒に送る。
  //   その場合ここで thumb ファイルを受け取り thumbKey に保存する。
  //   骨組みでは当面サムネイルなし（thumb_key = main_key で代用し、一覧も原画を表示）。
  const thumbKey = mainKey;

  // TODO(image-format): 原画のwebp化もブラウザ側で行う想定。サーバー側変換はCPU枠を使うため行わない。
  await env.BUCKET.put(mainKey, file.stream(), {
    httpMetadata: { contentType: file.type },
  });
  await env.DB.prepare(
    "UPDATE posts SET image_key = ?, thumb_key = ? WHERE id = ?"
  ).bind(mainKey, thumbKey, postId).run();

  return new Response(null, { status: 303, headers: { Location: "/" + getAdminPath(env) + "/" } });
}

// 簡易編集の保存（画像の差し替えは対象外。タイトル・一言・タグ・焦点・公開状態のみ）
async function handleAdminUpdatePost(request, env, id) {
  const post = await env.DB.prepare(
    "SELECT id, crop_x, crop_y, crop_zoom, img_w, img_h FROM posts WHERE id = ?"
  ).bind(id).first();
  if (!post) return notFound();

  const form = await request.formData();
  const title = String(form.get("title") || "").slice(0, 60);
  const comment = String(form.get("comment") || "").slice(0, 200);
  const tags = normalizeTags(form.get("tags"));
  // 焦点が送られてこなかった場合（古いフォーム等）は、保存済みの値を維持する
  const cropX = parseCropValue(form.get("crop_x"), parseCropValue(post.crop_x, CROP_DEFAULT_X));
  const cropY = parseCropValue(form.get("crop_y"), parseCropValue(post.crop_y, CROP_DEFAULT_Y));
  // ズームも同様に、未送信なら保存済みの値を維持する
  const cropZoom = parseCropZoom(form.get("crop_zoom"), parseCropZoom(post.crop_zoom, CROP_ZOOM_DEFAULT));
  // 画像寸法は正の整数が送られた時だけ差し替え、それ以外は保存済みの値を維持する
  const imgW = parseImageDim(form.get("img_w")) ?? parseImageDim(post.img_w);
  const imgH = parseImageDim(form.get("img_h")) ?? parseImageDim(post.img_h);
  const isPublished = form.get("draft") ? 0 : 1;

  await env.DB.prepare(
    "UPDATE posts SET title = ?, comment = ?, tags = ?, crop_x = ?, crop_y = ?, crop_zoom = ?, img_w = ?, img_h = ?, is_published = ?, updated_at = ? WHERE id = ?"
  ).bind(title, comment, tags, cropX, cropY, cropZoom, imgW, imgH, isPublished, new Date().toISOString(), id).run();

  return new Response(null, { status: 303, headers: { Location: "/" + getAdminPath(env) + "/" } });
}

/* ============================== 認証まわり ============================== */

async function makeSessionToken(env) {
  // 呼び出しは handleAdminLogin の secret 設定チェック通過後のみ。
  // SESSION_SECRET 未設定で呼ばれたら空鍵で署名せず例外にする（呼び出し側で500表示）。
  if (!env.SESSION_SECRET) throw new Error("SESSION_SECRET not configured");
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const payload = `admin.${exp}`;
  const sig = await hmacHex(env.SESSION_SECRET, payload);
  return `${payload}.${sig}`;
}

async function isAdminAuthed(request, env) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token || !env.SESSION_SECRET) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "admin") return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacHex(env.SESSION_SECRET, `admin.${parts[1]}`);
  return await safeEqual(parts[2], expected);
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function safeEqual(a, b) {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) {
    // 長さが違う場合もダミー比較をしてタイミング差を抑える（簡易）
    let diff = 1;
    for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ (eb[i % Math.max(eb.length, 1)] || 0);
    return false;
  }
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

/* ============================== 描画（HTML） ============================== */
// TODO(design): 本番では試作版の世界観（夜・月・星・黒猫・緑髪ひさめのトップ絵）を
//               画像アセットとして差し込む。骨組みはCSSグラデーション＋SVGの月で仮置き。
// TODO(content): 自己紹介文・好きなもの棚・note/ThreadsのURLは確定後に定数へ記入する。

const SITE_NAME = "ひさめの小部屋";
const PROFILE_TEXT = "REALITYのアバターコーデ置き場。気が向いた時にちょこっと更新します。";
const NOTE_URL = "";    // TODO: noteメンバーシップのURL
const THREADS_URL = ""; // TODO: ThreadsのURL

function pageShell(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:type" content="website">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<div class="stars" aria-hidden="true"></div>
<header class="hero">
  <div class="moon" aria-hidden="true"></div>
  <h1><a href="/">${SITE_NAME}</a></h1>
  <p class="profile">${escapeHtml(PROFILE_TEXT)}</p>
</header>
<main>${bodyHtml}</main>
<footer>
  ${NOTE_URL ? `<a href="${escapeHtml(NOTE_URL)}">note</a>` : ""}
  ${THREADS_URL ? `<a href="${escapeHtml(THREADS_URL)}">Threads</a>` : ""}
  <p class="foot-note">${SITE_NAME}</p>
</footer>
<script src="/app.js" defer></script>
</body>
</html>`;
}

function clapButtonHtml(post) {
  return `<div class="clap" data-clap-root data-post-id="${post.id}">
    <button type="button" class="clap-btn" data-clap-btn aria-label="応援する">♥</button>
    <span class="clap-count" data-clap-count>${post.claps ?? 0}</span>
    <span class="clap-thanks" data-clap-thanks hidden>たくさんありがとう！</span>
  </div>`;
}

function tagChipsHtml(storedTags) {
  const tags = splitTags(storedTags);
  if (!tags.length) return "";
  const chips = tags.map((t) =>
    `<a class="tag-chip" href="/?tag=${encodeURIComponent(t)}">#${escapeHtml(t)}</a>`).join(" ");
  return `<p class="tags">${chips}</p>`;
}

function renderHome(posts, opts = {}) {
  const tag = opts.tag || "";
  const allTags = opts.allTags || [];
  // 一覧は正方形タイル（§3.7）：切り抜き位置は投稿の焦点（crop_x / crop_y）、
  // 広さはズーム（crop_zoom）で決まる。寸法がある投稿は絶対配置で切り抜き、
  // 無い投稿は object-fit: cover ＋ object-position にフォールバックする。
  // タグチップと一言はタイル内には出さず、詳細ページ側に集約する。
  const tiles = posts.map((p) => `
    <a class="tile" href="/post/${p.id}">
      <img src="/img/${escapeHtml(p.thumb_key)}" alt="${escapeHtml(p.title || "コーデ")}" style="${tileImgStyleOf(p)}" loading="lazy">
      <span class="tile-overlay">
        <span class="tile-title">${escapeHtml(p.title || "（タイトルなし）")}</span>
        <span class="tile-claps">♥ ${p.claps ?? 0}</span>
      </span>
    </a>`).join("");
  const tagNav = allTags.length ? `
    <nav class="tag-nav" aria-label="タグ一覧">${allTags.map((t) =>
      `<a class="tag-chip" href="/?tag=${encodeURIComponent(t)}">#${escapeHtml(t)}</a>`).join(" ")}</nav>` : "";
  const filterHead = tag ? `
    <div class="tag-filter">
      <h2>タグ「${escapeHtml(tag)}」の投稿</h2>
      <p><a href="/">絞り込みを解除</a></p>
    </div>` : "";
  const emptyMsg = tag
    ? "<p>このタグの投稿はまだありません。</p>"
    : "<p>まだ投稿がありません。</p>";
  return pageShell(tag ? `タグ「${tag}」｜${SITE_NAME}` : SITE_NAME, `
    ${tagNav}${filterHead}
    <section class="grid">${tiles || emptyMsg}</section>`);
}

function renderPostDetail(p) {
  return pageShell(`${p.title || "コーデ"}｜${SITE_NAME}`, `
    <article class="detail">
      <img src="/img/${escapeHtml(p.image_key)}" alt="${escapeHtml(p.title || "コーデ")}">
      <h2>${escapeHtml(p.title || "（タイトルなし）")}</h2>
      <p class="comment">${escapeHtml(p.comment)}</p>
      ${tagChipsHtml(p.tags)}
      <p class="date">${escapeHtml(String(p.created_at).slice(0, 10))}</p>
      ${clapButtonHtml(p)}
      <p><a href="/">← 一覧へもどる</a></p>
    </article>`);
}

function renderAdminLogin(error = "") {
  return pageShell("管理ログイン", `
    <section class="admin">
      <h2>管理ログイン</h2>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      <form method="POST" action="">
        <!-- action は現在の管理パス配下の /login を指すよう、デプロイ時に相対指定を確認する -->
        <label>パスワード <input type="password" name="password" required autocomplete="current-password"></label>
        <button type="submit" formaction="./login">ログイン</button>
      </form>
    </section>`);
}

// いつものタグ（プリセット）のチップ列。投稿・編集フォームのタグ入力欄の近くに置き、
// タップでタグ欄へトグル追加／解除する（実際の操作は app.js の initPresetTags）。
// ラベルは data-tag-label（素のラベル）と表示（#付き）の両方で必ずエスケープする。
function presetChipsHtml(presets) {
  if (!presets || !presets.length) return "";
  const chips = presets.map((p) =>
    `<button type="button" class="preset-chip" data-preset-chip data-tag-label="${escapeHtml(p.label)}">#${escapeHtml(p.label)}</button>`).join(" ");
  return `<p class="preset-chips"><span class="preset-chips-label">いつものタグ：</span>${chips}</p>`;
}

function renderAdminHome(posts, message = "", presets = []) {
  const rows = posts.map((p) => {
    const tagText = splitTags(p.tags).map((t) => `#${escapeHtml(t)}`).join(" ");
    return `<li>#${p.id} ${escapeHtml(p.title || "（タイトルなし）")} ${p.is_published ? "（公開）" : "（下書き）"}
       ${tagText ? `<span class="tags">${tagText}</span>` : ""}
       <span class="post-actions">
         <a href="./posts/${p.id}/edit">編集</a>
         <form method="POST" action="./posts/${p.id}/toggle">
           <button type="submit">${p.is_published ? "下書きに戻す" : "公開する"}</button>
         </form>
         <form method="POST" action="./posts/${p.id}/delete" onsubmit="return confirm('この投稿を削除しますか？画像も消えます。')">
           <button type="submit">削除</button>
         </form>
       </span></li>`;
  }).join("");
  return pageShell("管理ページ", `
    <section class="admin">
      <h2>新しいコーデを投稿</h2>
      ${message ? `<p class="error">${escapeHtml(message)}</p>` : ""}
      <form method="POST" action="./posts" enctype="multipart/form-data">
        <div data-focus-picker>
          <label>画像 <input type="file" name="image" data-focus-file accept="image/jpeg,image/png,image/webp" required></label>
          <input type="hidden" name="crop_x" data-crop-x value="${CROP_DEFAULT_X}">
          <input type="hidden" name="crop_y" data-crop-y value="${CROP_DEFAULT_Y}">
          <input type="hidden" name="crop_zoom" data-crop-zoom value="${CROP_ZOOM_DEFAULT}">
          <input type="hidden" name="img_w" data-img-w value="">
          <input type="hidden" name="img_h" data-img-h value="">
          <div class="focus-picker" data-focus-ui hidden>
            <p class="focus-note">サムネイルの中心：画像をタップ／クリックした場所が、一覧の正方形表示の中心になります。拡大スライダーで切り抜き範囲を狭められます。</p>
            <span class="focus-source" data-focus-source>
              <img data-focus-source-img alt="選択した画像のプレビュー">
              <span class="focus-marker" data-focus-marker></span>
            </span>
            <p class="focus-preview-label">正方形プレビュー</p>
            <div class="focus-preview"><img data-focus-preview-img alt="正方形トリミングのプレビュー"></div>
            <div class="focus-zoom">
              <label>拡大（ズーム） <input type="range" data-zoom-slider min="1" max="3" step="0.05" value="${CROP_ZOOM_DEFAULT}"></label>
              <span class="focus-zoom-value" data-zoom-value>${CROP_ZOOM_DEFAULT.toFixed(2)}×</span>
            </div>
          </div>
        </div>
        <label>タイトル <input type="text" name="title" maxlength="60"></label>
        <label>一言 <textarea name="comment" maxlength="200" rows="3"></textarea></label>
        <div data-preset-tags>
          <label>タグ（カンマ・空白区切り、最大5個） <input type="text" name="tags" data-tags-input maxlength="120" placeholder="例： 中華、ゆるダボ、ピンク"></label>
          ${presetChipsHtml(presets)}
        </div>
        <label><input type="checkbox" name="draft" value="1"> 下書きにする</label>
        <button type="submit">投稿する</button>
      </form>
      <h2>投稿一覧</h2>
      <ul>${rows}</ul>
      <h2>いつものタグ</h2>
      <p class="preset-note">投稿・編集フォームで、タップするだけでタグに付けられる定番タグです。</p>
      ${presets.length ? `<ul class="preset-list">${presets.map((p) => `
        <li><span class="tag-chip">#${escapeHtml(p.label)}</span>
          <form method="POST" action="./preset-tags/${p.id}/delete" onsubmit="return confirm('このタグを「いつものタグ」から削除しますか？')">
            <button type="submit">削除</button>
          </form></li>`).join("")}
      </ul>` : "<p>まだ登録がありません。</p>"}
      <form method="POST" action="./preset-tags">
        <label>タグを追加 <input type="text" name="label" maxlength="40" placeholder="例： ピンク"></label>
        <button type="submit">追加する</button>
      </form>
      <form method="POST" action="./logout"><button type="submit">ログアウト</button></form>
    </section>`);
}

function renderAdminEdit(post, message = "", presets = []) {
  const tagsText = splitTags(post.tags).join(", ");
  // プレビュー画像は管理専用ルート（../../img/... = /<ADMIN_PATH>/img/...）から出す。
  // 公開側 /img/ は公開中投稿しか返さないため、下書きの焦点指定にはこちらを使う。
  const savedZoom = parseCropZoom(post.crop_zoom, CROP_ZOOM_DEFAULT);
  const focusPicker = post.image_key ? `
        <div data-focus-picker>
          <input type="hidden" name="crop_x" data-crop-x value="${parseCropValue(post.crop_x, CROP_DEFAULT_X)}">
          <input type="hidden" name="crop_y" data-crop-y value="${parseCropValue(post.crop_y, CROP_DEFAULT_Y)}">
          <input type="hidden" name="crop_zoom" data-crop-zoom value="${savedZoom}">
          <input type="hidden" name="img_w" data-img-w value="${parseImageDim(post.img_w) ?? ""}">
          <input type="hidden" name="img_h" data-img-h value="${parseImageDim(post.img_h) ?? ""}">
          <div class="focus-picker" data-focus-ui>
            <p class="focus-note">サムネイルの中心：画像をタップ／クリックした場所が、一覧の正方形表示の中心になります。拡大スライダーで切り抜き範囲を狭められます。</p>
            <span class="focus-source" data-focus-source>
              <img data-focus-source-img src="../../img/${escapeHtml(post.image_key)}" alt="${escapeHtml(post.title || "コーデ")}">
              <span class="focus-marker" data-focus-marker></span>
            </span>
            <p class="focus-preview-label">正方形プレビュー</p>
            <div class="focus-preview"><img data-focus-preview-img src="../../img/${escapeHtml(post.image_key)}" alt="正方形トリミングのプレビュー"></div>
            <div class="focus-zoom">
              <label>拡大（ズーム） <input type="range" data-zoom-slider min="1" max="3" step="0.05" value="${savedZoom}"></label>
              <span class="focus-zoom-value" data-zoom-value>${savedZoom.toFixed(2)}×</span>
            </div>
          </div>
        </div>` : "";
  return pageShell("投稿を編集", `
    <section class="admin">
      <h2>投稿 #${post.id} を編集</h2>
      ${message ? `<p class="error">${escapeHtml(message)}</p>` : ""}
      <form method="POST" action="">
        ${focusPicker}
        <label>タイトル <input type="text" name="title" maxlength="60" value="${escapeHtml(post.title || "")}"></label>
        <label>一言 <textarea name="comment" maxlength="200" rows="3">${escapeHtml(post.comment || "")}</textarea></label>
        <div data-preset-tags>
          <label>タグ（カンマ・空白区切り、最大5個） <input type="text" name="tags" data-tags-input maxlength="120" value="${escapeHtml(tagsText)}"></label>
          ${presetChipsHtml(presets)}
        </div>
        <label><input type="checkbox" name="draft" value="1" ${post.is_published ? "" : "checked"}> 下書きにする</label>
        <button type="submit">保存する</button>
      </form>
      <p><a href="../../">← 管理トップへもどる</a></p>
    </section>`);
}

/* ============================== 小物 ============================== */

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function parseCookies(request) {
  const header = request.headers.get("Cookie") || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function randomId() {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function notFound() {
  return new Response("Not Found", { status: 404 });
}
