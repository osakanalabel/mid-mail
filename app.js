// ── ストレージ ──────────────────────────────────────────────
const NS = 'mid-mail:v1';

function load() {
  try {
    return JSON.parse(localStorage.getItem(NS)) || {};
  } catch {
    return {};
  }
}

function save(data) {
  localStorage.setItem(NS, JSON.stringify(data));
}

function getData() {
  const d = load();
  return {
    recipients: d.recipients || [],
    templates:  d.templates  || [],
  };
}

function setData(patch) {
  save({ ...load(), ...patch });
}

// ── プレースホルダ展開 ─────────────────────────────────────
const PLACEHOLDERS = [
  { token: '<xxxx年xx月xx日>', label: '長い日付', expand: () => {
    const d = new Date();
    return `${d.getFullYear()}年${d.getMonth()+1}月${d.getDate()}日`;
  }},
  { token: '<MM/DD>', label: '短い日付', expand: () => {
    const d = new Date();
    return `${String(d.getMonth()+1).padStart(2,'0')}/${String(d.getDate()).padStart(2,'0')}`;
  }},
];

function expandPlaceholders(text) {
  let result = text;
  for (const p of PLACEHOLDERS) {
    result = result.replaceAll(p.token, p.expand());
  }
  return result;
}

// ── ID生成 ─────────────────────────────────────────────────
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// ── Gmail 送信 ─────────────────────────────────────────────
let accessToken = null;
let tokenClient = null;

const TOKEN_KEY = NS + ':token';
const FORCE_CONSENT_KEY = NS + ':force_consent';
const PROFILE_KEY = NS + ':profile';
const PENDING_KEY = NS + ':pending';
const PENDING_MAX_AGE = 30 * 60 * 1000;

// silentReauth 実行中だけ error_callback を横取りするためのフック
let authErrorHandler = null;

// 送信フロー中に認証失敗扱いになったか。立っている状態で認証成功が届いたら
// （遅延成功・サインイン画面からの再サインイン）「もう一度送信」を案内する
let resumeSendHint = false;

// 有効な保存トークンを { token, expiresAt } で返す。無効/期限切れなら null。
function loadStoredToken() {
  try {
    const { token, expiresAt } = JSON.parse(localStorage.getItem(TOKEN_KEY) || '{}');
    if (token && expiresAt && Date.now() < expiresAt) return { token, expiresAt };
  } catch {}
  return null;
}

function storeToken(token, expiresInSec) {
  // 60秒の安全マージン：API リクエスト実行中の期限切れを防ぐ
  localStorage.setItem(TOKEN_KEY, JSON.stringify({
    token,
    expiresAt: Date.now() + (expiresInSec - 60) * 1000,
  }));
}

function clearStoredToken() {
  localStorage.removeItem(TOKEN_KEY);
}

// 期限切れを含め、トークンの保存記録があるか（= 以前サインインしたことがあるか）。
// signOut() や再認証失敗時は記録ごと消えるので false に戻る。
function hadStoredToken() {
  try {
    return !!JSON.parse(localStorage.getItem(TOKEN_KEY) || '{}').token;
  } catch {}
  return false;
}

// レスポンスに必須スコープ（gmail.send）が含まれるか検証。
// 欠けていればトークンを revoke し、次回強制同意フラグを立てて false を返す。
function verifyRequiredScopes(resp) {
  const granted = new Set((resp.scope || '').split(/\s+/));
  if (granted.has('https://www.googleapis.com/auth/gmail.send')) return true;
  // 取得済みトークンを即 revoke して残骸を残さない
  google.accounts.oauth2.revoke(resp.access_token, () => {});
  // 次回は強制同意でリトライさせる
  localStorage.setItem(FORCE_CONSENT_KEY, 'true');
  return false;
}

function initAuth() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.clientId,
    scope: 'https://www.googleapis.com/auth/gmail.send email profile',
    // prompt はここでは指定しない（requestAccessToken 呼び出し時に動的に渡す）
    callback: async (resp) => {
      if (resp.error) {
        showToast('認証に失敗しました', 'error');
        return;
      }
      // 必須スコープ検証：gmail.send が付与されなかったら保存せず中断
      if (!verifyRequiredScopes(resp)) {
        showToast('Gmailの送信権限が付与されませんでした。再度サインインしてください', 'error');
        return;
      }
      localStorage.removeItem(FORCE_CONSENT_KEY);
      accessToken = resp.access_token;
      storeToken(resp.access_token, Number(resp.expires_in) || 3600);
      $('overlay-auth').classList.add('hidden');
      if (resumeSendHint) {
        resumeSendHint = false;
        showToast('認証を回復しました。もう一度「送信」を押してください', 'info', 5000);
      }
      await fetchAndShowEmail();
    },
    // ポップアップ起動失敗・途中閉じは callback ではなくこちらに来る
    error_callback: (err) => {
      if (authErrorHandler) { authErrorHandler(err); return; }
      showToast('認証に失敗しました', 'error');
    },
  });
}

// 無音再認証（prompt: ''）。送信直前のトークン更新で共通使用。
// 成功で resolve、失敗（エラー・スコープ不足・ポップアップ起動失敗・タイムアウト）で reject。
// callback / error_callback を一時的に差し替え、終了後に必ず元へ戻す。
// ポップアップブロック時はどちらのコールバックも呼ばれないことがあるため、
// タイムアウトで必ず決着させる（未解決の Promise が残るとスプラッシュ等が固まる）。
function silentReauth() {
  return new Promise((resolve, reject) => {
    const orig = tokenClient.callback;
    let timer = null;
    const finish = (settle, arg) => {
      clearTimeout(timer);
      tokenClient.callback = orig;
      authErrorHandler = null;
      settle(arg);
    };
    timer = setTimeout(() => finish(reject, new Error('TIMEOUT')), 15 * 1000);
    authErrorHandler = (err) => {
      const type = err?.type || 'POPUP_ERROR';
      // Safari系では認証成功の直前に popup_closed が誤発火することがある
      // （ポップアップ監視の制限による競合）。即 reject せず、本物の成功
      // コールバックを3秒だけ待つ。popup_failed_to_open はポップアップ自体が
      // 存在せず成功が届くことはないので即 reject。
      if (type === 'popup_failed_to_open') {
        finish(reject, new Error(type));
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => finish(reject, new Error(type)), 3000);
    };
    tokenClient.callback = (resp) => {
      if (resp.error) { finish(reject, new Error(resp.error)); return; }
      if (!verifyRequiredScopes(resp)) {
        finish(reject, new Error('INSUFFICIENT_SCOPES'));
        return;
      }
      localStorage.removeItem(FORCE_CONSENT_KEY);
      accessToken = resp.access_token;
      storeToken(resp.access_token, Number(resp.expires_in) || 3600);
      finish(resolve);
    };
    tokenClient.requestAccessToken({ prompt: '' });
  });
}

// PWA standalone（ホーム画面アイコン）起動かどうか
function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
}

// 起動時のトークンチェック。起動時には無音再認証を行わない
// （ユーザー操作起点でないポップアップは iOS PWA でブロックされ得るため）。
// - 有効なトークンあり → そのまま起動
// - 期限切れだが以前サインイン済み（強制同意フラグなし）→ サインイン画面は出さず
//   メイン画面で起動（送信元はキャッシュ表示）。再認証は送信ボタン押下時の
//   鮮度チェックがユーザー操作内で行う
// - 完全初回 / signOut後 / 強制同意フラグあり → サインイン画面
async function checkTokenOnLaunch() {
  const stored = loadStoredToken();

  if (stored) {
    accessToken = stored.token;
    await fetchAndShowEmail();
    return;
  }

  const forceConsent = localStorage.getItem(FORCE_CONSENT_KEY) === 'true';
  if (hadStoredToken() && !forceConsent) {
    showCachedProfile();
    return;
  }

  $('overlay-auth').classList.remove('hidden');
}

async function fetchAndShowEmail() {
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    const data = await res.json();
    const name  = data.name  || '';
    const email = data.email || '';
    if (!email) throw new Error('no email');  // エラーレスポンス等。キャッシュを空で上書きしない
    $('from-email').textContent = name ? `${name}<${email}>` : email;
    // トークン失効中の起動時（メイン画面のまま）の表示用にキャッシュ
    localStorage.setItem(PROFILE_KEY, JSON.stringify({ name, email }));
  } catch {
    showCachedProfile();
  }
}

// キャッシュ済みプロフィールを送信元欄に表示（トークン失効中の起動時用）
function showCachedProfile() {
  let text = '';
  try {
    const { name, email } = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}');
    if (email) text = name ? `${name}<${email}>` : email;
  } catch {}
  $('from-email').textContent = text;
}

function signOut() {
  google.accounts.oauth2.revoke(accessToken, () => {});
  accessToken = null;
  clearStoredToken();
  localStorage.removeItem(PROFILE_KEY);
  clearPendingDraft();
  // 次回サインイン時に必ず同意・アカウント選択を通させる（旧スコープ引き継ぎ事故の防止）
  localStorage.setItem(FORCE_CONSENT_KEY, 'true');
  $('from-email').textContent = '';
  $('overlay-auth').classList.remove('hidden');
}

function encodeBase64url(str) {
  // RFC5322メッセージはASCII範囲で組み立てるのでそのままbtoaできる
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeMimeWord(str) {
  return '=?UTF-8?B?' + btoa(unescape(encodeURIComponent(str))) + '?=';
}

function buildRfc5322(to, subject, body, cc, bcc) {
  const encodedSubject = /[^\x00-\x7F]/.test(subject) ? encodeMimeWord(subject) : subject;
  const lines = [
    'To: ' + to,
    ...(cc  ? ['Cc: '  + cc]  : []),
    ...(bcc ? ['Bcc: ' + bcc] : []),
    'Subject: ' + encodedSubject,
    'X-Mailer: MID-MAIL',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    btoa(unescape(encodeURIComponent(body))),
  ];
  return lines.join('\r\n');
}

async function sendEmail(to, subject, body, cc, bcc) {
  const raw = encodeBase64url(buildRfc5322(to, subject, body, cc, bcc));
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || 'Gmail API error');
  }
}

async function requestTokenAndSend(to, subject, body) {
  if (accessToken) {
    await doSend(to, subject, body);
    return;
  }
  // トークン切れ：無音再認証してから送信
  try {
    await silentReauth();
    $('overlay-auth').classList.add('hidden');
    await fetchAndShowEmail();
    await doSend(to, subject, body);
  } catch {
    resumeSendHint = true;
    showToast('認証に失敗しました', 'error');
    $('overlay-auth').classList.remove('hidden');
  }
}

async function doSend(to, subject, body) {
  const selfEmail = $('from-email').textContent.replace(/.*<(.+)>/, '$1') || $('from-email').textContent;
  const cc  = $('chk-cc-self').checked  ? selfEmail : null;
  const bcc = $('chk-bcc-self').checked ? selfEmail : null;
  setBtnSendLoading(true);
  try {
    await sendEmail(to, subject, body, cc, bcc);
    openModal('dialog-sent');
  } catch (e) {
    if (e.message.includes('401') || e.message.includes('invalid')) {
      accessToken = null;
      clearStoredToken();
      resumeSendHint = true;
      $('overlay-auth').classList.remove('hidden');
      showToast('認証切れです。再度サインインしてください', 'error');
    } else {
      showToast('送信失敗: ' + e.message, 'error');
    }
  } finally {
    setBtnSendLoading(false);
  }
}

// ── UI ヘルパー ────────────────────────────────────────────
function $(id) { return document.getElementById(id); }

function resetToastAnimation(el) {
  el.style.animation = 'none';
  el.offsetHeight; // reflow
  el.style.animation = '';
}

// type: 'success'（緑）/ 'error'（赤）/ 'info'（amber、次の操作の案内）
function showToast(msg, type = 'success', duration = 3000) {
  const el = $('toast');
  if (el._setupHandler) {
    el.removeEventListener('click', el._setupHandler);
    el._setupHandler = null;
  }
  el.textContent = msg;
  el.className = [
    'fixed top-4 left-1/2 -translate-x-1/2 z-50 px-5 py-3 rounded-xl text-white text-sm font-medium shadow-lg',
    { success: 'bg-green-600', error: 'bg-red-500', info: 'bg-amber-dark' }[type] || 'bg-red-500',
  ].join(' ');
  el.classList.remove('hidden');
  resetToastAnimation(el);
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add('hidden'), duration);
}

// ── 認証前の入力退避 ───────────────────────────────────────
// 送信ボタンからの再認証中に PWA が再読み込みされると、編集した件名・本文が
// 定型文に戻ってしまう。再認証に入る直前だけ退避し、次回起動時に復元する。
// 普段のリロードで定型文に戻る挙動は変えない（退避は認証をはさむときだけ）。
function savePendingDraft(recipientId) {
  localStorage.setItem(PENDING_KEY, JSON.stringify({
    recipientId,
    templateId: $('select-template').value,
    subject:    $('preview-subject').value,
    body:       $('preview-body').value,
    ccSelf:     $('chk-cc-self').checked,
    bccSelf:    $('chk-bcc-self').checked,
    savedAt:    Date.now(),
  }));
}

function clearPendingDraft() {
  localStorage.removeItem(PENDING_KEY);
}

// 退避分が PENDING_MAX_AGE 以内なら復元して true。復元は1回限り（読んだら消す）。
// 送り先・定型文が削除済みなら、その選択は現状のまま。
function restorePendingDraft() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null'); } catch {}
  clearPendingDraft();
  if (!d || !d.savedAt || Date.now() - d.savedAt > PENDING_MAX_AGE) return false;

  const { recipients, templates } = getData();
  if (templates.find(t => t.id === d.templateId))  $('select-template').value  = d.templateId;
  if (recipients.find(r => r.id === d.recipientId)) $('select-recipient').value = d.recipientId;
  $('preview-subject').value = d.subject ?? '';
  $('preview-body').value    = d.body ?? '';
  $('chk-cc-self').checked   = !!d.ccSelf;
  $('chk-bcc-self').checked  = !!d.bccSelf;
  updateResetBtn();
  updateSendBtn();
  return true;
}

function setBtnSendLoading(loading) {
  const btn = $('btn-send');
  btn.disabled = loading;
  btn.textContent = loading ? '送信中…' : '送信';
}

function setView(name) {
  $('view-settings').classList.toggle('hidden', name !== 'settings');
}

function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(id) { $(id).classList.add('hidden'); }

// ── メイン画面 ─────────────────────────────────────────────
function populateSelects() {
  const { recipients, templates } = getData();
  const last = JSON.parse(localStorage.getItem(NS + ':last') || '{}');

  const rSel = $('select-recipient');
  rSel.innerHTML = recipients.length
    ? recipients.map(r => `<option value="${r.id}">${r.label}</option>`).join('')
    : '<option value="">（右上の歯車から設定してください）</option>';
  if (last.recipientId && recipients.find(r => r.id === last.recipientId)) {
    rSel.value = last.recipientId;
  }

  const tSel = $('select-template');
  tSel.innerHTML = templates.length
    ? templates.map(t => `<option value="${t.id}">${t.label}</option>`).join('')
    : '<option value="">（右上の歯車から設定してください）</option>';
  if (last.templateId && templates.find(t => t.id === last.templateId)) {
    tSel.value = last.templateId;
  }

  $('chk-cc-self').checked  = !!last.ccSelf;
  $('chk-bcc-self').checked = !!last.bccSelf;

  updatePreview();
  updateSendBtn();
}

function updatePreview() {
  const { templates } = getData();
  const tId = $('select-template').value;
  const t = templates.find(x => x.id === tId);
  $('preview-subject').value = t ? expandPlaceholders(t.subject) : '';
  $('preview-body').value    = t ? expandPlaceholders(t.body)    : '';
  updateResetBtn();
}

// 件名・本文が定型文（プレースホルダ展開後）と違うときだけリセットを有効化。
// 押せる状態そのものが「編集済み」のサインになる。
function updateResetBtn() {
  const { templates } = getData();
  const t = templates.find(x => x.id === $('select-template').value);
  const dirty = !!t && (
    $('preview-subject').value !== expandPlaceholders(t.subject) ||
    $('preview-body').value    !== expandPlaceholders(t.body)
  );
  $('btn-reset').disabled = !dirty;
}

function updateSendBtn() {
  const { recipients, templates } = getData();
  const hasR = recipients.length > 0 && $('select-recipient').value;
  const hasT = templates.length > 0 && $('select-template').value;
  $('btn-send').disabled = !(hasR && hasT);
}

// ── 設定画面 ───────────────────────────────────────────────
function renderSettings() {
  const { recipients, templates } = getData();

  $('list-recipients').innerHTML = recipients.map(r => `
    <li class="flex items-center justify-between bg-white rounded-xl px-4 py-3 border border-cream-dark">
      <div>
        <p class="text-sm font-medium">${escHtml(r.label)}</p>
        <p class="text-xs text-gray-400">${escHtml(r.email)}</p>
      </div>
      <button class="text-amber text-sm font-medium" data-edit-recipient="${r.id}">編集</button>
    </li>
  `).join('');

  $('list-templates').innerHTML = templates.map(t => `
    <li class="flex items-center justify-between bg-white rounded-xl px-4 py-3 border border-cream-dark">
      <div class="min-w-0 mr-2">
        <p class="text-sm font-medium">${escHtml(t.label)}</p>
        <p class="text-xs text-gray-400 truncate">${escHtml(t.subject)}</p>
      </div>
      <button class="text-amber text-sm font-medium shrink-0" data-edit-template="${t.id}">編集</button>
    </li>
  `).join('');
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── 削除確認 ───────────────────────────────────────────────
let pendingDelete = null;

// ── 送り先モーダル ─────────────────────────────────────────
let editingRecipientId = null;

function openRecipientModal(id = null) {
  editingRecipientId = id;
  const r = id ? getData().recipients.find(x => x.id === id) : null;
  $('modal-recipient-label').value = r ? r.label : '';
  $('modal-recipient-email').value = r ? r.email : '';
  $('modal-recipient-delete').classList.toggle('hidden', !id);
  openModal('modal-recipient');
}

function saveRecipient() {
  const label = $('modal-recipient-label').value.trim();
  const email = $('modal-recipient-email').value.trim();
  if (!label || !email) { showToast('名前とメールアドレスを入力してください', 'error'); return; }

  const data = getData();
  if (editingRecipientId) {
    data.recipients = data.recipients.map(r =>
      r.id === editingRecipientId ? { ...r, label, email } : r
    );
  } else {
    data.recipients.push({ id: uid(), label, email });
  }
  setData({ recipients: data.recipients });
  closeModal('modal-recipient');
  renderSettings();
  populateSelects();
}

function deleteRecipient() {
  if (!editingRecipientId) return;
  const r = getData().recipients.find(x => x.id === editingRecipientId);
  if (!r) return;
  $('dialog-delete-target').textContent = `「${r.label}」を削除します。`;
  pendingDelete = () => {
    const data = getData();
    data.recipients = data.recipients.filter(x => x.id !== editingRecipientId);
    setData({ recipients: data.recipients });
    closeModal('modal-recipient');
    renderSettings();
    populateSelects();
  };
  openModal('dialog-delete');
}

// ── 定型文モーダル ─────────────────────────────────────────
let editingTemplateId = null;

function openTemplateModal(id = null) {
  editingTemplateId = id;
  const t = id ? getData().templates.find(x => x.id === id) : null;
  $('modal-template-label').value   = t ? t.label   : '';
  $('modal-template-subject').value = t ? t.subject : '';
  $('modal-template-body').value    = t ? t.body    : '';
  $('modal-template-delete').classList.toggle('hidden', !id);

  // プレースホルダ挿入ボタンを生成（件名・本文共通）
  function makePlaceholderBtns(containerId, targetId) {
    const container = $(containerId);
    container.innerHTML = PLACEHOLDERS.map(p =>
      `<button type="button" data-token="${p.token}"
        class="rounded-lg border border-gray-300 px-3 py-1 text-xs text-gray-600 bg-white active:bg-gray-100">
        ${p.label}
      </button>`
    ).join('');
    container.onclick = (e) => {
      const token = e.target.closest('[data-token]')?.dataset.token;
      if (!token) return;
      const el = $(targetId);
      const start = el.selectionStart;
      const end   = el.selectionEnd;
      el.value = el.value.slice(0, start) + token + el.value.slice(end);
      el.selectionStart = el.selectionEnd = start + token.length;
      el.focus();
    };
  }
  makePlaceholderBtns('placeholder-btns-subject', 'modal-template-subject');
  makePlaceholderBtns('placeholder-btns', 'modal-template-body');

  openModal('modal-template');
}

function saveTemplate() {
  const label   = $('modal-template-label').value.trim();
  const subject = $('modal-template-subject').value.trim();
  const body    = $('modal-template-body').value.replace(/\r\n|\r|\n/g, '\n');
  if (!label || !subject) { showToast('名前と件名を入力してください', 'error'); return; }

  const data = getData();
  if (editingTemplateId) {
    data.templates = data.templates.map(t =>
      t.id === editingTemplateId ? { ...t, label, subject, body } : t
    );
  } else {
    data.templates.push({ id: uid(), label, subject, body });
  }
  setData({ templates: data.templates });
  closeModal('modal-template');
  renderSettings();
  populateSelects();
}

function deleteTemplate() {
  if (!editingTemplateId) return;
  const t = getData().templates.find(x => x.id === editingTemplateId);
  if (!t) return;
  $('dialog-delete-target').textContent = `「${t.label}」を削除します。`;
  pendingDelete = () => {
    const data = getData();
    data.templates = data.templates.filter(x => x.id !== editingTemplateId);
    setData({ templates: data.templates });
    closeModal('modal-template');
    renderSettings();
    populateSelects();
  };
  openModal('dialog-delete');
}

// ── アプリの再読み込み ─────────────────────────────────────
// iOS の PWA にはスーパーリロードがないための代替。index.html をキャッシュを
// 使わずに取り直してから再読み込みする。JS/CSS は ?v= 付きなので一緒に更新される。
// 圏外などで取得できないときは、再読み込みせず今の画面を維持する。
async function reloadApp() {
  const btn = $('btn-reload');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '読み込み中…';
  try {
    const res = await fetch(location.pathname + location.search, { cache: 'reload' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    await res.text(); // 最後まで受信してキャッシュを確実に更新する
    location.reload();
  } catch {
    btn.disabled = false;
    btn.textContent = label;
    showToast('再読み込みできませんでした。通信状況を確認してください', 'error');
  }
}

// ── イベント登録 ───────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {

  populateSelects();
  // 認証中の再読み込みで退避された入力があれば、定型文展開の上から復元
  const restoredDraft = restorePendingDraft();

  // ヘッダにバージョン表示（<meta name="app-version"> から）
  const v = document.querySelector('meta[name="app-version"]')?.content || '';
  const vEl = $('app-version');
  if (vEl) vEl.textContent = v ? 'v' + v : '';
  $('settings-version').textContent = v ? 'v' + v : '';

  // PWA standalone 起動時のみスプラッシュを表示（白画面対策）。
  // 通常ブラウザ起動時は出さず即チェックへ。
  const showSplash = isStandalone();
  if (!showSplash) $('overlay-splash').classList.add('hidden');

  // GIS読み込み完了を待って認証初期化・起動時チェック
  // GISはasync読み込みのためポーリングで待つ
  const waitForGis = setInterval(() => {
    if (typeof google === 'undefined') return;
    clearInterval(waitForGis);
    initAuth();

    // 起動時トークンチェック。standalone のときはスプラッシュ最低1秒と並行。
    const waits = [checkTokenOnLaunch()];
    if (showSplash) waits.push(new Promise(r => setTimeout(r, 1000)));
    Promise.all(waits).then(() => {
      $('overlay-splash').classList.add('hidden');
      // 復元の案内はスプラッシュが消えてから。サインイン画面が出ている場合は
      // ここでは出さず、サインイン成功時に「認証を回復しました」で案内する
      if (restoredDraft) {
        if ($('overlay-auth').classList.contains('hidden')) {
          showToast('送信されていません。もう一度「送信」を押してください', 'info', 5000);
        } else {
          resumeSendHint = true;
        }
      }
    });

    // サインインボタン：初回・signOut直後・スコープ不足後は強制同意、
    // それ以外は無音再認証
    $('btn-auth').addEventListener('click', () => {
      const forceConsent = localStorage.getItem(FORCE_CONSENT_KEY) === 'true';
      const prompt = (forceConsent || !accessToken) ? 'consent select_account' : '';
      tokenClient.requestAccessToken({ prompt });
    });
  }, 100);

  // サインアウト
  $('btn-signout').addEventListener('click', () => openModal('dialog-signout'));
  $('btn-signout-cancel').addEventListener('click', () => closeModal('dialog-signout'));
  $('btn-signout-confirm').addEventListener('click', () => {
    closeModal('dialog-signout');
    signOut();
  });

  // 設定画面 開閉
  $('btn-settings').addEventListener('click', () => {
    renderSettings();
    setView('settings');
  });
  $('btn-settings-close').addEventListener('click', () => {
    setView('main');
    populateSelects();
  });

  // アプリの再読み込み
  $('btn-reload').addEventListener('click', reloadApp);

  // セレクト変更
  $('select-template').addEventListener('change', updatePreview);
  $('select-recipient').addEventListener('change', updateSendBtn);

  // 件名・本文のリセット（定型文から再展開）。編集検知でボタンの有効/無効を更新
  $('preview-subject').addEventListener('input', updateResetBtn);
  $('preview-body').addEventListener('input', updateResetBtn);
  $('btn-reset').addEventListener('click', updatePreview);

  // 送信ボタン → トークン鮮度チェック → 確認ダイアログ
  $('btn-send').addEventListener('click', async () => {
    const { recipients } = getData();
    const rId = $('select-recipient').value;
    const r = recipients.find(x => x.id === rId);
    if (!r) return;

    // GIS 読み込み前は再認証できない（tokenClient が null のまま進むと
    // 認証失敗扱いになりサインイン状態を消してしまう）
    if (!tokenClient) {
      showToast('読み込み中です。少し待ってから送信してください', 'error');
      return;
    }

    // トークン残り時間チェック。残り5分以下（失効済み含む）なら確認ダイアログを
    // 開く前に無音再認証。送信ボタン押下時に切れていてダイアログ後にエラー、を防ぐ。
    const stored = loadStoredToken();
    const remaining = stored ? stored.expiresAt - Date.now() : -1;
    if (remaining <= 5 * 60 * 1000) {
      // 同意画面などで時間がかかり PWA が再読み込みされても入力を失わないよう退避。
      // silentReauth() より前・同じタップ内で同期的に行う（await を挟まない）
      savePendingDraft(r.id);
      try {
        await silentReauth();
        $('overlay-auth').classList.add('hidden');
        await fetchAndShowEmail();
      } catch {
        // 猶予をすり抜けて成功が遅れて届いた場合、元のコールバックが
        // トークンを保存済みのことがある。失敗扱いにする前に再確認し、
        // 復活していればそのまま続行。
        const recovered = loadStoredToken();
        if (recovered) {
          accessToken = recovered.token;
        } else {
          // 再認証失敗 → サインイン画面へ（確認ダイアログは開かない）
          accessToken = null;
          clearStoredToken();
          localStorage.setItem(FORCE_CONSENT_KEY, 'true');
          resumeSendHint = true;
          $('overlay-auth').classList.remove('hidden');
          showToast('認証切れです。再度サインインしてください', 'error');
          return;
        }
      }
    }

    // 確認ダイアログまで来たら退避は不要
    clearPendingDraft();
    $('dialog-to').textContent = '送信先：' + r.email;
    openModal('dialog-confirm');
  });

  $('btn-cancel').addEventListener('click', () => closeModal('dialog-confirm'));

  $('btn-confirm').addEventListener('click', () => {
    closeModal('dialog-confirm');
    const { recipients, templates } = getData();
    const r = recipients.find(x => x.id === $('select-recipient').value);
    const t = templates.find(x => x.id === $('select-template').value);
    if (!r || !t) return;
    localStorage.setItem(NS + ':last', JSON.stringify({
      recipientId: r.id,
      templateId:  t.id,
      ccSelf:  $('chk-cc-self').checked,
      bccSelf: $('chk-bcc-self').checked,
    }));
    const subject = $('preview-subject').value;
    const body    = $('preview-body').value.replace(/\r\n|\r|\n/g, '\r\n');
    requestTokenAndSend(r.email, subject, body);
  });

  // 送り先
  $('btn-add-recipient').addEventListener('click', () => openRecipientModal());
  $('modal-recipient-cancel').addEventListener('click', () => closeModal('modal-recipient'));
  $('modal-recipient-save').addEventListener('click', saveRecipient);
  $('modal-recipient-delete').addEventListener('click', deleteRecipient);

  // 定型文
  $('btn-add-template').addEventListener('click', () => openTemplateModal());
  $('modal-template-cancel').addEventListener('click', () => closeModal('modal-template'));
  $('modal-template-save').addEventListener('click', saveTemplate);
  $('modal-template-delete').addEventListener('click', deleteTemplate);

  // 送信完了ダイアログ
  $('btn-sent-ok').addEventListener('click', () => closeModal('dialog-sent'));

  // 削除確認ダイアログ
  $('btn-delete-cancel').addEventListener('click', () => {
    pendingDelete = null;
    closeModal('dialog-delete');
  });
  $('btn-delete-confirm').addEventListener('click', () => {
    closeModal('dialog-delete');
    if (pendingDelete) {
      const fn = pendingDelete;
      pendingDelete = null;
      fn();
    }
  });

  // 設定リストの編集ボタン（委譲）
  $('list-recipients').addEventListener('click', e => {
    const id = e.target.dataset.editRecipient;
    if (id) openRecipientModal(id);
  });
  $('list-templates').addEventListener('click', e => {
    const id = e.target.dataset.editTemplate;
    if (id) openTemplateModal(id);
  });

  // ダイアログ背景クリックで閉じる
  ['dialog-confirm', 'dialog-signout', 'dialog-delete', 'dialog-sent', 'modal-recipient', 'modal-template'].forEach(id => {
    $(id).addEventListener('click', e => {
      if (e.target === $(id)) closeModal(id);
    });
  });
});
