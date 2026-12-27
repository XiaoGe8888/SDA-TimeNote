// =============================================================
// 行事曆／記事本系統（獨立新專案：程式碼、KV 資料庫都跟 SDA 分開）
// Phase 1：核心資料骨架與基本存取
// Phase 2：新增待辦清單／倒數日期／日期計算機（一樣是 LINE＋KV，不是App）
// Phase 3：改成「同一個LINE帳號」模式——不再需要自己的LINE官方帳號，
//          改由「日常小秘書」(SDA) 的 _worker.js 收到訊息後，把看起來像
//          calnote指令的訊息轉送過來這支 Worker 的 /internal/dispatch，
//          這支 Worker 處理完回傳文字，SDA 再統一回覆到 LINE。
//          使用者只需要加「日常小秘書」一個LINE好友，不用另外加好友。
//
// 涵蓋指令（詳見規格 #編號）：
//   行程：#01 #06 #10 #11 #12 #13 #14
//   記事：#22 #23 #31 #32 #40
//   待辦清單：#99 #100 #101 #102 #104（#103 提醒、#105 批次封存未做）
//   倒數日期：#106 #107 #108 #109 #111（#110 到期自動推播未做）
//   日期計算機：#112 #113 #114 #115 #116（全部完成，純計算無資料表）
//
// 本檔案的程式碼跟 KV 資料庫都還是跟 SDA 現有的 _worker.js 完全分開、
// 各自獨立；只有「同一個LINE帳號」這件事，是透過 SDA 那邊轉送訊息過來
// 做到的，不是把兩邊的程式碼合併成一份。
//
// 需要的 Cloudflare 設定（部署時由使用者自行建立，程式碼不內含
// 任何真實金鑰）：
//   - KV Namespace binding：CALNOTE_KV
//   - 環境變數（Phase 3「同一個LINE帳號」模式必填）：
//       CALNOTE_INTERNAL_SECRET  一組自己取的亂數字串，SDA那邊要設定
//                                一模一樣的值，兩邊用這組密鑰互相確認
//                                身分；不要跟任何LINE金鑰共用同一個值。
//   - 環境變數（選填——只有「不想透過SDA轉送、想讓calnote自己當一個
//     獨立LINE官方帳號」時才需要設定，兩套模式可以同時存在）：
//       LINE_CHANNEL_SECRET       LINE Messaging API 的 Channel secret
//       LINE_CHANNEL_ACCESS_TOKEN LINE Messaging API 的 Channel access token
//       BOT_MENTION_NAME          群組中用來標記本機器人的文字，預設 "@機器人"
//
// 鐵律（全系統 98 組指令共通，Phase 1 已落實的部分）：
//   - 時區：所有時間一律以 Asia/Taipei（GMT+8）為準。
//   - 流水號不補號：刪除後原編號永久保留，絕不回收或補號。
//   - 高風險二次確認：刪除行程／記事前，一律先回傳確認卡片，
//     點擊允許後才真正執行。
//   - 群組防誤觸：群組／多人聊天室模式下，一般聊天保持靜默，
//     只有透過「@機器人 指令」或 postback（卡片按鈕點擊）才會
//     被處理；1 對 1 聊天不受此限制。
// =============================================================

// ---------------------------------------------------------------
// 時間工具（Asia/Taipei, UTC+8，固定時差，不受夏令時間影響）
// ---------------------------------------------------------------

const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 目前的台灣時間（回傳一個「本地欄位」物件，方便组字串與比較） */
function nowTaipeiParts() {
  return msToTaipeiParts(Date.now());
}

function msToTaipeiParts(ms) {
  const shifted = new Date(ms + TZ_OFFSET_MS);
  return {
    y: shifted.getUTCFullYear(),
    m: shifted.getUTCMonth() + 1,
    d: shifted.getUTCDate(),
    hh: shifted.getUTCHours(),
    mm: shifted.getUTCMinutes(),
    dow: shifted.getUTCDay(), // 0=週日
  };
}

/** 將「台灣時間」的年月日時分，轉成對應的 UTC 毫秒時間戳（用於排序、比較） */
function taipeiPartsToMs(y, m, d, hh = 0, mm = 0) {
  const utcMs = Date.UTC(y, m - 1, d, hh, mm, 0) - TZ_OFFSET_MS;
  return utcMs;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function fmtDate(y, m, d) { return `${y}-${pad2(m)}-${pad2(d)}`; }
function fmtTime(hh, mm) { return `${pad2(hh)}:${pad2(mm)}`; }

/** 把一個毫秒時間戳格式化成台灣時間的 "YYYY-MM-DD HH:MM" */
function fmtTaipei(ms) {
  const p = msToTaipeiParts(ms);
  return `${fmtDate(p.y, p.m, p.d)} ${fmtTime(p.hh, p.mm)}`;
}

/** ISO 格式時間戳記（記錄新增／修改日期用），一律以台灣時間字串儲存，方便人眼閱讀與除錯 */
function nowIsoTaipei() {
  const p = nowTaipeiParts();
  return `${fmtDate(p.y, p.m, p.d)} ${fmtTime(p.hh, p.mm)}:00+08:00`;
}

/** 本週（週一～週日）在台灣時間下的起訖毫秒時間戳 */
function thisWeekRangeMs() {
  const p = nowTaipeiParts();
  const todayMs = taipeiPartsToMs(p.y, p.m, p.d, 0, 0);
  // dow: 0=週日...6=週六 → 轉成「距離本週一有幾天」
  const diffToMonday = (p.dow === 0) ? 6 : (p.dow - 1);
  const startMs = todayMs - diffToMonday * 86400000;
  const endMs = startMs + 7 * 86400000 - 1;
  return { startMs, endMs };
}

/** 本月在台灣時間下的起訖毫秒時間戳 */
function thisMonthRangeMs() {
  const p = nowTaipeiParts();
  return monthRangeMs(p.y, p.m);
}

function monthRangeMs(y, m) {
  const startMs = taipeiPartsToMs(y, m, 1, 0, 0);
  const nextM = m === 12 ? 1 : m + 1;
  const nextY = m === 12 ? y + 1 : y;
  const endMs = taipeiPartsToMs(nextY, nextM, 1, 0, 0) - 1;
  return { startMs, endMs };
}

// -----------------------------------------------------------------------
// 新增查詢維度（今日／明日／指定日期／週報／月報／季報）共用的時間範圍工具
// ----------------------------------------------------------------------
// 這次新增的「今日／明日／指定日期／週報／月報／季報」，待辦／行事曆／記事／
// 倒數日 4 個模組都要用到同一套「算出某個時間範圍的起訖毫秒」邏輯，所以集中
// 寫在這裡，4 個模組各自的指令處理只需要呼叫，不必各自重算一次。
// 鐵律：跟檔案開頭所有時間函式一樣，一律以 Asia/Taipei（GMT+8）為準。

/** 今天在台灣時間下的起訖毫秒時間戳 */
function todayRangeMs() {
  const p = nowTaipeiParts();
  const startMs = taipeiPartsToMs(p.y, p.m, p.d, 0, 0);
  return { startMs, endMs: startMs + 86400000 - 1 };
}

/** 明天在台灣時間下的起訖毫秒時間戳 */
function tomorrowRangeMs() {
  const t = todayRangeMs();
  return { startMs: t.startMs + 86400000, endMs: t.endMs + 86400000 };
}

/** 指定單一日期（年/月/日）在台灣時間下的起訖毫秒時間戳 */
function dayRangeMs(y, m, d) {
  const startMs = taipeiPartsToMs(y, m, d, 0, 0);
  return { startMs, endMs: startMs + 86400000 - 1 };
}

/** 本季（1-3／4-6／7-9／10-12月，日曆季）在台灣時間下的起訖毫秒時間戳 */
function thisQuarterRangeMs() {
  const p = nowTaipeiParts();
  return quarterRangeMs(p.y, Math.ceil(p.m / 3));
}

function quarterRangeMs(y, q) {
  const startM = (q - 1) * 3 + 1; // 1, 4, 7, 10
  const start = monthRangeMs(y, startM);
  const end = monthRangeMs(y, startM + 2); // 季內最後一個月，startM+2 最大是12，不會跨年
  return { startMs: start.startMs, endMs: end.endMs };
}

/** 這次新增：今年（1-12月，日曆年）在台灣時間下的起訖毫秒時間戳。
 *  直接重用已經測過的 monthRangeMs，不另外手刻日期運算，降低時區誤差風險。 */
function thisYearRangeMs() {
  const p = nowTaipeiParts();
  const start = monthRangeMs(p.y, 1);
  const end = monthRangeMs(p.y, 12);
  return { startMs: start.startMs, endMs: end.endMs };
}

/** 把 nowIsoTaipei() 固定格式（"YYYY-MM-DD HH:MM:SS+08:00"）的字串轉回毫秒時間戳。
 *  自己手動解析、不靠 Date 字串解析（不同引擎對非標準格式解讀不一致，這也是
 *  本檔案一開始所有時間函式都手刻、不直接用 new Date(...) 的同一個理由）。
 *  用在「週報/月報/季報」要比對 createdAt／completedAt 是否落在某個期間時。 */
function parseIsoTaipeiMs(s) {
  const m = typeof s === 'string' && s.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\+08:00$/);
  if (!m) return null;
  const [, y, mo, d, hh, mi] = m;
  return taipeiPartsToMs(+y, +mo, +d, +hh, +mi);
}

function msInRange(ms, range) {
  return ms != null && ms >= range.startMs && ms <= range.endMs;
}

// ---------------------------------------------------------------
// KV 輔助：流水號（不補號）＋ 記錄存取
// ---------------------------------------------------------------
//
// Key 設計：
//   cnt:evt:{scope}        行程流水號計數器（純數字字串）
//   cnt:note:{scope}       記事流水號計數器
//   evt:{scope}:{id}       單筆行程 JSON
//   note:{scope}:{id}      單筆記事 JSON
//   pending:{scope}:{token} 待確認的高風險操作（刪除），有 TTL
//
// scope 設計：1 對 1 聊天用 "u:<userId>"，群組用 "g:<groupId>"，
// 多人聊天室用 "r:<roomId>" —— 各自的行程／記事完全獨立。
//
// 流水號「不補號」：一律用目前最大號 + 1 取號，刪除／修改後原編號
// 永久保留，絕不回收。
//
// 已知限制：Cloudflater KV 沒有原子遞增／鎖，此處用「讀取現值→寫回
// +1」的方式取號，並在偵測到目標 key 已存在時重試下一個號碼，作為
// 低流量（個人／小群組使用情境）下的務實折衷。若未來寫入並發量變高
// （例如多個群組同時搶號），建議升級為 Durable Object 實作真正的
// 原子計數器。
// ---------------------------------------------------------------

async function nextId(kv, scope, kind) {
  const counterKey = `cnt:${kind}:${scope}`;
  let current = parseInt((await kv.get(counterKey)) || '0', 10);
  if (!Number.isFinite(current) || current < 0) current = 0;

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = current + 1 + attempt;
    const recKey = `${kind === 'evt' ? 'evt' : 'note'}:${scope}:${candidate}`;
    const exists = await kv.get(recKey);
    if (!exists) {
      await kv.put(counterKey, String(candidate));
      return candidate;
    }
  }
  // 極端情況下（連續碰撞 5 次）直接往後跳一段，犧牲一點編號連續性換取可用性
  const fallback = current + 101;
  await kv.put(counterKey, String(fallback));
  return fallback;
}

function recordKey(kind, scope, id) {
  return `${kind}:${scope}:${id}`;
}

async function getRecord(kv, kind, scope, id) {
  const raw = await kv.get(recordKey(kind, scope, id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function putRecord(kv, kind, scope, id, data) {
  await kv.put(recordKey(kind, scope, id), JSON.stringify(data));
}

async function deleteRecord(kv, kind, scope, id) {
  await kv.delete(recordKey(kind, scope, id));
}

/** 列出某個 scope 下某種資料全部現存的記錄（Phase 1 資料量小，直接 list+get） */
async function listRecords(kv, kind, scope) {
  const prefix = `${kind}:${scope}:`;
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const k of page.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      try { out.push(JSON.parse(raw)); } catch { /* 忽略壞資料 */ }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

// ---------------------------------------------------------------
// 來源 scope 判斷 ＋ 群組防誤觸（鐵律：一般聊天保持靜默）
// ---------------------------------------------------------------

function scopeFromSource(source) {
  if (source.type === 'group') return `g:${source.groupId}`;
  if (source.type === 'room') return `r:${source.roomId}`;
  return `u:${source.userId}`;
}

function isGroupish(source) {
  return source.type === 'group' || source.type === 'room';
}

/**
 * 群組／聊天室中，必須明確 @機器人 才會觸發文字指令；1 對 1 聊天不受限制。
 * 回傳：
 *   - null：群組中沒有被 @機器人，應保持靜默（不處理、不回覆）
 *   - 字串：已去除 mention 片段後，真正要拿去比對指令的文字
 */
function extractCommandText(text, event, source, env) {
  if (!isGroupish(source)) return text;

  // 優先使用 LINE 官方的 mention 物件（使用者在輸入框點選 @ 選單帶出的真正 mention）
  const mention = event?.message?.mention;
  if (mention && Array.isArray(mention.mentionees)) {
    const selfMention = mention.mentionees.find(
      (m) => m.isSelf === true || (env.LINE_BOT_USER_ID && m.userId === env.LINE_BOT_USER_ID)
    );
    if (selfMention) {
      const before = text.slice(0, selfMention.index);
      const after = text.slice(selfMention.index + selfMention.length);
      return (before + after).trim();
    }
    return null; // 有 mention 物件，但沒有一個是標記本機器人 → 不處理
  }

  // 後備方案：使用者手動輸入的純文字 "@機器人 指令"（沒有真正點選 mention UI 時）
  const triggerName = (env.BOT_MENTION_NAME || '@機器人').trim();
  if (text.startsWith(triggerName)) {
    return text.slice(triggerName.length).trim();
  }
  return null;
}

// ---------------------------------------------------------------
// 指令解析：行程（Event）
// ---------------------------------------------------------------

/** #01 快速一行建檔：2026-12-31  10:00  金門—廈門，待訂船票 */
const RE_EVT_CREATE = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})\s+(.+)$/;

/** #06 查詢指定區間行程 */
const RE_EVT_QUERY_BARE = /^查詢行事曆$/;
const RE_EVT_QUERY_WEEK = /^本週行程$/;
const RE_EVT_QUERY_MONTH_BARE = /^本月行程$/;
const RE_EVT_QUERY_MONTH = /^查詢行事曆\s+(\d{4})-(\d{2})$/;

/** 這次新增：今日／明日／指定日期／週報／月報／季報（AI先暫緩，這裡先做
 *  純數字統計版，不含AI生成文字）。跟上面「查詢行事曆 YYYY-MM」同一個
 *  「查詢行事曆+空格+參數」句型，多一組「日」；今日/明日比照「本週行程」
 *  「本月行程」的 bare 片語習慣；週報/月報/季報比照「XX選單」的
 *  「模組名稱在前」構詞，跟「本週行程」分開，一個是列清單、一個是算統計。 */
const RE_EVT_QUERY_TODAY = /^今日行程$/;
const RE_EVT_QUERY_TOMORROW = /^明日行程$/;
const RE_EVT_QUERY_DAY = /^查詢行事曆\s+(\d{4})-(\d{2})-(\d{2})$/;
const RE_EVT_DIGEST_WEEK = /^行事曆週報$/;
const RE_EVT_DIGEST_MONTH = /^行事曆月報$/;
const RE_EVT_DIGEST_QUARTER = /^行事曆季報$/;
const RE_EVT_DIGEST_YEAR = /^行事曆年報$/; // 這次新增

/** 行事曆選單（核心進入點卡片，跟待辦選單同一套做法） */
const RE_EVT_MENU = /^行事曆選單$/;
const RE_EVT_QUERY_MENU = /^行事曆查詢選單$/; // 這次新增：比照待辦的查詢子選單套路

/** #10 更新行程進度狀態 */
const RE_EVT_SET_STATUS = /^行事曆\s*#(\d+)\s*改為\s*(.+)$/;
const RE_EVT_COMPLETE = /^完成行程\s*#(\d+)$/;

/** #11 修改行程時間／刪除行程 */
const RE_EVT_SET_TIME = /^修改行程\s*#(\d+)\s*時間改為\s*(\d{1,2}):(\d{2})$/;
// 這次新增：改標題／改日期——行事曆原本只能改時間（時分），標題打錯字或日期訂錯都只能
// 刪除重建，這裡補上這兩個欄位。改日期刻意只動日期、保留原本的時分不變（跟「改時間」
// 只動時分、保留原本日期不變是對稱的做法），這樣使用者只需要記兩個各自獨立的指令，
// 不用每次都把完整的「日期+時間」一起重打一次。
const RE_EVT_SET_TITLE = /^修改行程\s*#(\d+)\s*標題改為\s*(.+)$/s;
const RE_EVT_SET_DATE = /^修改行程\s*#(\d+)\s*日期改為\s*(\d{4})-(\d{2})-(\d{2})$/;
const RE_EVT_DELETE = /^刪除行程\s*#(\d+)$/;

/** #12 綁定地點 */
const RE_EVT_SET_LOCATION = /^行事曆\s*#(\d+)\s*地點設為\s*(.+)$/;

/** #13 附加備註 */
const RE_EVT_SET_NOTE = /^行事曆\s*#(\d+)\s*備註\s*(.+)$/;

/** #14 標記緊急 */
const RE_EVT_MARK_URGENT = /^將行程\s*#(\d+)\s*設為緊急$/;

function splitTitleStatus(rest) {
  // "金門—廈門，待訂船票" → title="金門—廈門" status="待訂船票"
  // 全半形逗號都接受；若沒有逗號，整段都是標題，狀態留空
  const idx = Math.max(rest.lastIndexOf('，'), rest.lastIndexOf(','));
  if (idx === -1) return { title: rest.trim(), status: '' };
  return { title: rest.slice(0, idx).trim(), status: rest.slice(idx + 1).trim() };
}

function newEventSkeleton() {
  const ts = nowIsoTaipei();
  return {
    title: '', status: '', startAtMs: null, location: '', note: '',
    urgent: false, createdAt: ts, updatedAt: ts,
  };
}

function mapsLink(place) {
  return `https://maps.google.com/?q=${encodeURIComponent(place)}`;
}

function fmtEventLine(id, ev) {
  const when = ev.startAtMs != null ? fmtTaipei(ev.startAtMs) : '(未設定時間)';
  let line = `#${id} [${when}] ${ev.title}`;
  if (ev.status) line += `（${ev.status}）`;
  if (ev.urgent) line = `❗ ${line}`;
  if (ev.location) line += `\n   📍 ${ev.location} ${mapsLink(ev.location)}`;
  if (ev.note) line += `\n   備註：${ev.note}`;
  return line;
}

async function handleEventCommand(text, ctx) {
  const { kv, scope } = ctx;
  let m;

  if (RE_EVT_MENU.test(text)) {
    return flexMessage('行事曆選單', eventMenuBubble(ctx));
  }
  if (RE_EVT_QUERY_MENU.test(text)) {
    return flexMessage('行事曆查詢選單', eventQueryMenuBubble(ctx));
  }

  if ((m = text.match(RE_EVT_CREATE))) {
    const [, y, mo, d, hh, mi, rest] = m;
    const { title, status } = splitTitleStatus(rest);
    const id = await nextId(kv, scope, 'evt');
    const ev = newEventSkeleton();
    ev.title = title;
    ev.status = status;
    ev.startAtMs = taipeiPartsToMs(+y, +mo, +d, +hh, +mi);
    await putRecord(kv, 'evt', scope, id, ev);
    return textReply(`已新增行程 #${id}\n${fmtEventLine(id, ev)}`);
  }

  if (RE_EVT_QUERY_BARE.test(text)) {
    return queryEvents(ctx, { fromNowOnward: true, label: '所有未來行程' });
  }
  if (RE_EVT_QUERY_WEEK.test(text)) {
    const r = thisWeekRangeMs();
    return queryEvents(ctx, { ...r, label: '本週行程' });
  }
  if (RE_EVT_QUERY_MONTH_BARE.test(text)) {
    const r = thisMonthRangeMs();
    return queryEvents(ctx, { ...r, label: '本月行程' });
  }
  if ((m = text.match(RE_EVT_QUERY_MONTH))) {
    const [, y, mo] = m;
    const r = monthRangeMs(+y, +mo);
    return queryEvents(ctx, { ...r, label: `${y}-${mo} 行程` });
  }
  if (RE_EVT_QUERY_TODAY.test(text)) {
    return queryEvents(ctx, { ...todayRangeMs(), label: '今日行程' });
  }
  if (RE_EVT_QUERY_TOMORROW.test(text)) {
    return queryEvents(ctx, { ...tomorrowRangeMs(), label: '明日行程' });
  }
  if ((m = text.match(RE_EVT_QUERY_DAY))) {
    const [, y, mo, d] = m;
    return queryEvents(ctx, { ...dayRangeMs(+y, +mo, +d), label: `${y}-${mo}-${d} 行程` });
  }
  if (RE_EVT_DIGEST_WEEK.test(text)) {
    return eventDigest(ctx, thisWeekRangeMs(), '行事曆週報');
  }
  if (RE_EVT_DIGEST_MONTH.test(text)) {
    return eventDigest(ctx, thisMonthRangeMs(), '行事曆月報');
  }
  if (RE_EVT_DIGEST_QUARTER.test(text)) {
    return eventDigest(ctx, thisQuarterRangeMs(), '行事曆季報');
  }
  if (RE_EVT_DIGEST_YEAR.test(text)) {
    return eventDigest(ctx, thisYearRangeMs(), '行事曆年報');
  }

  if ((m = text.match(RE_EVT_SET_STATUS))) {
    return updateEventField(ctx, +m[1], (ev) => { ev.status = m[2].trim(); }, '已更新狀態');
  }
  if ((m = text.match(RE_EVT_COMPLETE))) {
    return updateEventField(ctx, +m[1], (ev) => { ev.status = '已完成'; }, '已標記完成');
  }
  if ((m = text.match(RE_EVT_SET_TIME))) {
    const [, idStr, hh, mi] = m;
    return updateEventField(ctx, +idStr, (ev) => {
      const base = ev.startAtMs != null ? msToTaipeiParts(ev.startAtMs) : nowTaipeiParts();
      ev.startAtMs = taipeiPartsToMs(base.y, base.m, base.d, +hh, +mi);
    }, '已更新時間');
  }
  if ((m = text.match(RE_EVT_SET_TITLE))) {
    return updateEventField(ctx, +m[1], (ev) => { ev.title = m[2].trim(); }, '已修改標題');
  }
  if ((m = text.match(RE_EVT_SET_DATE))) {
    const [, idStr, y, mo, d] = m;
    return updateEventField(ctx, +idStr, (ev) => {
      // 只換日期、保留原本的時分（跟上面「改時間」只換時分、保留原本日期是對稱的做法）。
      const base = ev.startAtMs != null ? msToTaipeiParts(ev.startAtMs) : nowTaipeiParts();
      ev.startAtMs = taipeiPartsToMs(+y, +mo, +d, base.hh, base.mm);
    }, '已更新日期');
  }
  if ((m = text.match(RE_EVT_SET_LOCATION))) {
    return updateEventField(ctx, +m[1], (ev) => { ev.location = m[2].trim(); }, '已設定地點');
  }
  if ((m = text.match(RE_EVT_SET_NOTE))) {
    return updateEventField(ctx, +m[1], (ev) => { ev.note = m[2].trim(); }, '已新增備註');
  }
  if ((m = text.match(RE_EVT_MARK_URGENT))) {
    return updateEventField(ctx, +m[1], (ev) => { ev.urgent = true; }, '已標記為緊急');
  }
  if ((m = text.match(RE_EVT_DELETE))) {
    return requestDeleteConfirm(ctx, 'evt', +m[1]);
  }

  return null;
}

async function updateEventField(ctx, id, mutate, okLabel) {
  const { kv, scope } = ctx;
  const ev = await getRecord(kv, 'evt', scope, id);
  if (!ev) return textReply(`找不到行程 #${id}（可能已被刪除或編號錯誤）`);
  mutate(ev);
  ev.updatedAt = nowIsoTaipei();
  await putRecord(kv, 'evt', scope, id, ev);
  return textReply(`${okLabel}：\n${fmtEventLine(id, ev)}`);
}

async function queryEvents(ctx, range) {
  const { kv, scope } = ctx;
  // listRecords 只回傳值不帶 id，查詢列表需要顯示 #id，所以改用帶 id 版本
  let rows = await listEventsWithIds(kv, scope);
  if (range.fromNowOnward) {
    const nowMs = Date.now();
    rows = rows.filter((r) => r.ev.startAtMs == null || r.ev.startAtMs >= nowMs);
  } else {
    rows = rows.filter((r) => r.ev.startAtMs != null && r.ev.startAtMs >= range.startMs && r.ev.startAtMs <= range.endMs);
  }
  rows.sort((a, b) => (a.ev.startAtMs ?? Infinity) - (b.ev.startAtMs ?? Infinity));
  rows = rows.slice(0, 20);
  if (rows.length === 0) return textReply(`${range.label}：目前沒有符合的行程`);
  const body = rows.map((r) => fmtEventLine(r.id, r.ev)).join('\n\n');
  return textReply(`${range.label}（共 ${rows.length} 筆）：\n\n${body}`);
}

/** 週報／月報／季報：純數字統計版（AI先暫緩，不含AI生成文字，只先誠實列數字）。
 *  跟 queryEvents 不一樣的地方：這裡不列出每一筆行程，只算「這段期間內
 *  共幾場、已完成幾場、標記緊急幾場」這幾個聚合數字。 */
async function eventDigest(ctx, range, label) {
  const { kv, scope } = ctx;
  const rows = await listEventsWithIds(kv, scope);
  const inRange = rows.filter((r) => msInRange(r.ev.startAtMs, range));
  const done = inRange.filter((r) => r.ev.status === '已完成').length;
  const urgent = inRange.filter((r) => r.ev.urgent).length;
  return textReply(
    `${label}：\n共 ${inRange.length} 場行程\n已完成 ${done} 場\n標記緊急 ${urgent} 場`
  );
}

async function listEventsWithIds(kv, scope) {
  const prefix = `evt:${scope}:`;
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const k of page.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const id = k.name.slice(prefix.length);
      try { out.push({ id, ev: JSON.parse(raw) }); } catch { /* 忽略壞資料 */ }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

// ---------------------------------------------------------------
// 指令解析：記事（Note）
// ---------------------------------------------------------------

/** #22 隨手文字記事（完整保留原文 Emoji，不可用上面的全系統 Icon 規則處理這裡） */
const RE_NOTE_CREATE = /^記事\s+(.+)$/s;

/** #23 追加補充內容 */
const RE_NOTE_APPEND = /^補充記事\s*#(\d+)[:：]\s*(.+)$/s;

/** #31 修改或刪除指定記事 */
const RE_NOTE_SET_CONTENT = /^修改記事\s*#(\d+)\s*內容改為\s*(.+)$/s;
const RE_NOTE_DELETE = /^刪除記事\s*#(\d+)$/;

/** #32 置頂重要備忘記事（無既有觸發詞表示取消置頂，這裡做成切換） */
const RE_NOTE_PIN = /^置頂記事\s*#(\d+)$/;

/** #40 輸出純文字訊息（方便手機長按複製：純文字訊息，不加任何系統裝飾） */
const RE_NOTE_EXPORT_PLAIN = /^輸出純文字記事\s*#(\d+)$/;

/** 這兩個是這次新加的：記事本原本沒有「列出全部」的指令（跟行事曆／待辦／
 *  倒數日期都不一樣），選單卡片要有東西可以查，所以補上最基本的查詢，
 *  排序規則跟其他模組查詢一致：置頂的在前，其餘依最後更新時間新到舊。 */
const RE_NOTE_QUERY_ALL = /^查詢記事$/;
const RE_NOTE_MENU = /^記事選單$/;
const RE_NOTE_QUERY_MENU = /^記事查詢選單$/; // 這次新增：比照待辦的查詢子選單套路

/** 這次新增：今日／指定日期／週報／月報／季報（AI先暫緩，純數字統計版）。
 *  記事沒有「明日」——記事只有 createdAt（建立時間），不像行事曆/待辦/倒數日
 *  有「未來某個日期」的欄位，不會有「明天才建立」這種事，所以不做這一個，
 *  避免做一個永遠查不到東西、語意也說不通的指令。 */
const RE_NOTE_QUERY_TODAY = /^今日記事$/;
const RE_NOTE_QUERY_DAY = /^查詢記事\s+(\d{4})-(\d{2})-(\d{2})$/;
const RE_NOTE_DIGEST_WEEK = /^記事週報$/;
const RE_NOTE_DIGEST_MONTH = /^記事月報$/;
const RE_NOTE_DIGEST_QUARTER = /^記事季報$/;
const RE_NOTE_DIGEST_YEAR = /^記事年報$/; // 這次新增

function newNoteSkeleton(content) {
  const ts = nowIsoTaipei();
  return { content, pinned: false, createdAt: ts, updatedAt: ts };
}

function fmtNoteLine(id, note) {
  let line = `#${id}${note.pinned ? ' 📌' : ''}\n${note.content}`;
  return line;
}

async function listNotesWithIds(kv, scope) {
  const prefix = `note:${scope}:`;
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const k of page.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const id = k.name.slice(prefix.length);
      try { out.push({ id, note: JSON.parse(raw) }); } catch { /* 忽略壞資料 */ }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

async function queryNotes(ctx) {
  const { kv, scope } = ctx;
  const rows = await listNotesWithIds(kv, scope);
  // 這次改動：原本是拼成一大段純文字（textReply），現在改成跟待辦清單同一套
  // Flex carousel（noteCarouselReply），每筆記事各自一張可以點按鈕操作的卡片。
  // 排序邏輯完全不變：置頂優先，其餘按最後更新時間新到舊。
  rows.sort((a, b) => {
    if (a.note.pinned !== b.note.pinned) return a.note.pinned ? -1 : 1;
    return (b.note.updatedAt || '').localeCompare(a.note.updatedAt || '');
  });
  return noteCarouselReply(ctx, rows, '記事');
}

/** 今日／指定日期：依 createdAt（建立時間）落在範圍內篩選，排序跟 queryNotes 一致 */
async function queryNotesByRange(ctx, range, label) {
  const { kv, scope } = ctx;
  const rows = await listNotesWithIds(kv, scope);
  const inRange = rows.filter((r) => msInRange(parseIsoTaipeiMs(r.note.createdAt), range));
  if (inRange.length === 0) return textReply(`${label}：目前沒有符合的記事`); // 文字維持原本措辭，不因為改用carousel跟著變
  inRange.sort((a, b) => {
    if (a.note.pinned !== b.note.pinned) return a.note.pinned ? -1 : 1;
    return (b.note.updatedAt || '').localeCompare(a.note.updatedAt || '');
  });
  return noteCarouselReply(ctx, inRange, label);
}

/** 週報／月報／季報：純數字統計版（AI先暫緩，不含AI生成文字） */
async function noteDigest(ctx, range, label) {
  const { kv, scope } = ctx;
  const rows = await listNotesWithIds(kv, scope);
  const inRange = rows.filter((r) => msInRange(parseIsoTaipeiMs(r.note.createdAt), range));
  const pinnedNow = rows.filter((r) => r.note.pinned).length;
  return textReply(
    `${label}：\n本期新增 ${inRange.length} 筆記事\n目前置頂 ${pinnedNow} 筆（現況，不分期間）`
  );
}

async function handleNoteCommand(text, ctx) {
  const { kv, scope } = ctx;
  let m;

  if (RE_NOTE_MENU.test(text)) {
    return flexMessage('記事選單', noteMenuBubble(ctx));
  }
  if (RE_NOTE_QUERY_MENU.test(text)) {
    return flexMessage('記事查詢選單', noteQueryMenuBubble(ctx));
  }
  if (RE_NOTE_QUERY_ALL.test(text)) {
    return queryNotes(ctx);
  }
  if (RE_NOTE_QUERY_TODAY.test(text)) {
    return queryNotesByRange(ctx, todayRangeMs(), '今日記事');
  }
  if ((m = text.match(RE_NOTE_QUERY_DAY))) {
    const [, y, mo, d] = m;
    return queryNotesByRange(ctx, dayRangeMs(+y, +mo, +d), `${y}-${mo}-${d} 記事`);
  }
  if (RE_NOTE_DIGEST_WEEK.test(text)) {
    return noteDigest(ctx, thisWeekRangeMs(), '記事週報');
  }
  if (RE_NOTE_DIGEST_MONTH.test(text)) {
    return noteDigest(ctx, thisMonthRangeMs(), '記事月報');
  }
  if (RE_NOTE_DIGEST_QUARTER.test(text)) {
    return noteDigest(ctx, thisQuarterRangeMs(), '記事季報');
  }
  if (RE_NOTE_DIGEST_YEAR.test(text)) {
    return noteDigest(ctx, thisYearRangeMs(), '記事年報');
  }

  // 先比對更specific 的指令，避免被寬鬆的「記事 ...」規則誤吃
  if ((m = text.match(RE_NOTE_EXPORT_PLAIN))) {
    const note = await getRecord(kv, 'note', scope, +m[1]);
    if (!note) return textReply(`找不到記事 #${m[1]}`);
    // 鐵律 #40：純文字輸出，不加任何系統裝飾字樣，方便手機長按整段複製
    return textReply(note.content);
  }
  if ((m = text.match(RE_NOTE_APPEND))) {
    const note = await getRecord(kv, 'note', scope, +m[1]);
    if (!note) return textReply(`找不到記事 #${m[1]}`);
    note.content = `${note.content}\n${m[2]}`;
    note.updatedAt = nowIsoTaipei();
    await putRecord(kv, 'note', scope, +m[1], note);
    return textReply(`已補充記事：\n${fmtNoteLine(m[1], note)}`);
  }
  if ((m = text.match(RE_NOTE_SET_CONTENT))) {
    const note = await getRecord(kv, 'note', scope, +m[1]);
    if (!note) return textReply(`找不到記事 #${m[1]}`);
    note.content = m[2];
    note.updatedAt = nowIsoTaipei();
    await putRecord(kv, 'note', scope, +m[1], note);
    return textReply(`已修改記事：\n${fmtNoteLine(m[1], note)}`);
  }
  if ((m = text.match(RE_NOTE_PIN))) {
    const note = await getRecord(kv, 'note', scope, +m[1]);
    if (!note) return textReply(`找不到記事 #${m[1]}`);
    note.pinned = !note.pinned;
    note.updatedAt = nowIsoTaipei();
    await putRecord(kv, 'note', scope, +m[1], note);
    return textReply(`${note.pinned ? '已置頂' : '已取消置頂'}：\n${fmtNoteLine(m[1], note)}`);
  }
  if ((m = text.match(RE_NOTE_DELETE))) {
    return requestDeleteConfirm(ctx, 'note', +m[1]);
  }
  if ((m = text.match(RE_NOTE_CREATE))) {
    const id = await nextId(kv, scope, 'note');
    const note = newNoteSkeleton(m[1]);
    await putRecord(kv, 'note', scope, id, note);
    return textReply(`已新增記事 #${id}\n${note.content}`);
  }

  return null;
}

// ---------------------------------------------------------------
// 指令解析：待辦清單（Todo）—— #99 #100 #101 #102 #104
// （#103 提醒、#105 批次封存這次沒做，見檔案最後的說明）
//
// 跟行事曆（evt）最大的不同：dueAtMs 可以是 null（沒有期限），
// 這正是待辦清單存在的理由——「有空再看」這種事，塞進一定要有
// 日期時間的行事曆反而是異類。
// ---------------------------------------------------------------

const PRIORITY_SUFFIX_RE = /[，,]\s*(高|中|低)優先\s*$/;
const ASSIGNEE_SUFFIX_RE = /[，,]\s*負責人[:：]?\s*(\S+)\s*$/;
const REPEAT_DAILY_SUFFIX_RE = /[，,]\s*每日\s*$/; // 這次新增：建立待辦時可以直接加「，每日」設成每日重複，不用建好之後再下一次指令

/** 從「待辦」指令的剩餘文字裡，剝離可選的「，高優先」「，負責人：XX」「，每日」
 *  後綴（三種都可能出現，順序不限），回傳乾淨的標題 */
function parseTodoRest(rest) {
  let title = rest.trim();
  let priority = '';
  let assignee = '';
  let repeat = '';
  for (let i = 0; i < 3; i++) {
    let m;
    if (!priority && (m = title.match(PRIORITY_SUFFIX_RE))) {
      priority = m[1];
      title = title.slice(0, m.index).trim();
      continue;
    }
    if (!assignee && (m = title.match(ASSIGNEE_SUFFIX_RE))) {
      assignee = m[1];
      title = title.slice(0, m.index).trim();
      continue;
    }
    if (!repeat && (m = title.match(REPEAT_DAILY_SUFFIX_RE))) {
      repeat = 'daily';
      title = title.slice(0, m.index).trim();
      continue;
    }
    break;
  }
  return { title, priority, assignee, repeat };
}

const RE_TODO_CREATE_DATETIME = /^待辦\s+(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})\s+(.+)$/s;
const RE_TODO_CREATE_DATE = /^待辦\s+(\d{4})-(\d{2})-(\d{2})\s+(.+)$/s;
const RE_TODO_CREATE_BARE = /^待辦\s+(.+)$/s;

const RE_TODO_MENU = /^待辦選單$/;
const RE_TODO_QUERY_MENU = /^待辦查詢選單$/; // 這次新增：待辦選單底下「查詢」按鈕展開的子選單
const RE_TODO_QUERY_ALL = /^查詢待辦$/;
const RE_TODO_QUERY_TODAY = /^今天該做的待辦$/;
const RE_TODO_QUERY_OVERDUE = /^已逾期待辦$/;
const RE_TODO_QUERY_PRIORITY = /^(高|中|低)優先待辦$/;
const RE_TODO_QUERY_ASSIGNEE = /^(.+)的待辦$/;

/** 這次新增：今日／明日／指定日期／週報／月報／季報（AI先暫緩，純數字統計版）。
 *  「今日待辦」是「今天該做的待辦」的新別名，查詢邏輯完全相同，只是換一個
 *  跟行事曆「今日行程」、倒數日「今日倒數日」一致的講法，方便記；原本
 *  「今天該做的待辦」繼續保留，不拿掉。這3個新的 QUERY regex 都是數字
 *  開頭或固定詞開頭，不會跟上面「(.+)的待辦」衝突，但比照既有慣例（見下面
 *  dispatch 裡的註解）仍然排在 ASSIGNEE 判斷之前比對，不留模糊地帶。 */
const RE_TODO_QUERY_TODAY_ALIAS = /^今日待辦$/;
const RE_TODO_QUERY_TOMORROW = /^明日待辦$/;
const RE_TODO_QUERY_DAY = /^查詢待辦\s+(\d{4})-(\d{2})-(\d{2})$/;
const RE_TODO_DIGEST_WEEK = /^待辦週報$/;
const RE_TODO_DIGEST_MONTH = /^待辦月報$/;
const RE_TODO_DIGEST_QUARTER = /^待辦季報$/;
const RE_TODO_DIGEST_YEAR = /^待辦年報$/; // 這次新增

const RE_TODO_COMPLETE = /^完成待辦\s*#(\d+)$/;
const RE_TODO_SET_STATUS = /^待辦\s*#(\d+)\s*改[為回]\s*(.+)$/;
const RE_TODO_SET_DUE = /^修改待辦\s*#(\d+)\s*期限改為\s*(\d{4})-(\d{2})-(\d{2})$/;
// 這次新增：改標題——待辦原本可以改狀態／期限／每日重複，唯獨標題打錯字之後只能刪除重建，
// 這裡補上跟倒數日(RE_CD_SET_TITLE)、記事(RE_NOTE_SET_CONTENT)同一種「修改OO #id 標題改為」寫法。
const RE_TODO_SET_TITLE = /^修改待辦\s*#(\d+)\s*標題改為\s*(.+)$/s;
const RE_TODO_DELETE = /^刪除待辦\s*#(\d+)$/;
// 這次新增：切換「每日重複」。只有開／關兩個指令，沒有做成「待辦 #id 改為每日」
// 這種跟 RE_TODO_SET_STATUS 共用一條規則的形狀，是刻意的——repeat 跟 status 是
// 兩個獨立欄位（一個待辦可以同時「每日重複」又「未開始」），混在同一句「改為」
// 指令裡容易讓使用者誤以為兩者是同一件事。
const RE_TODO_SET_REPEAT_DAILY = /^待辦\s*#(\d+)\s*設為每日$/;
const RE_TODO_SET_REPEAT_OFF = /^待辦\s*#(\d+)\s*取消每日$/;
const RE_TODO_TO_EVENT = /^把待辦\s*#(\d+)\s*轉成行事曆\s*(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})$/;

function newTodoSkeleton(title) {
  const ts = nowIsoTaipei();
  return {
    title, status: '未開始', priority: '', dueAtMs: null, hasDueTime: false,
    assignee: '', note: '', createdAt: ts, updatedAt: ts,
    completedAt: null, // 這次新增：只有「完成待辦」真的觸發時才會寫入，供週報/月報/季報統計「本期完成幾筆」用；舊資料沒有這個欄位一律視為 null，不會被誤算進任何一期
    repeat: '', // 這次新增：''=不重複，'daily'=每日重複。舊資料沒有這個欄位，讀到的會是 undefined，
                // 跟 '' 一樣是 falsy，所有判斷式都寫成「不是 'daily' 就當作不重複」，不會誤判舊資料。
                // 刻意不做「每天自動重置」的背景工作／排程：是否「今天已完成」一律在讀取當下用
                // isDoneToday() 現算，不另外寫回任何欄位，見該函式註解。
  };
}

function fmtTodoLine(id, t) {
  let line = `#${id} ${t.title}`;
  if (t.priority) line += `（${t.priority}優先）`;
  line += ` [${t.status}]`;
  if (t.dueAtMs != null) {
    const p = msToTaipeiParts(t.dueAtMs);
    line += t.hasDueTime
      ? `\n   期限：${fmtDate(p.y, p.m, p.d)} ${fmtTime(p.hh, p.mm)}`
      : `\n   期限：${fmtDate(p.y, p.m, p.d)}`;
  }
  if (t.assignee) line += `\n   負責人：${t.assignee}`;
  return line;
}

/** 這次新增：「現在看起來是不是已完成」的顯示用判斷。
 *  一般待辦（repeat !== 'daily'）：直接看 status 是否為「已完成」，跟原本完全一樣。
 *  每日重複待辦：status 欄位本身不可靠（可能是好幾天前「完成待辦」時寫的，一直留著），
 *  所以改成看 completedAt 是否落在「今天」（台灣時間）——是今天才算「今天已完成」，
 *  不是今天就當作還沒做，即使 status 還停在「已完成」。這個reset完全是讀取當下現算，
 *  不會寫回任何欄位，也不需要背景排程／cron；使用者之後再次「完成待辦」會把
 *  completedAt 更新成當下，這裡自然又變成 true。
 *  鐵律：週報/月報/季報統計（todoDigest）完全不透過這個函式，一律直接看 completedAt
 *  的實際日期落在哪個期間，所以歷史完成紀錄不會被這個「畫面上現在看起來」的投影
 *  改變或少算——「每日重複」只影響「現在這一刻畫面上打不打勾」，不影響任何統計。 */
function isDoneToday(t) {
  if (t.status !== '已完成') return false;
  if (t.repeat !== 'daily') return true;
  const ms = parseIsoTaipeiMs(t.completedAt);
  return ms != null && msInRange(ms, todayRangeMs());
}

async function handleTodoCommand(text, ctx) {
  const { kv, scope } = ctx;
  let m;

  if (RE_TODO_MENU.test(text)) {
        return flexMessage('時光筆記選單', todoMenuBubble(ctx));
  }
  if (RE_TODO_QUERY_MENU.test(text)) {
    return flexMessage('待辦查詢選單', todoQueryMenuBubble(ctx));
  }

  // 先比對更specific 的指令，避免被寬鬆的「待辦 ...」規則誤吃
  if ((m = text.match(RE_TODO_COMPLETE))) {
    return updateTodoField(ctx, +m[1], (t) => { t.status = '已完成'; t.completedAt = nowIsoTaipei(); }, '已標記完成');
  }
  if ((m = text.match(RE_TODO_SET_STATUS))) {
    // 改成別的狀態（含改回「未開始」之類）就不算完成了，completedAt 要跟著清掉，
    // 不然週報/月報/季報會把「已經改口的舊完成紀錄」誤算進去
    return updateTodoField(ctx, +m[1], (t) => { t.status = m[2].trim(); if (t.status !== '已完成') t.completedAt = null; }, '已更新狀態');
  }
  if ((m = text.match(RE_TODO_SET_REPEAT_DAILY))) {
    return updateTodoField(ctx, +m[1], (t) => { t.repeat = 'daily'; }, '已設為每日重複');
  }
  if ((m = text.match(RE_TODO_SET_REPEAT_OFF))) {
    return updateTodoField(ctx, +m[1], (t) => { t.repeat = ''; }, '已取消每日重複');
  }
  if ((m = text.match(RE_TODO_SET_DUE))) {
    const [, idStr, y, mo, d] = m;
    return updateTodoField(ctx, +idStr, (t) => {
      t.dueAtMs = taipeiPartsToMs(+y, +mo, +d, 0, 0);
      t.hasDueTime = false;
    }, '已更新期限');
  }
  if ((m = text.match(RE_TODO_SET_TITLE))) {
    return updateTodoField(ctx, +m[1], (t) => { t.title = m[2].trim(); }, '已修改標題');
  }
  if ((m = text.match(RE_TODO_TO_EVENT))) {
    return convertTodoToEvent(ctx, +m[1], +m[2], +m[3], +m[4], +m[5], +m[6]);
  }
  if ((m = text.match(RE_TODO_DELETE))) {
    return requestDeleteConfirm(ctx, 'todo', +m[1]);
  }

  if (RE_TODO_QUERY_ALL.test(text)) {
    return queryTodos(ctx, (t) => t.status !== '已完成', '時光筆記');
  }
  if (RE_TODO_QUERY_TODAY.test(text)) {
    const p = nowTaipeiParts();
    const endMs = taipeiPartsToMs(p.y, p.m, p.d, 0, 0) + 86400000 - 1;
    return queryTodos(ctx, (t) => t.status !== '已完成' && t.dueAtMs != null && t.dueAtMs <= endMs, '今天該做的待辦');
  }
  if (RE_TODO_QUERY_OVERDUE.test(text)) {
    const nowMs = Date.now();
    return queryTodos(ctx, (t) => t.status !== '已完成' && t.dueAtMs != null && t.dueAtMs < nowMs, '已逾期待辦');
  }
  if ((m = text.match(RE_TODO_QUERY_PRIORITY))) {
    const pr = m[1];
    return queryTodos(ctx, (t) => t.status !== '已完成' && t.priority === pr, `${pr}優先待辦`);
  }
  if (RE_TODO_QUERY_TODAY_ALIAS.test(text)) {
    // 跟「今天該做的待辦」完全同一條邏輯（含逾期）：這個查詢的用意是「今天該
    // 動手處理的事」，本來就該把過期還沒做的也一起顯示，不是只看今天到期的
    const endMs = todayRangeMs().endMs;
    return queryTodos(ctx, (t) => t.status !== '已完成' && t.dueAtMs != null && t.dueAtMs <= endMs, '今日待辦');
  }
  if (RE_TODO_QUERY_TOMORROW.test(text)) {
    // 跟「今日待辦」刻意不同：這裡只看「剛好明天到期」這一天的範圍，不累加
    // 今天／逾期的（那些「今日待辦」已經看得到），單純當作「預覽明天」用
    const r = tomorrowRangeMs();
    return queryTodos(ctx, (t) => t.status !== '已完成' && t.dueAtMs != null && t.dueAtMs >= r.startMs && t.dueAtMs <= r.endMs, '明日待辦');
  }
  if ((m = text.match(RE_TODO_QUERY_DAY))) {
    const [, y, mo, d] = m;
    const r = dayRangeMs(+y, +mo, +d);
    return queryTodos(ctx, (t) => t.status !== '已完成' && t.dueAtMs != null && t.dueAtMs >= r.startMs && t.dueAtMs <= r.endMs, `${y}-${mo}-${d} 該做的待辦`);
  }
  if (RE_TODO_DIGEST_WEEK.test(text)) {
    return todoDigest(ctx, thisWeekRangeMs(), '待辦週報');
  }
  if (RE_TODO_DIGEST_MONTH.test(text)) {
    return todoDigest(ctx, thisMonthRangeMs(), '待辦月報');
  }
  if (RE_TODO_DIGEST_QUARTER.test(text)) {
    return todoDigest(ctx, thisQuarterRangeMs(), '待辦季報');
  }
  if (RE_TODO_DIGEST_YEAR.test(text)) {
    return todoDigest(ctx, thisYearRangeMs(), '待辦年報');
  }

  if ((m = text.match(RE_TODO_CREATE_DATETIME))) {
    const [, y, mo, d, hh, mi, rest] = m;
    const { title, priority, assignee, repeat } = parseTodoRest(rest);
    return createTodo(ctx, title, { dueAtMs: taipeiPartsToMs(+y, +mo, +d, +hh, +mi), hasDueTime: true, priority, assignee, repeat });
  }
  if ((m = text.match(RE_TODO_CREATE_DATE))) {
    const [, y, mo, d, rest] = m;
    const { title, priority, assignee, repeat } = parseTodoRest(rest);
    return createTodo(ctx, title, { dueAtMs: taipeiPartsToMs(+y, +mo, +d, 0, 0), hasDueTime: false, priority, assignee, repeat });
  }

  // 負責人查詢跟「待辦 建立」用的都是「開頭/結尾很寬鬆」的形狀，刻意放在
  // 明確的建立／查詢指令都比對失敗之後才試，兩者之間的極端邊界情況
  // （例如標題本身就叫「X的待辦」）接受有歧義，不過度設計正規表達式。
  if ((m = text.match(RE_TODO_QUERY_ASSIGNEE))) {
    const who = m[1].trim();
    return queryTodos(ctx, (t) => t.status !== '已完成' && t.assignee === who, `${who}的待辦`);
  }

  if ((m = text.match(RE_TODO_CREATE_BARE))) {
    const { title, priority, assignee, repeat } = parseTodoRest(m[1]);
    return createTodo(ctx, title, { dueAtMs: null, hasDueTime: false, priority, assignee, repeat });
  }

  return null;
}

async function createTodo(ctx, title, extra) {
  const { kv, scope } = ctx;
  const id = await nextId(kv, scope, 'todo');
  const t = newTodoSkeleton(title);
  Object.assign(t, extra);
  await putRecord(kv, 'todo', scope, id, t);
  return todoResultReply(`已新增待辦 #${id}\n${fmtTodoLine(id, t)}`, id, t, ctx);
}

async function updateTodoField(ctx, id, mutate, okLabel) {
  const { kv, scope } = ctx;
  const t = await getRecord(kv, 'todo', scope, id);
  if (!t) return textReply(`找不到待辦 #${id}（可能已被刪除或編號錯誤）`);
  mutate(t);
  t.updatedAt = nowIsoTaipei();
  await putRecord(kv, 'todo', scope, id, t);
  return todoResultReply(`${okLabel}：\n${fmtTodoLine(id, t)}`, id, t, ctx);
}

async function listTodosWithIds(kv, scope) {
  const prefix = `todo:${scope}:`;
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const k of page.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const id = k.name.slice(prefix.length);
      try { out.push({ id, t: JSON.parse(raw) }); } catch { /* 忽略壞資料 */ }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

async function queryTodos(ctx, filterFn, label) {
  const { kv, scope } = ctx;
  let rows = await listTodosWithIds(kv, scope);
  rows = rows.filter((r) => filterFn(r.t));
  rows.sort((a, b) => (a.t.dueAtMs ?? Infinity) - (b.t.dueAtMs ?? Infinity));
  rows = rows.slice(0, 20);
  return todoCarouselReply(ctx, rows, label);
}

/** 週報／月報／季報：純數字統計版（AI先暫緩，不含AI生成文字）。
 *  「本期新增」「本期完成」依 createdAt／completedAt 落在期間內計算；
 *  「目前未完成」「目前已逾期」是現況快照，不分期間（逾期是累積出來的，
 *  不會因為查的是「週報」就只看這週到期的，誠實反映現在真正卡著幾筆）。
 *  completedAt 是這次新增的欄位，這次之前就已完成的舊資料沒有這個時間戳，
 *  一律不計入「本期完成」（但完成狀態本身不受影響，不影響「未完成」計數）。 */
async function todoDigest(ctx, range, label) {
  const { kv, scope } = ctx;
  const rows = await listTodosWithIds(kv, scope);
  const created = rows.filter((r) => msInRange(parseIsoTaipeiMs(r.t.createdAt), range)).length;
  const completed = rows.filter((r) => msInRange(parseIsoTaipeiMs(r.t.completedAt), range)).length;
  const nowMs = Date.now();
  const openNow = rows.filter((r) => r.t.status !== '已完成').length;
  const overdueNow = rows.filter((r) => r.t.status !== '已完成' && r.t.dueAtMs != null && r.t.dueAtMs < nowMs).length;
  return textReply(
    `${label}：\n本期新增 ${created} 筆\n本期完成 ${completed} 筆\n目前未完成 ${openNow} 筆（現況，不分期間）\n目前已逾期 ${overdueNow} 筆（現況，不分期間）`
  );
}

async function convertTodoToEvent(ctx, todoId, y, mo, d, hh, mi) {
  const { kv, scope } = ctx;
  const t = await getRecord(kv, 'todo', scope, todoId);
  if (!t) return textReply(`找不到待辦 #${todoId}（可能已被刪除或編號錯誤）`);
  const evId = await nextId(kv, scope, 'evt');
  const ev = newEventSkeleton();
  ev.title = t.title;
  ev.startAtMs = taipeiPartsToMs(y, mo, d, hh, mi);
  if (t.note) ev.note = t.note;
  await putRecord(kv, 'evt', scope, evId, ev);
  // 轉成行事曆後原待辦直接刪除（不是這個鐵律講的「高風險刪除」，是使用者
  // 透過同一個指令要求的轉換動作，所以不另外跑二次確認流程）；流水號
  // 不補號的鐵律仍然適用——#{todoId} 這個待辦編號不會被下一筆待辦用掉。
  await deleteRecord(kv, 'todo', scope, todoId);
  return textReply(`已將待辦 #${todoId} 轉成行事曆 #${evId}（原待辦編號不會再被使用）\n${fmtEventLine(evId, ev)}`);
}

// ---------------------------------------------------------------
// 這次新增：農曆（陰曆）⇄ 國曆（陽曆）換算，給下面「倒數日期」的農曆生日功能用。
// 不依賴任何外部套件（這個檔案是直接貼到 GitHub 網頁上部署的單一檔案，不能有 npm
// 依賴），資料表跟換算函式都是自己寫的，但資料表本身「不是憑印象手key」：是拿業界
// 廣泛使用、已發布的農曆函式庫當作驗證基準（oracle），對 1901~2099 每一天、以及每個
// 月份的邊界（含多個有閏月的年份：2017閏六月／2020閏四月／2023閏二月／2025閏六月／
// 2028閏五月）逐一核對過換算結果完全一致（共驗證超過3萬筆），才正式寫進這個檔案。
// 資料範圍：農曆 1900 年～2100 年（超出這個範圍會回傳 null，不會算出錯誤結果）。
//
// 編碼格式：LUNAR_TABLE 每一年一個整數 = (閏月月份<<13) | (12個月份天數位元<<1) | 閏月天數位元
//   閏月月份：0=該年沒有閏月，1~12=閏幾月
//   12個月份天數位元：bit(m-1) 對應農曆第m個月（1~12），1=大月(30天)，0=小月(29天)
//   閏月天數位元：只有閏月月份>0時才有意義，1=閏月是大月(30天)，0=閏月是小月(29天)
// ---------------------------------------------------------------
const LUNAR_TABLE_BASE_YEAR = 1900;
const LUNAR_TABLE = [
  71588,3748,7498,46676,3222,5430,38221,2772,5810,22356,
  3748,56138,5706,5270,46231,1370,2774,19306,6994,64805,
  7460,6730,47706,5292,1388,38315,3496,7506,24212,7460,
  52556,2646,5294,45741,5812,3496,28355,3730,63015,5414,
  2646,51767,5466,2772,39755,5960,5778,23190,5418,62810,
  2668,5466,46485,2916,6986,32069,6804,68394,5422,2732,
  51946,5546,3492,36522,7498,3220,27806,5430,62900,2772,
  5842,46948,5796,5706,38486,5270,70998,1370,2778,52051,
  6994,6948,40234,6730,89242,5292,1388,50666,3498,7506,
  48804,7460,6732,27228,5294,71084,1716,3498,46802,3730,
  3366,38198,2646,5302,21852,2772,64426,5960,5778,47782,
  5418,2650,35514,5482,79700,2980,6986,56597,6804,6442,
  38204,2732,5482,21940,3492,52938,3658,3222,44206,6486,
  2740,27356,5842,97956,5796,5706,55831,5270,2390,42358,
  2906,5844,23380,6948,64842,6730,5290,46235,2412,2922,
  28069,7570,73508,7460,6732,51757,5294,2476,34507,3754,
  3730,28310,3366,62806,2646,5302,46452,2772,5834,38740,
  5780,72490,5418,2650,51930,5482,2900,35754,6986,6804,
  31898,6444,63900,2732,5482,46501,3492,7498,36436,3350,
  68910,2390,2742,51885,5844,3748,38698,5770,5398,21662,
  2390,
];
// 農曆1900年正月初一 對應的國曆日期（經典的換算錨點，已與驗證基準核對一致）
const LUNAR_ANCHOR_SOLAR_DAYNUM = Math.floor(Date.UTC(1900, 0, 31) / 86400000);

function lunarYearCode(year) {
  const idx = year - LUNAR_TABLE_BASE_YEAR;
  if (idx < 0 || idx >= LUNAR_TABLE.length) return null;
  return LUNAR_TABLE[idx];
}
function lunarLeapMonthOf(year) {
  const code = lunarYearCode(year);
  return code == null ? 0 : (code >> 13) & 0xf;
}
function lunarMonthDays(year, month, isLeap) {
  const code = lunarYearCode(year);
  if (code == null) return null;
  if (isLeap) {
    if (((code >> 13) & 0xf) !== month) return null; // 這年根本沒有這個閏月
    return (code & 1) ? 30 : 29;
  }
  return (code >> 1) & 0xfff & (1 << (month - 1)) ? 30 : 29;
}
function lunarYearDays(year) {
  const code = lunarYearCode(year);
  if (code == null) return null;
  let days = 0;
  for (let m = 1; m <= 12; m++) days += lunarMonthDays(year, m, false);
  const leap = (code >> 13) & 0xf;
  if (leap > 0) days += lunarMonthDays(year, leap, true);
  return days;
}

/** 農曆日期 → 國曆日期。回傳 {y,m,d} 或 null（超出資料表範圍／該年沒有這個閏月／日期不合法）。 */
function lunarToSolar(lunarYear, lunarMonth, lunarDay, isLeapMonth) {
  if (lunarYearCode(lunarYear) == null) return null;
  if (lunarMonth < 1 || lunarMonth > 12) return null;
  if (isLeapMonth && lunarLeapMonthOf(lunarYear) !== lunarMonth) return null;
  const maxDay = lunarMonthDays(lunarYear, lunarMonth, !!isLeapMonth);
  if (lunarDay < 1 || lunarDay > maxDay) return null;

  let dayNum = LUNAR_ANCHOR_SOLAR_DAYNUM;
  for (let y = LUNAR_TABLE_BASE_YEAR; y < lunarYear; y++) dayNum += lunarYearDays(y);

  const leap = lunarLeapMonthOf(lunarYear);
  for (let m = 1; m < lunarMonth; m++) {
    dayNum += lunarMonthDays(lunarYear, m, false);
    if (leap === m) dayNum += lunarMonthDays(lunarYear, m, true); // 閏月緊接在對應的正常月之後
  }
  if (isLeapMonth) dayNum += lunarMonthDays(lunarYear, lunarMonth, false); // 跳過同一個月份的正常版本
  dayNum += lunarDay - 1;

  const dt = new Date(dayNum * 86400000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

/** 國曆日期 → 農曆日期。回傳 {year,month,day,isLeapMonth} 或 null（超出資料表範圍）。 */
function solarToLunar(solarY, solarM, solarD) {
  const dayNum = Math.floor(Date.UTC(solarY, solarM - 1, solarD) / 86400000);
  let remain = dayNum - LUNAR_ANCHOR_SOLAR_DAYNUM;
  if (remain < 0) return null;

  let y = LUNAR_TABLE_BASE_YEAR;
  for (;;) {
    const yd = lunarYearDays(y);
    if (yd == null) return null;
    if (remain < yd) break;
    remain -= yd;
    y++;
  }

  const leap = lunarLeapMonthOf(y);
  let m = 1;
  let isLeapMonth = false;
  for (;;) {
    const md = lunarMonthDays(y, m, false);
    if (remain < md) break;
    remain -= md;
    if (leap === m) {
      const ld = lunarMonthDays(y, m, true);
      if (remain < ld) { isLeapMonth = true; break; }
      remain -= ld;
    }
    m++;
  }
  return { year: y, month: m, day: remain + 1, isLeapMonth };
}

/** 算出某個台灣日期是星期幾（0=週日...6=週六）。日期本身跟時區無關（世界各地同一天的星期幾都一樣），
 *  這裡只是刻意沿用現有 taipeiPartsToMs／msToTaipeiParts 這兩個既有函式的慣例，不另外寫一套算法。 */
function dowOfYmd(y, m, d) {
  return msToTaipeiParts(taipeiPartsToMs(y, m, d, 0, 0)).dow;
}

const CN_NUM = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const WEEKDAY_CHAR = ['日', '一', '二', '三', '四', '五', '六'];
const GANZHI_STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
const GANZHI_BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];

function fmtGanzhiYear(lunarYear) {
  const offset = lunarYear - 4; // 西元4年＝甲子年，往後60年一輪
  return GANZHI_STEMS[offset % 10] + GANZHI_BRANCHES[offset % 12];
}
function fmtLunarMonth(m) {
  if (m >= 1 && m <= 10) return CN_NUM[m] + '月';
  if (m === 11) return '十一月';
  if (m === 12) return '十二月';
  return m + '月';
}
function fmtLunarDay(d) {
  if (d === 20) return '二十';
  if (d === 30) return '三十';
  if (d < 10) return '初' + CN_NUM[d];
  if (d < 20) return '十' + CN_NUM[d - 10];
  return '廿' + CN_NUM[d - 20];
}

// ---------------------------------------------------------------
// 指令解析：倒數日期（Countdown）—— #106 #107 #108 #109 #111
// （#110 到期自動主動推播這次沒做，見檔案最後的說明）
//
// 不存「倒數／正算」方向——每次顯示時直接拿 targetYmd 跟今天比較、
// 即時算出來，這樣「倒數日」的日期一旦過了，下次查詢會自動變成
// 「正算」顯示，不需要額外程式碼去處理這個轉換。
// ---------------------------------------------------------------

const RE_CD_CREATE = /^(倒數日|紀念日)\s+(\d{4})-(\d{2})-(\d{2})\s+(.+)$/s;
// 這次新增：建立國曆倒數日時可以直接加「，每年重複」一次設定好，不用建好之後
// 再下一次「倒數日 #id 設為每年重複」——跟 PRIORITY_SUFFIX_RE／REPEAT_DAILY_SUFFIX_RE
// 是同一種「標題尾巴可選後綴」的寫法，純粹是為了讓網頁版的新增表單能一次送出
// 完整設定，不用先建立、解析回覆拿到 id、再送第二個指令（那樣比較脆弱）。
const CD_REPEAT_YEARLY_SUFFIX_RE = /[，,]\s*每年重複\s*$/;
// 這次新增：農曆倒數日（生日用途為主）跟每週重複倒數日的建立指令。
// 農曆輸入刻意用數字（不接受「四月十六」這種中文數字），避免額外寫一套容易出錯的
// 中文數字解析；顯示的時候才會轉成「四月 十六」這種傳統寫法（見 fmtLunarMonth／
// fmtLunarDay）。「閏」字跟「日」字都是可選——「農曆4月16日」「農曆閏4月16」都合法。
// 在這個實作裡，農曆倒數日一律視為「每年重複」（生日的概念，沒有「只算一次」的農曆
// 倒數日），年份並不參與「下一次是哪一天」的計算。
// 這次新增：年份也改成可選──「農曆1990年4月16日」可以多記一個參考年份（例如出生年），
// 純粹顯示用，不影響上面「每年重複」的計算方式；不填年份則完全比照原本的行為。
const RE_CD_CREATE_LUNAR = /^(倒數日|紀念日)\s*農曆\s*(?:(\d{4})年)?(閏)?(\d{1,2})月(\d{1,2})日?\s+(.+)$/s;
// 每週重複：例如「倒數日 每週六 倒垃圾」。星期幾用中文（一～六、日或天皆可代表週日）。
const RE_CD_CREATE_WEEKLY = /^(倒數日|紀念日)\s*每週([一二三四五六日天])\s+(.+)$/s;
// 這次新增：每日重複——不需要日期，純粹是「每天的提醒」（例如「倒數日每日 喝水」）。
const RE_CD_CREATE_DAILY = /^(倒數日|紀念日)\s*每日\s+(.+)$/s;
// 這次新增：每月重複——例如「倒數日每月15日 繳房租」，「日」字可選，數字就是每個月的哪一天。
const RE_CD_CREATE_MONTHLY = /^(倒數日|紀念日)\s*每月\s*(\d{1,2})日?\s+(.+)$/s;
// 這次新增：每季重複——沿用一般國曆建立指令（RE_CD_CREATE）的日期，用這個後綴標記，
// 跟 CD_REPEAT_YEARLY_SUFFIX_RE 是同一種寫法。季別（第幾季）預設不用使用者輸入，
// 從日期的月份自動算出來（Math.ceil(m/3)）——理由見 newCountdownSkeleton 裡 quarterLabel 的註解。
const CD_REPEAT_QUARTERLY_SUFFIX_RE = /[，,]\s*每季重複\s*$/;
// 這次新增：每季重複（指定季別）——給網頁版新增表單的「第X季」下拉選單用：使用者可能手動
// 把下拉選單改成跟日期所在月份不同的季別（例如記錄習慣上歸在「第2季」的東西，但實際
// 日期落在4月初、算出來剛好也是第2季——這種情況用自動推算就夠；但也可能真的想手動
// 覆蓋），這裡保留一個「明確指定第幾季」的後綴版本，不是每次都強制用日期自動推算。
const CD_REPEAT_QUARTERLY_EXPLICIT_SUFFIX_RE = /[，,]\s*第([1-4])季重複\s*$/;
const RE_CD_QUERY = /^(查詢倒數日|我的倒數日清單)$/;
const RE_CD_MENU = /^倒數日選單$/;
const RE_CD_QUERY_MENU = /^倒數日查詢選單$/; // 這次新增：比照待辦的查詢子選單套路
const RE_CD_SET_REPEAT = /^倒數日\s*#(\d+)\s*設為每年重複$/;
// 這次新增：設為每季重複——沿用該筆倒數日目前存的日期（cd.m）自動算出第幾季，
// 日期運算完全比照「設為每年重複」（quarterLabel 只是多加的分類標籤，見上面的註解）。
const RE_CD_SET_REPEAT_QUARTERLY = /^倒數日\s*#(\d+)\s*設為每季重複$/;
// 這次新增：設為每季重複（指定季別）——跟 CD_REPEAT_QUARTERLY_EXPLICIT_SUFFIX_RE 同一種「明確指定」寫法。
const RE_CD_SET_REPEAT_QUARTERLY_EXPLICIT = /^倒數日\s*#(\d+)\s*設為第([1-4])季重複$/;
// 這次新增：設為每日重複——不需要任何參數，目標日期固定是「今天」。
const RE_CD_SET_REPEAT_DAILY = /^倒數日\s*#(\d+)\s*設為每日重複$/;
// 這次新增：設為每月重複——直接沿用該筆倒數日目前存的日期算出「每月的第幾天」當作依據，
// 跟「設為每週重複」沿用星期幾是同一種做法，不需要另外輸入。
const RE_CD_SET_REPEAT_MONTHLY = /^倒數日\s*#(\d+)\s*設為每月重複$/;
// 這次新增：設為每週重複——直接沿用該筆倒數日目前存的日期算出「星期幾」當作每週重複的依據，
// 不需要另外存一個「星期幾」欄位。同時新增一個通用的「取消重複」指令（原本只能設定、
// 不能取消，這裡順手補齊，兩種重複模式共用同一個取消指令，不用分別取消每年/每週重複）。
const RE_CD_SET_REPEAT_WEEKLY = /^倒數日\s*#(\d+)\s*設為每週重複$/;
const RE_CD_CANCEL_REPEAT = /^倒數日\s*#(\d+)\s*取消重複$/;
const RE_CD_SET_TITLE = /^修改倒數日\s*#(\d+)\s*標題改為\s*(.+)$/s;
// 這次新增：改日期——倒數日原本只能改標題／重複模式，日期訂錯了只能刪除重建。
// 農曆跟國曆是兩種分開的指令（格式本來就長得不一樣，跟建立時 RE_CD_CREATE_LUNAR／
// RE_CD_CREATE 兩個指令分開是同一個道理），下面 handler 另外會檢查「這筆倒數日本身
// 是不是對應的日曆類型」「是不是每日重複（沒有日期可以改）」，用錯格式會得到清楚的
// 錯誤訊息，不會悄悄存入不會生效的值。
const RE_CD_SET_DATE_LUNAR = /^修改倒數日\s*#(\d+)\s*日期改為\s*農曆\s*(閏)?(\d{1,2})月(\d{1,2})日?$/s;
const RE_CD_SET_DATE_SOLAR = /^修改倒數日\s*#(\d+)\s*日期改為\s*(\d{4})-(\d{2})-(\d{2})$/;
const RE_CD_DELETE = /^刪除倒數日\s*#(\d+)$/;
const RE_CD_LINK = /^將倒數日\s*#(\d+)\s*關聯到(行事曆|記事)\s*#(\d+)$/;

/** 這次新增：今日／明日／指定日期／週報／月報／季報（AI先暫緩，純數字統計版）。
 *  今日/明日/指定日期這3個是依「目標日期」篩選（而不是建立時間）——
 *  意思是「今天/明天/那天就是倒數日到期的那天」，這樣才有實際提醒的用處；
 *  如果設定了「每年重複」，目標日期用今年或明年最近的下一次生效，邏輯
 *  跟既有的 cdDaysInfo() 一致（見下面 effectiveCountdownTargetMs，刻意
 *  另外寫一份、不去改 cdDaysInfo 本體，降低這次異動對既有功能的風險）。 */
const RE_CD_QUERY_TODAY = /^今日倒數日$/;
const RE_CD_QUERY_TOMORROW = /^明日倒數日$/;
const RE_CD_QUERY_DAY = /^查詢倒數日\s+(\d{4})-(\d{2})-(\d{2})$/;
const RE_CD_DIGEST_WEEK = /^倒數日週報$/;
const RE_CD_DIGEST_MONTH = /^倒數日月報$/;
const RE_CD_DIGEST_QUARTER = /^倒數日季報$/;
const RE_CD_DIGEST_YEAR = /^倒數日年報$/; // 這次新增

function newCountdownSkeleton(title, y, m, d) {
  const ts = nowIsoTaipei();
  return {
    title, y, m, d, repeatYearly: false, linkKind: '', linkId: null, createdAt: ts, updatedAt: ts,
    // 這次新增：calendarType 'solar'(國曆，預設) | 'lunar'(農曆)。舊資料沒有這個欄位，
    // 讀到的會是 undefined，跟 'solar' 一樣處理，不影響任何既有的國曆倒數日。
    calendarType: 'solar',
    // 這次新增：只有 calendarType==='lunar' 時才有意義——農曆的月／日／是否閏月。
    lunarM: null, lunarD: null, lunarLeap: false,
    // 這次新增：選填的參考年份（例如出生年）。純粹記錄/顯示用，不參與「下一次是哪一天」
    // 的計算──這個實作裡農曆倒數日一律視為每年重複，見上面 RE_CD_CREATE_LUNAR 的註解。
    // 不填的話是 null，顯示時會 fallback 回原本「顯示即將到來那一次的干支年」的寫法。
    lunarRefYear: null,
    // 這次新增：每週重複（例如「每週六倒垃圾」）。跟 repeatYearly 是互斥的兩種重複模式，
    // 但不特別互斥檢查——正常建立流程不會同時設定兩者，就算真的同時是 true，
    // effectiveCountdownTargetMs／cdDaysInfo 也會讓 repeatWeekly 優先生效。
    repeatWeekly: false,
    // 這次新增：每日重複（其實是「每天的提醒」，不是真的在倒數——每次算出來的目標
    // 日期永遠是今天，見 cdDaysInfo／effectiveCountdownTargetMs 的 repeatDaily 分支）。
    repeatDaily: false,
    // 這次新增：每月重複（例如「每月15日繳房租」）——沿用 cd.d 當作每個月的哪一天，
    // 月底溢出（例如31號遇到只有30天的月份）比照 repeatYearly 既有的 safeYmdMs 做法退到當月最後一天。
    repeatMonthly: false,
    // 這次新增：quarterLabel 是「每季重複」用的——1~4代表第幾季，純粹是顯示用的分類標籤，
    // 不參與「下一次是哪一天」的計算：「每季重複」在這個實作裡的日期運算完全比照
    // repeatYearly（一年只重複一次，日期用 cd.m／cd.d 決定），quarterLabel 只是額外多記
    // 「這是第幾季的提醒」這個分類資訊，用來在卡片上多顯示一個「第X季」的標籤。
    // 之所以不做成「一年重複4次」：季別（第幾季）只有在「一年發生1次」時才有意義可選——
    // 如果真的改成一年4次，4個季度本來就都會各發生一次，就沒有「選哪一季」這回事了。
    // 建立／設定每季重複時，quarterLabel 一律從日期的月份自動推算（Math.ceil(m/3)），
    // 設定其他重複模式時會一併清掉（見 handleCountdownCommand 各個 set/create 分支）。
    quarterLabel: null,
  };
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 年份／月份往後退一天找安全日期（處理 2/29 遇到平年的情況：退回2/28） */
function safeYmdMs(y, m, d) {
  return taipeiPartsToMs(y, m, Math.min(d, daysInMonth(y, m)), 0, 0);
}

// 這次新增：算出「下一個落在每月第 day 天的日期」（今天本身符合就算今天，不會跳到下個月）。
// 跟 repeatYearly 既有的月底溢出處理共用同一個 safeYmdMs（例如 day=31，二月份這天
// 會自動退到2/28或2/29），所以這裡不用另外處理溢出。
function nextMonthlyMs(todayMs, todayP, day) {
  let candMs = safeYmdMs(todayP.y, todayP.m, day);
  if (candMs < todayMs) {
    let ny = todayP.y, nm = todayP.m + 1;
    if (nm > 12) { nm = 1; ny += 1; }
    candMs = safeYmdMs(ny, nm, day);
  }
  return candMs;
}

// 這次新增：算出某個台灣日期「下一個落在某個星期幾的日期」（今天本身符合就算今天，
// 不會跳到下週）。每週重複的倒數日、跟下面 cdDaysInfo／effectiveCountdownTargetMs
// 的每週重複分支都共用這個函式。
function nextWeekdayMs(todayMs, todayDow, targetDow) {
  const delta = (targetDow - todayDow + 7) % 7;
  return todayMs + delta * 86400000;
}

// 這次新增：農曆倒數日「這個農曆月/日，今年或明年最近一次落在哪個國曆日期」。
// 一律用「今天的農曆年」當起點去找，而不是國曆年——在農曆新年前的那幾週，今天的
// 國曆年份已經是明年，但農曆年份其實還沒換，用國曆年當起點會整整偏差一年。
// 若那個農曆年剛好沒有對應的閏月（閏月不是每年都有），退回該月份的平月（非閏月）
// 版本——這是民間習俗上常見的處理方式（閏月出生的人，在沒有那個閏月的年份，
// 通常比照當月的平月慶祝）。
function effectiveLunarTargetMs(cd, todayP, todayMs) {
  const todayLunar = solarToLunar(todayP.y, todayP.m, todayP.d);
  if (!todayLunar) return null; // 超出農曆資料表範圍（1900~2100）
  const tryYear = (ly) => lunarToSolar(ly, cd.lunarM, cd.lunarD, cd.lunarLeap) || lunarToSolar(ly, cd.lunarM, cd.lunarD, false);
  let solar = tryYear(todayLunar.year);
  if (!solar) return null;
  let targetMs = taipeiPartsToMs(solar.y, solar.m, solar.d, 0, 0);
  if (targetMs < todayMs) {
    solar = tryYear(todayLunar.year + 1);
    if (!solar) return null;
    targetMs = taipeiPartsToMs(solar.y, solar.m, solar.d, 0, 0);
  }
  return targetMs;
}

// 這次新增：第幾季的中文數字（給 fmtCountdownLine／quarterLabel 顯示用）。
const QUARTER_CN = ['一', '二', '三', '四'];

function cdDaysInfo(cd, todayP) {
  const todayMs = taipeiPartsToMs(todayP.y, todayP.m, todayP.d, 0, 0);
  let targetMs;
  // 這次新增：每日／每月重複的優先順序排在每週之前／之後都可以（彼此互斥，正常不會同時為true），
  // 這裡統一排在最前面，跟下面 effectiveCountdownTargetMs 的順序保持一致。
  if (cd.repeatDaily) {
    targetMs = todayMs; // 每日重複＝其實是每天的提醒，不是真的在倒數，目標永遠是今天
  } else if (cd.repeatWeekly) {
    targetMs = nextWeekdayMs(todayMs, todayP.dow, dowOfYmd(cd.y, cd.m, cd.d));
  } else if (cd.repeatMonthly) {
    targetMs = nextMonthlyMs(todayMs, todayP, cd.d);
  } else if (cd.calendarType === 'lunar') {
    targetMs = effectiveLunarTargetMs(cd, todayP, todayMs);
    if (targetMs == null) targetMs = todayMs; // 超出農曆資料表範圍時的保底，避免算出NaN
  } else {
    targetMs = safeYmdMs(cd.y, cd.m, cd.d);
    if (cd.repeatYearly && targetMs < todayMs) {
      let ny = todayP.y;
      let candMs = safeYmdMs(ny, cd.m, cd.d);
      if (candMs < todayMs) { ny += 1; candMs = safeYmdMs(ny, cd.m, cd.d); }
      targetMs = candMs;
    }
  }
  const diffDays = Math.round((targetMs - todayMs) / 86400000);
  return diffDays >= 0 ? { days: diffDays, direction: '後' } : { days: -diffDays, direction: '前' };
}

function fmtCountdownLine(id, cd, todayP) {
  const { days, direction } = cdDaysInfo(cd, todayP);
  let dateLabel, repeatLabel;
  if (cd.repeatDaily) {
    repeatLabel = '（每日重複）';
    dateLabel = '每天';
  } else if (cd.repeatWeekly) {
    repeatLabel = '（每週重複）';
    dateLabel = '每週' + WEEKDAY_CHAR[dowOfYmd(cd.y, cd.m, cd.d)];
  } else if (cd.repeatMonthly) {
    repeatLabel = '（每月重複）';
    dateLabel = '每月' + cd.d + '日';
  } else if (cd.calendarType === 'lunar') {
    repeatLabel = '（農曆每年重複）';
    // 這次新增：有存參考年份（例如出生年）就顯示在前面；沒有的話維持原本不帶年份的寫法。
    const yearPrefix = cd.lunarRefYear ? `${cd.lunarRefYear}年` : '';
    dateLabel = '農曆' + yearPrefix + (cd.lunarLeap ? '閏' : '') + fmtLunarMonth(cd.lunarM) + fmtLunarDay(cd.lunarD);
  } else {
    // 這次新增：quarterLabel 有值時（「每季重複」），在「每年重複」前面多標「第X季」，
    // 純粹多一個分類標籤，日期運算完全不變（還是用 cd.m／cd.d，跟一般每年重複一樣）。
    const quarterPrefix = cd.quarterLabel ? `第${QUARTER_CN[cd.quarterLabel - 1]}季・` : '';
    repeatLabel = cd.repeatYearly ? `（${quarterPrefix}每年重複）` : '';
    dateLabel = fmtDate(cd.y, cd.m, cd.d);
  }
  let line = `#${id} ${cd.title}${repeatLabel}\n   ${dateLabel} · ${days} 天${direction}`;
  if (cd.linkKind) line += `\n   關聯：${cd.linkKind} #${cd.linkId}`;
  return line;
}

/** 算出這筆倒數日「真正會顯示的目標日期」毫秒時間戳：沒設定每年重複的話
 *  就是存的那個日期；設定了每年重複、而且那個日期已經過了，就跳到今年或
 *  明年最近的下一次——邏輯特意跟 cdDaysInfo() 內部算法保持一致，但另外
 *  獨立寫一份（不把 cdDaysInfo 改成呼叫共用函式），降低這次異動動到
 *  既有「查詢倒數日」排序/顯示邏輯的風險。 */
function effectiveCountdownTargetMs(cd, todayP) {
  const todayMs = taipeiPartsToMs(todayP.y, todayP.m, todayP.d, 0, 0);
  // 這次新增：每日／每週／每月／農曆重複，各自目標日期的算法（見 cdDaysInfo 旁的
  // nextMonthlyMs／nextWeekdayMs／effectiveLunarTargetMs 註解）。原本的國曆
  // （含國曆每年重複／每季重複，兩者日期算法相同）邏輯完全不變。
  if (cd.repeatDaily) {
    return todayMs;
  }
  if (cd.repeatWeekly) {
    return nextWeekdayMs(todayMs, todayP.dow, dowOfYmd(cd.y, cd.m, cd.d));
  }
  if (cd.repeatMonthly) {
    return nextMonthlyMs(todayMs, todayP, cd.d);
  }
  if (cd.calendarType === 'lunar') {
    const ms = effectiveLunarTargetMs(cd, todayP, todayMs);
    return ms == null ? todayMs : ms;
  }
  let targetMs = safeYmdMs(cd.y, cd.m, cd.d);
  if (cd.repeatYearly && targetMs < todayMs) {
    let ny = todayP.y;
    let candMs = safeYmdMs(ny, cd.m, cd.d);
    if (candMs < todayMs) { ny += 1; candMs = safeYmdMs(ny, cd.m, cd.d); }
    targetMs = candMs;
  }
  return targetMs;
}

/** 今日／明日／指定日期：依「目標日期」（而非建立時間）篩選 */
async function queryCountdownsByTargetRange(ctx, range, label) {
  const { kv, scope } = ctx;
  const rows = await listCountdownsWithIds(kv, scope);
  const todayP = nowTaipeiParts();
  const inRange = rows.filter((r) => msInRange(effectiveCountdownTargetMs(r.cd, todayP), range));
  if (inRange.length === 0) return textReply(`${label}：目前沒有符合的倒數日`);
  inRange.sort((a, b) => effectiveCountdownTargetMs(a.cd, todayP) - effectiveCountdownTargetMs(b.cd, todayP));
  const body = inRange.map((r) => fmtCountdownLine(r.id, r.cd, todayP)).join('\n\n');
  return textReply(`${label}（共 ${inRange.length} 筆）：\n\n${body}`);
}

/** 週報／月報／季報：純數字統計版（AI先暫緩，不含AI生成文字）。
 *  「本期到期」依目標日期落在期間內計算；「本期新增」依 createdAt；
 *  「目前共幾筆」是現況快照，不分期間。 */
async function countdownDigest(ctx, range, label) {
  const { kv, scope } = ctx;
  const rows = await listCountdownsWithIds(kv, scope);
  const todayP = nowTaipeiParts();
  const dueInRange = rows.filter((r) => msInRange(effectiveCountdownTargetMs(r.cd, todayP), range)).length;
  const createdInRange = rows.filter((r) => msInRange(parseIsoTaipeiMs(r.cd.createdAt), range)).length;
  return textReply(
    `${label}：\n本期到期 ${dueInRange} 筆\n本期新增 ${createdInRange} 筆\n目前共 ${rows.length} 筆（現況，不分期間）`
  );
}

async function handleCountdownCommand(text, ctx) {
  const { kv, scope } = ctx;
  let m;

  if (RE_CD_MENU.test(text)) {
    return flexMessage('倒數日選單', countdownMenuBubble(ctx));
  }
  if (RE_CD_QUERY_MENU.test(text)) {
    return flexMessage('倒數日查詢選單', countdownQueryMenuBubble(ctx));
  }

  // 這次新增：五種重複模式彼此互斥，每個「設為OO重複」都先把其他四種全部清掉再設定，
  // 不依賴 cdDaysInfo／effectiveCountdownTargetMs 的優先順序兜底——兩層都做對，比較保險。
  // quarterLabel 是「每季重複」專用的分類標籤，設成其他重複模式時一併清掉。
  const CLEAR_ALL_REPEATS = (cd) => {
    cd.repeatYearly = false; cd.repeatWeekly = false; cd.repeatDaily = false; cd.repeatMonthly = false;
    cd.quarterLabel = null;
  };
  if ((m = text.match(RE_CD_SET_REPEAT))) {
    return updateCountdownField(ctx, +m[1], (cd) => { CLEAR_ALL_REPEATS(cd); cd.repeatYearly = true; }, '已設定每年重複');
  }
  // 這次新增：設為每季重複（明確指定第幾季）——跟下面自動推算版本的差別只在 quarterLabel
  // 的來源：這裡直接用使用者指定的數字，不用日期反推。要放在自動推算版本「前面」判斷，
  // 單純是因為兩個 regex 字面文字本來就不同（設為每季重複 vs 設為第X季重複），不會互相誤判，
  // 放前後都一樣，這裡維持「明確指定」優先的順序方便閱讀。
  if ((m = text.match(RE_CD_SET_REPEAT_QUARTERLY_EXPLICIT))) {
    const q = +m[2];
    return updateCountdownField(ctx, +m[1], (cd) => {
      CLEAR_ALL_REPEATS(cd); cd.repeatYearly = true; cd.quarterLabel = q;
    }, '已設定每季重複');
  }
  // 這次新增：設為每季重複（自動推算）——沿用該筆倒數日目前存的日期（cd.m）自動算出第幾季；
  // 日期運算沿用每年重複（quarterLabel 只是多記的分類標籤，不影響「下一次是哪一天」）。
  if ((m = text.match(RE_CD_SET_REPEAT_QUARTERLY))) {
    return updateCountdownField(ctx, +m[1], (cd) => {
      CLEAR_ALL_REPEATS(cd); cd.repeatYearly = true; cd.quarterLabel = Math.ceil(cd.m / 3);
    }, '已設定每季重複');
  }
  // 這次新增：設為每日重複——不需要任何參數，目標日期固定是「今天」（其實是每天的提醒）。
  if ((m = text.match(RE_CD_SET_REPEAT_DAILY))) {
    return updateCountdownField(ctx, +m[1], (cd) => { CLEAR_ALL_REPEATS(cd); cd.repeatDaily = true; }, '已設定每日重複');
  }
  // 這次新增：設為每月重複——沿用該筆倒數日目前存的日期（cd.d）當作每個月的第幾天。
  if ((m = text.match(RE_CD_SET_REPEAT_MONTHLY))) {
    return updateCountdownField(ctx, +m[1], (cd) => { CLEAR_ALL_REPEATS(cd); cd.repeatMonthly = true; }, '已設定每月重複');
  }
  // 這次新增：設為每週重複——沿用該筆倒數日目前存的日期換算出星期幾，不需要另外輸入。
  if ((m = text.match(RE_CD_SET_REPEAT_WEEKLY))) {
    return updateCountdownField(ctx, +m[1], (cd) => { CLEAR_ALL_REPEATS(cd); cd.repeatWeekly = true; }, '已設定每週重複');
  }
  // 這次新增：取消重複（不管原本是哪一種重複模式），補齊原本「只能設定、不能取消」的缺口。
  if ((m = text.match(RE_CD_CANCEL_REPEAT))) {
    return updateCountdownField(ctx, +m[1], (cd) => { CLEAR_ALL_REPEATS(cd); }, '已取消重複');
  }
  if ((m = text.match(RE_CD_SET_TITLE))) {
    return updateCountdownField(ctx, +m[1], (cd) => { cd.title = m[2].trim(); }, '已修改標題');
  }
  // 這次新增：改日期（農曆格式）。要先查出這筆記錄本身才能檢查「是不是農曆類型」「是不是
  // 每日重複」，所以不透過 updateCountdownField（它沒有「驗證失敗就提前回覆錯誤訊息、
  // 不要寫入」的機制，只會無條件執行mutate後存檔）——這裡直接讀取/判斷/寫入，
  // 跟上面 RE_CD_CREATE_LUNAR 建立時的驗證、換算邏輯完全一致。
  if ((m = text.match(RE_CD_SET_DATE_LUNAR))) {
    const [, idStr, leapFlag, lmStr, ldStr] = m;
    const id = +idStr, lm = +lmStr, ld = +ldStr, lunarLeap = !!leapFlag;
    const cd = await getRecord(kv, 'cd', scope, id);
    if (!cd) return textReply(`找不到倒數日 #${id}（可能已被刪除或編號錯誤）`);
    if (cd.repeatDaily) return textReply(`倒數日 #${id} 是每日重複（其實是每天的提醒），沒有日期可以修改。`);
    if (cd.calendarType !== 'lunar') {
      return textReply(`倒數日 #${id} 不是農曆類型，不能用「農曆」格式改日期。請改用「修改倒數日 #${id} 日期改為 YYYY-MM-DD」（國曆格式）。`);
    }
    const todayP = nowTaipeiParts();
    const todayLunar = solarToLunar(todayP.y, todayP.m, todayP.d);
    const anchorSolar = todayLunar
      && (lunarToSolar(todayLunar.year, lm, ld, lunarLeap) || lunarToSolar(todayLunar.year, lm, ld, false));
    if (!anchorSolar) {
      return textReply(`農曆${lunarLeap ? '閏' : ''}${fmtLunarMonth(lm)}${fmtLunarDay(ld)}不是有效的農曆日期，請確認月份／日期是否正確。`);
    }
    cd.lunarM = lm; cd.lunarD = ld; cd.lunarLeap = lunarLeap;
    cd.y = anchorSolar.y; cd.m = anchorSolar.m; cd.d = anchorSolar.d;
    cd.updatedAt = nowIsoTaipei();
    await putRecord(kv, 'cd', scope, id, cd);
    return textReply(`已修改日期：\n${fmtCountdownLine(id, cd, todayP)}`);
  }
  if ((m = text.match(RE_CD_SET_DATE_SOLAR))) {
    const [, idStr, yStr, moStr, dStr] = m;
    const id = +idStr;
    const cd = await getRecord(kv, 'cd', scope, id);
    if (!cd) return textReply(`找不到倒數日 #${id}（可能已被刪除或編號錯誤）`);
    if (cd.repeatDaily) return textReply(`倒數日 #${id} 是每日重複（其實是每天的提醒），沒有日期可以修改。`);
    if (cd.calendarType === 'lunar') {
      return textReply(`倒數日 #${id} 是農曆類型，不能用國曆格式改日期。請改用「修改倒數日 #${id} 日期改為 農曆M月D日」。`);
    }
    cd.y = +yStr; cd.m = +moStr; cd.d = +dStr;
    cd.updatedAt = nowIsoTaipei();
    await putRecord(kv, 'cd', scope, id, cd);
    const todayP = nowTaipeiParts();
    return textReply(`已修改日期：\n${fmtCountdownLine(id, cd, todayP)}`);
  }
  if ((m = text.match(RE_CD_LINK))) {
    const [, idStr, kindLabel, linkIdStr] = m;
    return updateCountdownField(ctx, +idStr, (cd) => { cd.linkKind = kindLabel; cd.linkId = +linkIdStr; }, '已設定關聯');
  }
  if ((m = text.match(RE_CD_DELETE))) {
    return requestDeleteConfirm(ctx, 'cd', +m[1]);
  }
  if (RE_CD_QUERY.test(text)) {
    const rows = await listCountdownsWithIds(kv, scope);
    if (rows.length === 0) return textReply('倒數日期：目前沒有任何紀錄');
    const todayP = nowTaipeiParts();
    rows.sort((a, b) => cdDaysInfo(a.cd, todayP).days - cdDaysInfo(b.cd, todayP).days);
    const body = rows.map((r) => fmtCountdownLine(r.id, r.cd, todayP)).join('\n\n');
    return textReply(`倒數日期（共 ${rows.length} 筆）：\n\n${body}`);
  }
  if (RE_CD_QUERY_TODAY.test(text)) {
    return queryCountdownsByTargetRange(ctx, todayRangeMs(), '今日倒數日');
  }
  if (RE_CD_QUERY_TOMORROW.test(text)) {
    return queryCountdownsByTargetRange(ctx, tomorrowRangeMs(), '明日倒數日');
  }
  if ((m = text.match(RE_CD_QUERY_DAY))) {
    const [, y, mo, d] = m;
    return queryCountdownsByTargetRange(ctx, dayRangeMs(+y, +mo, +d), `${y}-${mo}-${d} 倒數日`);
  }
  if (RE_CD_DIGEST_WEEK.test(text)) {
    return countdownDigest(ctx, thisWeekRangeMs(), '倒數日週報');
  }
  if (RE_CD_DIGEST_MONTH.test(text)) {
    return countdownDigest(ctx, thisMonthRangeMs(), '倒數日月報');
  }
  if (RE_CD_DIGEST_QUARTER.test(text)) {
    return countdownDigest(ctx, thisQuarterRangeMs(), '倒數日季報');
  }
  if (RE_CD_DIGEST_YEAR.test(text)) {
    return countdownDigest(ctx, thisYearRangeMs(), '倒數日年報');
  }
  // 這次新增：農曆倒數日（生日用途為主）。先用「今年的農曆年」把農曆月/日換算成
  // 一個國曆日期存進 cd.y/m/d（單純當作初始錨點／給舊版顯示邏輯一個可用的值），
  // 真正每次顯示/查詢用的「今年或明年最近一次」一律由 effectiveCountdownTargetMs／
  // cdDaysInfo 現場算，不依賴這裡存的 y/m/d 本身。
  if ((m = text.match(RE_CD_CREATE_LUNAR))) {
    const [, , refYearStr, leapFlag, lm, ld, title] = m;
    const lunarM = +lm, lunarD = +ld, lunarLeap = !!leapFlag;
    // 這次新增：選填的參考年份（例如出生年）。純粹記錄用，不影響下面錨點日期／
    // 每年重複的算法——不管有沒有填年份，都是一樣用「今年的農曆年」當初始錨點。
    const lunarRefYear = refYearStr ? +refYearStr : null;
    const todayP = nowTaipeiParts();
    const todayLunar = solarToLunar(todayP.y, todayP.m, todayP.d);
    const anchorSolar = todayLunar
      && (lunarToSolar(todayLunar.year, lunarM, lunarD, lunarLeap) || lunarToSolar(todayLunar.year, lunarM, lunarD, false));
    if (!anchorSolar) {
      return textReply(`農曆${lunarLeap ? '閏' : ''}${fmtLunarMonth(lunarM)}${fmtLunarDay(lunarD)}不是有效的農曆日期，請確認月份／日期是否正確。`);
    }
    const id = await nextId(kv, scope, 'cd');
    const cd = newCountdownSkeleton(title.trim(), anchorSolar.y, anchorSolar.m, anchorSolar.d);
    cd.calendarType = 'lunar';
    cd.lunarM = lunarM;
    cd.lunarD = lunarD;
    cd.lunarLeap = lunarLeap;
    cd.lunarRefYear = lunarRefYear;
    cd.repeatYearly = true; // 農曆倒數日在這個實作裡一律視為每年重複（生日的概念）
    await putRecord(kv, 'cd', scope, id, cd);
    return textReply(`已新增倒數日 #${id}\n${fmtCountdownLine(id, cd, todayP)}`);
  }
  // 這次新增：每週重複倒數日（例如「每週六倒垃圾」）。初始錨點日期＝從今天起最近一次
  // 落在那個星期幾的日期，之後每次顯示都用 effectiveCountdownTargetMs 現場重算，
  // 不會因為時間經過而需要回頭更新這筆存的日期。
  if ((m = text.match(RE_CD_CREATE_WEEKLY))) {
    const [, , dowChar, title] = m;
    const targetDow = dowChar === '日' || dowChar === '天' ? 0 : '一二三四五六'.indexOf(dowChar) + 1;
    const todayP = nowTaipeiParts();
    const todayMs = taipeiPartsToMs(todayP.y, todayP.m, todayP.d, 0, 0);
    const anchorMs = nextWeekdayMs(todayMs, todayP.dow, targetDow);
    const anchorP = msToTaipeiParts(anchorMs);
    const id = await nextId(kv, scope, 'cd');
    const cd = newCountdownSkeleton(title.trim(), anchorP.y, anchorP.m, anchorP.d);
    cd.repeatWeekly = true;
    await putRecord(kv, 'cd', scope, id, cd);
    return textReply(`已新增倒數日 #${id}\n${fmtCountdownLine(id, cd, todayP)}`);
  }
  // 這次新增：每日重複倒數日（其實是每天的提醒，不需要日期——目標永遠是今天）。
  if ((m = text.match(RE_CD_CREATE_DAILY))) {
    const [, , title] = m;
    const todayP = nowTaipeiParts();
    const id = await nextId(kv, scope, 'cd');
    const cd = newCountdownSkeleton(title.trim(), todayP.y, todayP.m, todayP.d);
    cd.repeatDaily = true;
    await putRecord(kv, 'cd', scope, id, cd);
    return textReply(`已新增倒數日 #${id}\n${fmtCountdownLine(id, cd, todayP)}`);
  }
  // 這次新增：每月重複倒數日（例如「每月15日繳房租」）。初始錨點日期＝從今天起最近一次
  // 落在每月第 day 天的日期（月底溢出比照 safeYmdMs），之後每次顯示都用
  // effectiveCountdownTargetMs 現場重算。
  if ((m = text.match(RE_CD_CREATE_MONTHLY))) {
    const [, , dayStr, title] = m;
    const day = +dayStr;
    if (day < 1 || day > 31) {
      return textReply(`每月重複的日期要在 1～31 之間，「${dayStr}」不是有效的日期。`);
    }
    const todayP = nowTaipeiParts();
    const todayMs = taipeiPartsToMs(todayP.y, todayP.m, todayP.d, 0, 0);
    const anchorMs = nextMonthlyMs(todayMs, todayP, day);
    const anchorP = msToTaipeiParts(anchorMs);
    const id = await nextId(kv, scope, 'cd');
    const cd = newCountdownSkeleton(title.trim(), anchorP.y, anchorP.m, day);
    cd.repeatMonthly = true;
    await putRecord(kv, 'cd', scope, id, cd);
    return textReply(`已新增倒數日 #${id}\n${fmtCountdownLine(id, cd, todayP)}`);
  }
  if ((m = text.match(RE_CD_CREATE))) {
    const [, , y, mo, d, rawTitle] = m;
    let title = rawTitle.trim();
    let repeatYearly = false;
    let quarterLabel = null;
    // 這次新增：「，第X季重複」「，每季重複」「，每年重複」三種互斥的後綴（標題尾巴只會符合
    // 其中一種），日期運算都一樣是每年重複那一套——差別只在 quarterLabel 怎麼決定：
    // 明確指定 > 從日期月份自動推算 > 沒有（一般每年重複）。
    const qem = title.match(CD_REPEAT_QUARTERLY_EXPLICIT_SUFFIX_RE);
    const qm = qem ? null : title.match(CD_REPEAT_QUARTERLY_SUFFIX_RE);
    if (qem) {
      repeatYearly = true; quarterLabel = +qem[1]; title = title.slice(0, qem.index).trim();
    } else if (qm) {
      repeatYearly = true; quarterLabel = Math.ceil((+mo) / 3); title = title.slice(0, qm.index).trim();
    } else {
      const rm = title.match(CD_REPEAT_YEARLY_SUFFIX_RE);
      if (rm) { repeatYearly = true; title = title.slice(0, rm.index).trim(); }
    }
    const id = await nextId(kv, scope, 'cd');
    const cd = newCountdownSkeleton(title, +y, +mo, +d);
    cd.repeatYearly = repeatYearly;
    cd.quarterLabel = quarterLabel;
    await putRecord(kv, 'cd', scope, id, cd);
    const todayP = nowTaipeiParts();
    return textReply(`已新增倒數日 #${id}\n${fmtCountdownLine(id, cd, todayP)}`);
  }

  return null;
}

async function updateCountdownField(ctx, id, mutate, okLabel) {
  const { kv, scope } = ctx;
  const cd = await getRecord(kv, 'cd', scope, id);
  if (!cd) return textReply(`找不到倒數日 #${id}（可能已被刪除或編號錯誤）`);
  mutate(cd);
  cd.updatedAt = nowIsoTaipei();
  await putRecord(kv, 'cd', scope, id, cd);
  const todayP = nowTaipeiParts();
  return textReply(`${okLabel}：\n${fmtCountdownLine(id, cd, todayP)}`);
}

async function listCountdownsWithIds(kv, scope) {
  const prefix = `cd:${scope}:`;
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const k of page.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const id = k.name.slice(prefix.length);
      try { out.push({ id, cd: JSON.parse(raw) }); } catch { /* 忽略壞資料 */ }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

// ---------------------------------------------------------------
// 指令解析：日期計算機（Date Calculator）—— #112 #113 #114 #115 #116
// 完全無狀態，不碰 KV，純粹計算完直接回覆文字。
// ---------------------------------------------------------------

function addMonthsClamped(y, m, d, delta) {
  const total = y * 12 + (m - 1) + delta;
  const ny = Math.floor(total / 12);
  const nm = (((total % 12) + 12) % 12) + 1;
  return { y: ny, m: nm, d: Math.min(d, daysInMonth(ny, nm)) };
}

const WEEKDAY_CHARS = ['日', '一', '二', '三', '四', '五', '六'];
function weekdayCharToDow(ch) {
  if (ch === '天') return 0;
  const i = WEEKDAY_CHARS.indexOf(ch);
  return i === -1 ? null : i;
}
function dowToWeekdayLabel(dow) { return '星期' + WEEKDAY_CHARS[dow]; }
function mondayOfThisWeekMs() { return thisWeekRangeMs().startMs; }

const RE_DC_RANGE = /^計算\s+(\d{4})-(\d{2})-(\d{2})\s+到\s+(\d{4})-(\d{2})-(\d{2})\s+中間幾天$/;
const RE_DC_UNTIL = /^到\s+(\d{4})-(\d{2})-(\d{2})\s+還有幾天$/;
const RE_DC_ADD_FROM_DATE = /^(\d{4})-(\d{2})-(\d{2})\s+(加|減)\s*(\d+)\s*(天|週|個月|月|年)\s*是幾號$/;
const RE_DC_ADD_FROM_TODAY = /^今天(加|減)\s*(\d+)\s*(天|週|個月|月|年)\s*是幾號$/;
const RE_DC_WEEKDAY_OF = /^(\d{4})-(\d{2})-(\d{2})\s+星期幾$/;
const RE_DC_AGE = /^(\d{4})-(\d{2})-(\d{2})\s+出生[，,]?\s*現在幾歲$/;
const RE_DC_TENURE = /^(\d{4})-(\d{2})-(\d{2})\s+到職[，,]?\s*現在年資幾年$/;
const RE_DC_NEXT_WEEKDAY_N = /^下(\d+)個星期([一二三四五六日天])是幾號$/;
const RE_DC_NEXT_WEEKDAY_2 = /^下下週([一二三四五六日天])是幾號$/;
const RE_DC_NEXT_WEEKDAY_1 = /^下週([一二三四五六日天])是幾號$/;
const RE_DC_LAST_WEEKDAY_OF_MONTH = /^這個月最後一個星期([一二三四五六日天])是幾號$/;
const RE_DC_MENU = /^日期計算選單$/;

function handleDateCalcCommand(text, ctx) {
  let m;

  if (RE_DC_MENU.test(text)) {
    return flexMessage('日期計算選單', datecalcMenuBubble(ctx));
  }

  if ((m = text.match(RE_DC_RANGE))) {
    const ms1 = taipeiPartsToMs(+m[1], +m[2], +m[3], 0, 0);
    const ms2 = taipeiPartsToMs(+m[4], +m[5], +m[6], 0, 0);
    const days = Math.round((ms2 - ms1) / 86400000);
    return textReply(`${m[1]}-${m[2]}-${m[3]} 到 ${m[4]}-${m[5]}-${m[6]} 中間共 ${Math.abs(days)} 天`);
  }
  if ((m = text.match(RE_DC_UNTIL))) {
    const p = nowTaipeiParts();
    const todayMs = taipeiPartsToMs(p.y, p.m, p.d, 0, 0);
    const targetMs = taipeiPartsToMs(+m[1], +m[2], +m[3], 0, 0);
    const days = Math.round((targetMs - todayMs) / 86400000);
    return textReply(days >= 0 ? `到 ${m[1]}-${m[2]}-${m[3]} 還有 ${days} 天` : `${m[1]}-${m[2]}-${m[3]} 已經過了 ${-days} 天`);
  }
  if ((m = text.match(RE_DC_ADD_FROM_DATE))) {
    return replyDateAdd(+m[1], +m[2], +m[3], m[4], +m[5], m[6]);
  }
  if ((m = text.match(RE_DC_ADD_FROM_TODAY))) {
    const p = nowTaipeiParts();
    return replyDateAdd(p.y, p.m, p.d, m[1], +m[2], m[3]);
  }
  if ((m = text.match(RE_DC_WEEKDAY_OF))) {
    const dow = msToTaipeiParts(taipeiPartsToMs(+m[1], +m[2], +m[3], 12, 0)).dow;
    return textReply(`${m[1]}-${m[2]}-${m[3]} 是${dowToWeekdayLabel(dow)}`);
  }
  if ((m = text.match(RE_DC_AGE))) {
    const p = nowTaipeiParts();
    let age = p.y - (+m[1]);
    const hadBirthdayThisYear = (p.m > +m[2]) || (p.m === +m[2] && p.d >= +m[3]);
    if (!hadBirthdayThisYear) age -= 1;
    return textReply(`${m[1]}-${m[2]}-${m[3]} 出生，現在 ${age} 歲`);
  }
  if ((m = text.match(RE_DC_TENURE))) {
    const p = nowTaipeiParts();
    const startMs = taipeiPartsToMs(+m[1], +m[2], +m[3], 0, 0);
    const todayMs = taipeiPartsToMs(p.y, p.m, p.d, 0, 0);
    const totalDays = Math.round((todayMs - startMs) / 86400000);
    let years = p.y - (+m[1]);
    const hadAnniversaryThisYear = (p.m > +m[2]) || (p.m === +m[2] && p.d >= +m[3]);
    if (!hadAnniversaryThisYear) years -= 1;
    return textReply(`${m[1]}-${m[2]}-${m[3]} 到職，現在年資 ${years} 年（共 ${totalDays} 天）`);
  }
  if ((m = text.match(RE_DC_NEXT_WEEKDAY_N))) {
    return replyNextWeekday(+m[1], weekdayCharToDow(m[2]));
  }
  if ((m = text.match(RE_DC_NEXT_WEEKDAY_2))) {
    return replyNextWeekday(2, weekdayCharToDow(m[1]));
  }
  if ((m = text.match(RE_DC_NEXT_WEEKDAY_1))) {
    return replyNextWeekday(1, weekdayCharToDow(m[1]));
  }
  if ((m = text.match(RE_DC_LAST_WEEKDAY_OF_MONTH))) {
    const targetDow = weekdayCharToDow(m[1]);
    const { endMs } = thisMonthRangeMs();
    let curMs = taipeiPartsToMs(msToTaipeiParts(endMs).y, msToTaipeiParts(endMs).m, msToTaipeiParts(endMs).d, 0, 0);
    // endMs 是「下月1號0時減1毫秒」，上面那行先把它正規化回本月最後一天的0時
    for (let i = 0; i < 7; i++) {
      if (msToTaipeiParts(curMs).dow === targetDow) {
        const pp = msToTaipeiParts(curMs);
        return textReply(`這個月最後一個${dowToWeekdayLabel(targetDow)}是 ${fmtDate(pp.y, pp.m, pp.d)}`);
      }
      curMs -= 86400000;
    }
    return textReply('找不到符合的日期（不應該發生，請回報）');
  }

  return null;
}

function replyDateAdd(y, m, d, opWord, amount, unit) {
  const sign = opWord === '減' ? -1 : 1;
  let ry, rm, rd;
  if (unit === '天' || unit === '週') {
    const days = unit === '週' ? amount * 7 : amount;
    const ms = taipeiPartsToMs(y, m, d, 0, 0) + sign * days * 86400000;
    const p = msToTaipeiParts(ms);
    ry = p.y; rm = p.m; rd = p.d;
  } else if (unit === '個月' || unit === '月') {
    ({ y: ry, m: rm, d: rd } = addMonthsClamped(y, m, d, sign * amount));
  } else {
    ({ y: ry, m: rm, d: rd } = addMonthsClamped(y, m, d, sign * amount * 12));
  }
  return textReply(`${fmtDate(y, m, d)} ${opWord} ${amount}${unit}是 ${fmtDate(ry, rm, rd)}`);
}

function replyNextWeekday(weeksAhead, targetDow) {
  if (targetDow == null) return textReply('看不懂指定的星期，請用一二三四五六日');
  const mondayMs = mondayOfThisWeekMs(); // 本週（含今天）的週一
  const dowOffsetFromMonday = targetDow === 0 ? 6 : targetDow - 1;
  // 「下週」="下一個完整的下個星期"，所以要從本週一再往後跳 weeksAhead 個
  // 7天（不是 weeksAhead-1），否則「下週三」會算到本週三去。
  const targetMs = mondayMs + (weeksAhead * 7 + dowOffsetFromMonday) * 86400000;
  const p = msToTaipeiParts(targetMs);
  const label = weeksAhead === 1 ? '下週' : weeksAhead === 2 ? '下下週' : `下${weeksAhead}個星期`;
  return textReply(`${label}${WEEKDAY_CHARS[targetDow]}是 ${fmtDate(p.y, p.m, p.d)}`);
}

// ---------------------------------------------------------------
// 指令解析：抽籤（Draw）—— 這次新增
//
// 兩種題目類型，統一成同一種資料結構（type + options），不另外做一套
// 「誰來做」專用的資料模型：
//   - type:'who'（誰來做類）：固定在「兩人」之間抽一個，這兩人的稱呼不是
//     存在題目本身上，而是整個 scope 共用一組「預設兩人稱呼」設定（見
//     getDrawNames／setDrawNames），改一次稱呼、所有「誰來做」類題目都
//     立刻套用新稱呼，不用逐題修改。
//   - type:'pick'（選一個類）：題目自帶一份選項清單（options，字串陣列），
//     從清單裡隨機抽一個。
//
// 「自己寫一題」如果沒有額外帶選項，預設當成 type:'who'（兩人模式）；
// 帶了「選項:A/B/C」才是 type:'pick'（清單模式）——跟使用者看到的截圖
// 畫面「抽你們兩個，或把選項放進籤筒」兩種模式精神一致。
// ---------------------------------------------------------------

const RE_DRAW_MENU = /^抽籤選單$/;
const RE_DRAW_QUERY = /^抽籤清單$/;
const RE_DRAW_PICK_ID = /^抽籤\s*#(\d+)$/;
const RE_DRAW_PICK_TITLE = /^抽籤\s+(.+)$/s;
/** 「新增抽籤 標題 選項:A/B/C」——要先比對這條（type:'pick'），比對不到才落到下面
 *  沒有選項的寬鬆版本（type:'who'），不然「選項:」後面的內容會被寬鬆版本整段吃進標題。 */
const RE_DRAW_CREATE_LIST = /^新增抽籤\s+(.+?)\s*選項[:：]\s*(.+)$/s;
const RE_DRAW_CREATE_PAIR = /^新增抽籤\s+(.+)$/s;
const RE_DRAW_SET_TITLE = /^修改抽籤\s*#(\d+)\s*標題改為\s*(.+)$/s;
const RE_DRAW_SET_OPTIONS = /^修改抽籤\s*#(\d+)\s*選項改為\s*(.+)$/s;
const RE_DRAW_DELETE = /^刪除抽籤\s*#(\d+)$/;
const RE_DRAW_SET_NAMES = /^設定抽籤稱呼\s+(.+)$/s;

const DRAW_PATTERNS = [
  RE_DRAW_MENU, RE_DRAW_QUERY, RE_DRAW_PICK_ID, RE_DRAW_PICK_TITLE,
  RE_DRAW_CREATE_LIST, RE_DRAW_CREATE_PAIR, RE_DRAW_SET_TITLE, RE_DRAW_SET_OPTIONS,
  RE_DRAW_DELETE, RE_DRAW_SET_NAMES,
];

/** 選項清單一律用「、」「/」「,」「，」其中之一分隔，trim 後丟掉空字串 */
function splitDrawOptions(raw) {
  return String(raw || '').split(/[、/,，]/).map((s) => s.trim()).filter(Boolean);
}

function newDrawSkeleton(type, title, options) {
  const ts = nowIsoTaipei();
  return { type, title, options: options || null, lastResult: null, lastDrawnAt: null, createdAt: ts, updatedAt: ts };
}

function fmtDrawLine(id, rec) {
  let line = `#${id} ${rec.title || ''}`;
  if (rec.type === 'pick' && Array.isArray(rec.options)) {
    line += `\n選項：${rec.options.join('、')}`;
  }
  if (rec.lastResult) {
    line += `\n上次抽到：${rec.lastResult}`;
  }
  return line;
}

async function listDrawsWithIds(kv, scope) {
  const prefix = `draw:${scope}:`;
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const k of page.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const id = k.name.slice(prefix.length);
      try { out.push({ id, draw: JSON.parse(raw) }); } catch { /* 忽略壞資料 */ }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

async function findDrawIdByTitle(kv, scope, title) {
  const target = String(title || '').trim();
  const rows = await listDrawsWithIds(kv, scope);
  const hit = rows.find((r) => (r.draw.title || '').trim() === target);
  return hit ? hit.id : null;
}

/** 「誰來做」類題目共用的兩人稱呼——是 scope 層級的單一設定，不是掛在某一筆
 *  抽籤題目底下，所以不走 kind:'draw' 的 record 系統，獨立用一把 KV key。 */
function drawNamesKey(scope) { return `drawnames:${scope}`; }

async function getDrawNames(kv, scope) {
  const raw = await kv.get(drawNamesKey(scope));
  if (!raw) return { a: '我', b: '你' };
  try {
    const parsed = JSON.parse(raw);
    return { a: parsed.a || '我', b: parsed.b || '你' };
  } catch {
    return { a: '我', b: '你' };
  }
}

async function setDrawNames(kv, scope, a, b) {
  await kv.put(drawNamesKey(scope), JSON.stringify({ a, b, updatedAt: nowIsoTaipei() }));
}

/** 比照截圖畫面預先準備好的10個常用題目：8個「誰來做」類＋2個「選一個」類。
 *  只有在這個 scope「從來沒有任何抽籤題目」時才會自動建立（且僅建立這一次），
 *  建立之後就是普通的一筆資料，使用者可以自由修改／刪除，不會被鎖住或每次都重建。 */
const DRAW_PRESETS = [
  { type: 'who', title: '誰洗碗' },
  { type: 'who', title: '誰買單' },
  { type: 'who', title: '誰倒垃圾' },
  { type: 'who', title: '誰洗衣服' },
  { type: 'who', title: '誰先洗澡' },
  { type: 'who', title: '誰去買宵夜' },
  { type: 'who', title: '誰選電影' },
  { type: 'who', title: '誰被按摩' },
  { type: 'pick', title: '等等吃什麼', options: ['牛肉麵', '鹹酥雞', '日式咖哩', '火鍋', '早餐店', '隨便，你決定'] },
  { type: 'pick', title: '週末去哪裡', options: ['海邊', '爬山', '逛街', '在家耍廢', '看電影', '找家新餐廳'] },
];

async function ensureDrawPresets(kv, scope) {
  const existing = await listRecords(kv, 'draw', scope);
  if (existing.length > 0) return;
  for (const preset of DRAW_PRESETS) {
    const id = await nextId(kv, scope, 'draw');
    await putRecord(kv, 'draw', scope, id, newDrawSkeleton(preset.type, preset.title, preset.options));
  }
}

async function updateDrawField(ctx, id, mutate, okLabel) {
  const { kv, scope } = ctx;
  const rec = await getRecord(kv, 'draw', scope, id);
  if (!rec) return textReply(`找不到抽籤題目 #${id}（可能已被刪除或編號錯誤）`);
  mutate(rec);
  rec.updatedAt = nowIsoTaipei();
  await putRecord(kv, 'draw', scope, id, rec);
  return textReply(`${okLabel}：\n${fmtDrawLine(id, rec)}`);
}

/** 真正「抽」的動作：type:'who' 用目前的兩人稱呼當選項，type:'pick' 用題目自己
 *  存的選項清單；抽到的結果連同時間一起存回這筆題目（lastResult／lastDrawnAt），
 *  給「最近抽過」清單跟卡片上的「上次抽到」用。 */
async function drawFromTemplate(ctx, id) {
  const { kv, scope } = ctx;
  const rec = await getRecord(kv, 'draw', scope, id);
  if (!rec) return textReply(`找不到抽籤題目 #${id}（可能已被刪除或編號錯誤）`);
  let options;
  if (rec.type === 'who') {
    const names = await getDrawNames(kv, scope);
    options = [names.a, names.b];
  } else {
    options = Array.isArray(rec.options) ? rec.options.filter(Boolean) : [];
  }
  if (options.length < 2) {
    return textReply(`「${rec.title}」目前選項不足兩個，沒辦法抽籤。`);
  }
  const picked = options[Math.floor(Math.random() * options.length)];
  rec.lastResult = picked;
  rec.lastDrawnAt = nowIsoTaipei();
  rec.updatedAt = nowIsoTaipei();
  await putRecord(kv, 'draw', scope, id, rec);
  return textReply(`🎉 ${rec.title}\n👉 ${picked}`);
}

async function queryDraws(ctx) {
  const { kv, scope } = ctx;
  const rows = await listDrawsWithIds(kv, scope);
  rows.sort((a, b) => {
    if (a.draw.type !== b.draw.type) return a.draw.type === 'who' ? -1 : 1;
    const aT = a.draw.lastDrawnAt || '', bT = b.draw.lastDrawnAt || '';
    if (aT !== bT) return bT.localeCompare(aT);
    return Number(a.id) - Number(b.id);
  });
  return drawCarouselReply(ctx, rows, '抽籤清單');
}

async function handleDrawCommand(text, ctx) {
  const { kv, scope } = ctx;
  // 先做便宜的regex比對，確定真的是抽籤相關指令才做任何KV動作（含下面的「自動補預設
  // 題目」），避免每一則不相干的訊息（最後都會落到這個handler被呼叫一次）都白白多一次
  // KV掃描。
  if (!DRAW_PATTERNS.some((re) => re.test(text))) return null;
  await ensureDrawPresets(kv, scope);
  let m;

  if (RE_DRAW_MENU.test(text)) return flexMessage('抽籤選單', drawMenuBubble(ctx));
  if (RE_DRAW_QUERY.test(text)) return queryDraws(ctx);

  if ((m = text.match(RE_DRAW_SET_NAMES))) {
    const parts = splitDrawOptions(m[1]);
    if (parts.length !== 2) {
      return textReply('設定抽籤稱呼的格式要剛好兩個稱呼，用「/」分開，例如：設定抽籤稱呼 小明/小華');
    }
    await setDrawNames(kv, scope, parts[0], parts[1]);
    return textReply(`已設定「誰來做」類型的抽籤稱呼：${parts[0]} / ${parts[1]}\n（之後抽「誰洗碗」這類題目都會用這組稱呼來抽）`);
  }

  // 先比對更specific的「修改」「刪除」指令，避免被下面寬鬆的「新增抽籤」或
  // 「抽籤 標題」規則誤吃。
  if ((m = text.match(RE_DRAW_SET_TITLE))) {
    return updateDrawField(ctx, +m[1], (d) => { d.title = m[2].trim(); }, '已修改標題');
  }
  if ((m = text.match(RE_DRAW_SET_OPTIONS))) {
    const id = +m[1];
    const rec = await getRecord(kv, 'draw', scope, id);
    if (!rec) return textReply(`找不到抽籤題目 #${id}（可能已被刪除或編號錯誤）`);
    if (rec.type === 'who') {
      return textReply(`抽籤題目 #${id}「${rec.title}」是「誰來做」類型，選項固定是目前設定的兩人稱呼，不能個別修改選項。如果想改稱呼，請用「設定抽籤稱呼 名稱1/名稱2」。`);
    }
    const options = splitDrawOptions(m[2]);
    if (options.length < 2) {
      return textReply('選項至少要有兩個，用「/」分開，例如：修改抽籤 #3 選項改為 牛肉麵/鹹酥雞/火鍋');
    }
    rec.options = options;
    rec.updatedAt = nowIsoTaipei();
    await putRecord(kv, 'draw', scope, id, rec);
    return textReply(`已修改選項：\n${fmtDrawLine(id, rec)}`);
  }
  if ((m = text.match(RE_DRAW_DELETE))) {
    return requestDeleteConfirm(ctx, 'draw', +m[1]);
  }
  if ((m = text.match(RE_DRAW_PICK_ID))) {
    return drawFromTemplate(ctx, +m[1]);
  }
  if ((m = text.match(RE_DRAW_CREATE_LIST))) {
    const title = m[1].trim();
    const options = splitDrawOptions(m[2]);
    if (!title) return textReply('請輸入題目名稱，例如：新增抽籤 等等吃什麼 選項:牛肉麵/鹹酥雞/火鍋');
    if (options.length < 2) return textReply('選項至少要有兩個，用「/」分開，例如：新增抽籤 等等吃什麼 選項:牛肉麵/鹹酥雞/火鍋');
    const id = await nextId(kv, scope, 'draw');
    const rec = newDrawSkeleton('pick', title, options);
    await putRecord(kv, 'draw', scope, id, rec);
    return textReply(`已新增抽籤題目 #${id}（選一個類型）：\n${fmtDrawLine(id, rec)}`);
  }
  if ((m = text.match(RE_DRAW_CREATE_PAIR))) {
    const title = m[1].trim();
    if (!title) return textReply('請輸入題目名稱，例如：新增抽籤 誰洗碗');
    const id = await nextId(kv, scope, 'draw');
    const rec = newDrawSkeleton('who', title, null);
    await putRecord(kv, 'draw', scope, id, rec);
    return textReply(`已新增抽籤題目 #${id}（誰來做類型）：\n${fmtDrawLine(id, rec)}`);
  }
  if ((m = text.match(RE_DRAW_PICK_TITLE))) {
    const title = m[1].trim();
    const id = await findDrawIdByTitle(kv, scope, title);
    if (id == null) return textReply(`找不到「${title}」這個抽籤題目，可以先用「新增抽籤 ${title}」建立，或輸入「抽籤清單」看看現有的題目。`);
    return drawFromTemplate(ctx, id);
  }

  return null;
}

// ---------------------------------------------------------------
// 高風險操作：刪除二次確認（鐵律：必須先回傳預覽確認卡片，點擊允許後才執行）
// ---------------------------------------------------------------

const PENDING_TTL_SEC = 5 * 60; // 5 分鐘，與規格 #72 的復原時間窗一致
const KIND_LABELS = { evt: '行程', note: '記事', todo: '待辦', cd: '倒數日', draw: '抽籤' };

function fmtRecordLine(kind, id, rec) {
  if (kind === 'evt') return fmtEventLine(id, rec);
  if (kind === 'note') return fmtNoteLine(id, rec);
  if (kind === 'todo') return fmtTodoLine(id, rec);
  if (kind === 'cd') return fmtCountdownLine(id, rec, nowTaipeiParts());
  if (kind === 'draw') return fmtDrawLine(id, rec);
  return `#${id}`;
}

async function requestDeleteConfirm(ctx, kind, id) {
  const { kv, scope, userId } = ctx;
  const rec = await getRecord(kv, kind, scope, id);
  if (!rec) {
    return textReply(`找不到${KIND_LABELS[kind] || kind} #${id}（可能已被刪除或編號錯誤）`);
  }
  const token = crypto.randomUUID();
  await kv.put(
    `pending:${scope}:${token}`,
    JSON.stringify({ action: 'delete', kind, id, requesterId: userId }),
    { expirationTtl: PENDING_TTL_SEC }
  );
  const label = KIND_LABELS[kind] || kind;
  const summary = fmtRecordLine(kind, id, rec);
  return confirmTemplateReply(
    `確定要刪除${label} #${id} 嗎？\n\n${summary}`,
    { label: '確認刪除', data: JSON.stringify({ a: 'del', t: token }) },
    { label: '取消', data: JSON.stringify({ a: 'cancel', t: token }) }
  );
}

async function handlePostback(dataStr, ctx) {
  const { kv, scope, userId } = ctx;
  let data;
  try { data = JSON.parse(dataStr); } catch { return null; }
  if (!data) return null;

  // 待辦清單 Flex 卡片上的「完成」／「刪除」按鈕——跟下面既有的
  // pending-token 二次確認流程是兩條分開的路：這兩個 action 不帶
  // data.t（不是在回應某張已經發出的確認卡片），而是使用者直接在
  // 清單／卡片上點按鈕觸發的第一步動作。
  if (data.a === 'todo_complete') {
    return updateTodoField(ctx, data.id, (t) => { t.status = '已完成'; t.completedAt = nowIsoTaipei(); }, '已標記完成');
  }
  if (data.a === 'todo_delreq') {
    // 刪除一律要先出二次確認卡片（鐵律），所以卡片上的刪除按鈕直接
    // 呼叫跟文字指令「刪除待辦 #id」完全相同的函式，確保兩種進入點
    // （打字 or 點卡片）共用同一套風險控管，不是另外寫一套較寬鬆的。
    return requestDeleteConfirm(ctx, 'todo', data.id);
  }
  // 這次新增：記事卡片（noteBubble）上的「置頂／取消置頂」「刪除」按鈕，
  // 跟上面待辦卡片同一套道理——置頂直接呼叫跟文字指令「置頂記事 #id」
  // 完全相同的 toggle 邏輯；刪除一樣先走二次確認，不走較寬鬆的另一套。
  if (data.a === 'note_pin') {
    const note = await getRecord(kv, 'note', scope, data.id);
    if (!note) return textReply(`找不到記事 #${data.id}（可能已被刪除或編號錯誤）`);
    note.pinned = !note.pinned;
    note.updatedAt = nowIsoTaipei();
    await putRecord(kv, 'note', scope, data.id, note);
    return textReply(`${note.pinned ? '已置頂' : '已取消置頂'}：\n${fmtNoteLine(data.id, note)}`);
  }
  if (data.a === 'note_delreq') {
    return requestDeleteConfirm(ctx, 'note', data.id);
  }
  // 這次新增：抽籤卡片（drawBubble）上的「🎲 抽籤」／「刪除」按鈕，同一套道理——
  // 「抽」本身沒有破壞性（只是把結果存回題目本身，原本的題目設定不會不見），直接執行；
  // 「刪除」一樣先走二次確認，不走較寬鬆的另一套。
  if (data.a === 'draw_pick') {
    return drawFromTemplate(ctx, data.id);
  }
  if (data.a === 'draw_delreq') {
    return requestDeleteConfirm(ctx, 'draw', data.id);
  }

  if (!data.t) return null;

  const pendingKey = `pending:${scope}:${data.t}`;
  const raw = await kv.get(pendingKey);
  if (!raw) return textReply('這個確認卡片已經過期或已被處理，請重新操作一次。');
  const pending = JSON.parse(raw);

  // 僅限原始發出刪除指令的人可以點擊確認／取消，避免群組內被他人誤觸
  if (pending.requesterId && userId && pending.requesterId !== userId) {
    return null; // 保持靜默，不洩漏任何資訊給非當事人
  }

  await kv.delete(pendingKey);

  if (data.a === 'cancel') {
    return textReply('已取消，沒有任何變更。');
  }
  if (data.a === 'del') {
    const label = KIND_LABELS[pending.kind] || pending.kind;
    await deleteRecord(kv, pending.kind, scope, pending.id);
    // 鐵律：流水號不補號 —— 這裡只刪除資料本身，完全不動計數器，
    // 所以 #{id} 這個編號永遠不會再被用掉。
    return textReply(`已刪除${label} #${pending.id}（編號不會被重複使用）`);
  }
  return null;
}

// ---------------------------------------------------------------
// LINE 回覆訊息格式
// ---------------------------------------------------------------

function textReply(text) {
  return [{ type: 'text', text }];
}

function confirmTemplateReply(altSummary, yes, no) {
  return [{
    type: 'template',
    altText: altSummary.slice(0, 400),
    template: {
      type: 'confirm',
      text: altSummary.slice(0, 240), // LINE confirm template 文字長度上限
      actions: [
        { type: 'postback', label: yes.label, data: yes.data },
        { type: 'postback', label: no.label, data: no.data },
      ],
    },
  }];
}

// ---------------------------------------------------------------
// 待辦清單 LINE 核心畫面（Flex Message）—— Icon化介面
//
// Icon 圖檔跟著這支 Worker 自己的 public/icons/ 一起部署（沿用 SDA
// 「日常小秘書」同一套手法：lucide-static 線條圖示，統一改色成
// #8b7355），網址用「這次請求打進來的 origin」組出來，不寫死網域——
// 不管使用者把這支 Worker 取名叫什麼、部署到哪個 *.workers.dev 子網域，
// 圖示網址都自動對，不會因為忘記改設定而整批失效。
// 透過 /internal/dispatch 被 SDA 轉送進來的請求，origin 一樣是這支
// Worker 自己的網址（SDA 是打「這支 Worker 的網址」+ /internal/dispatch，
// 不是打 SDA 自己的網址），所以兩種進線方式圖示都抓得到。
// ---------------------------------------------------------------

const BRAND_BG = '#ffffff';
const BRAND_BORDER = '#d9cfc2';
const BRAND_TEXT = '#5c4b37';
const BRAND_SUBTLE = '#a89c8a';
const BRAND_OVERDUE = '#c0392b';

function iconUrl(ctx, slug) {
  return `${ctx.origin || ''}/icons/${encodeURIComponent(slug)}.png`;
}

/** 「長得像按鈕的 box」：圖示＋文字，底色／邊框跟SDA既有風格一致，action 掛在整個 box 上 */
function iconButtonBox(ctx, { slug, text, action, flex }) {
  return {
    type: 'box', layout: 'horizontal', flex: flex ?? 1,
    backgroundColor: BRAND_BG, borderColor: BRAND_BORDER, borderWidth: '1px',
    cornerRadius: 'md', paddingAll: '8px', spacing: 'xs',
    alignItems: 'center', justifyContent: 'center',
    action,
    contents: [
      { type: 'image', url: iconUrl(ctx, slug), size: '18px', flex: 0, aspectMode: 'fit' },
      { type: 'text', text, size: 'sm', color: BRAND_TEXT, flex: 0, gravity: 'center' },
    ],
  };
}

function iconRow(ctx, slug, text, color) {
  return {
    type: 'box', layout: 'horizontal', spacing: 'xs', alignItems: 'center',
    contents: [
      { type: 'image', url: iconUrl(ctx, slug), size: '14px', flex: 0, aspectMode: 'fit' },
      { type: 'text', text, size: 'xs', color: color || BRAND_TEXT, wrap: true, flex: 1 },
    ],
  };
}

function msgTextAction(label, text) {
  return { type: 'message', label, text };
}

/** 單筆待辦 → 一張 Flex 卡片（bubble）：標題列、期限／優先／負責人（有才顯示）、完成／刪除按鈕
 *  這次改動：勾選狀態改用 isDoneToday(t)，不是直接看 t.status——每日重複待辦的
 *  勾選要「每天重來」，原因見 isDoneToday() 的註解。 */
function todoBubble(ctx, id, t) {
  const done = isDoneToday(t);
  const statusSuffix = t.repeat === 'daily'
    ? '・每日'                                    // 每日重複：不顯示可能是好幾天前的舊 status 字樣，一律標「每日」
    : (t.status && !done ? '・' + t.status : done ? '・已完成' : '');
  const body = [
    {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center',
      contents: [
        { type: 'image', url: iconUrl(ctx, done ? 'todo_checked' : 'todo_unchecked'), size: '20px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: t.title || '(無標題)', weight: 'bold', wrap: true, flex: 1, color: BRAND_TEXT, size: 'md' },
      ],
    },
    { type: 'text', text: `#${id}${statusSuffix}`, size: 'xxs', color: BRAND_SUBTLE },
  ];
  if (t.dueAtMs != null) {
    const overdue = !done && t.dueAtMs < Date.now();
    const p = msToTaipeiParts(t.dueAtMs);
    const dueStr = t.hasDueTime ? `${fmtDate(p.y, p.m, p.d)} ${fmtTime(p.hh, p.mm)}` : fmtDate(p.y, p.m, p.d);
    body.push(iconRow(ctx, overdue ? 'todo_overdue' : 'todo_due', overdue ? `${dueStr}（已逾期）` : dueStr, overdue ? BRAND_OVERDUE : BRAND_TEXT));
  }
  if (t.priority) body.push(iconRow(ctx, 'todo_priority', `${t.priority}優先`));
  if (t.assignee) body.push(iconRow(ctx, 'todo_assignee', t.assignee));

  const footerButtons = [];
  if (!done) {
    footerButtons.push(iconButtonBox(ctx, {
      slug: 'todo_checked', text: '完成',
      action: { type: 'postback', label: '完成', data: JSON.stringify({ a: 'todo_complete', id }), displayText: `完成待辦 #${id}` },
    }));
  }
  footerButtons.push(iconButtonBox(ctx, {
    slug: 'todo_delete', text: '刪除',
    action: { type: 'postback', label: '刪除', data: JSON.stringify({ a: 'todo_delreq', id }), displayText: `刪除待辦 #${id}` },
  }));

  return {
    type: 'bubble', size: 'kilo',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: body },
    footer: { type: 'box', layout: 'horizontal', spacing: 'sm', paddingAll: '8px', contents: footerButtons },
  };
}

function flexMessage(altText, contents) {
  return [{ type: 'flex', altText: altText.slice(0, 400), contents }];
}

/** 單筆待辦的操作結果：原本就有的那行文字確認（格式不變，既有測試沿用）＋ 該筆的 Flex 卡片 */
function todoResultReply(fullText, id, t, ctx) {
  return [...textReply(fullText), ...flexMessage(`#${id} ${t.title}`, todoBubble(ctx, id, t))];
}

const TODO_CAROUSEL_MAX = 10;

/** 待辦清單查詢結果 → Flex carousel（多張卡片橫滑），取代純文字清單 */
function todoCarouselReply(ctx, rows, label) {
  if (rows.length === 0) return textReply(`${label}：目前沒有符合的待辦`);
  const shown = rows.slice(0, TODO_CAROUSEL_MAX);
  const bubbles = shown.map((r) => todoBubble(ctx, r.id, r.t));
  const more = rows.length > TODO_CAROUSEL_MAX ? `，僅顯示前${TODO_CAROUSEL_MAX}筆，請用更精確的條件縮小範圍` : '';
  return flexMessage(`${label}（共 ${rows.length} 筆）${more}`, { type: 'carousel', contents: bubbles });
}

/** 這次新增：單筆記事 → 一張 Flex 卡片（bubble），跟 todoBubble 同一套風格與配色。
 *  記事沒有「核取方塊」這種待辦才有的勾選概念，版面比 todoBubble 單純：置頂徽章（有才顯示，
 *  沿用 fmtNoteLine 原本就在用的 📌 emoji，不另外做新的icon圖檔，部署時不用多上傳檔案）＋
 *  內容本文，footer 是「置頂／取消置頂」（兩種文字，但背後都是同一個 toggle 指令
 *  「置頂記事 #id」）跟「刪除」（沿用既有的二次確認流程，見 handlePostback 的 note_delreq）。
 *  圖示借用既有的 note_menu（置頂）／todo_delete（刪除），不新增圖檔資產。 */
function noteBubble(ctx, id, note) {
  const body = [];
  if (note.pinned) body.push({ type: 'text', text: '📌 已置頂', size: 'xs', weight: 'bold', color: BRAND_TEXT });
  body.push({ type: 'text', text: note.content || '(空白記事)', wrap: true, color: BRAND_TEXT, size: 'sm' });
  body.push({ type: 'text', text: `#${id}`, size: 'xxs', color: BRAND_SUBTLE });

  const footerButtons = [
    iconButtonBox(ctx, {
      slug: 'note_menu', text: note.pinned ? '取消置頂' : '置頂',
      action: { type: 'postback', label: note.pinned ? '取消置頂' : '置頂', data: JSON.stringify({ a: 'note_pin', id }), displayText: `置頂記事 #${id}` },
    }),
    iconButtonBox(ctx, {
      slug: 'todo_delete', text: '刪除',
      action: { type: 'postback', label: '刪除', data: JSON.stringify({ a: 'note_delreq', id }), displayText: `刪除記事 #${id}` },
    }),
  ];

  return {
    type: 'bubble', size: 'kilo',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: body },
    footer: { type: 'box', layout: 'horizontal', spacing: 'sm', paddingAll: '8px', contents: footerButtons },
  };
}

const NOTE_CAROUSEL_MAX = 10;

/** 這次新增：記事查詢結果 → Flex carousel，取代原本的純文字清單（跟 todoCarouselReply
 *  同一套做法）。rows 形狀是 [{id, note}]（listNotesWithIds 的回傳格式），跟待辦那邊
 *  [{id, t}] 故意保持對稱但欄位名稱沿用各自既有的慣例，不統一改名，降低既有程式碼的變動面。 */
function noteCarouselReply(ctx, rows, label) {
  if (rows.length === 0) return textReply(`${label}：目前沒有任何紀錄`);
  const shown = rows.slice(0, NOTE_CAROUSEL_MAX);
  const bubbles = shown.map((r) => noteBubble(ctx, r.id, r.note));
  const more = rows.length > NOTE_CAROUSEL_MAX ? `，僅顯示前${NOTE_CAROUSEL_MAX}筆，請用更精確的條件縮小範圍` : '';
  return flexMessage(`${label}（共 ${rows.length} 筆）${more}`, { type: 'carousel', contents: bubbles });
}

/** 待辦選單（核心進入點卡片）：五顆Icon按鈕，沿用SDA一致的視覺風格 */
// 這次改版：原本5顆按鈕（新增/查詢/今天該做的/已逾期/高優先）全部擠在同一層，
// 現在改成「紀錄／查詢／功能選單」3顆（參照使用者指定的另一個機器人的介面習慣），
// 「查詢」點下去再展開成下面 todoQueryMenuBubble 那張子選單卡片——原本5顆按鈕
// 的功能完全沒有被拿掉，只是「查詢待辦／今天該做的／已逾期／高優先」這4顆被
// 移到子選單裡，並且額外補上週報/月報/季報/年報/指定日期/AI洞察/返回。
function todoMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'todo_menu'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '時光筆記', weight: 'bold', size: 'lg', color: BRAND_TEXT },      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        // 用 postback + inputOption/fillInText（LINE 官方文件明確支援這個組合的動作類型）
        // 幫使用者把輸入框先打上「待辦 」再打開鍵盤，不用自己記格式；這顆按鈕本身的
        // postback data 刻意給一個 handlePostback 認不得、會安全忽略的值（不觸發任何動作），
        // 真正的新增動作是使用者自己把標題打完、按下送出之後才發生。
        row('todo_add', '紀錄', { type: 'postback', label: '紀錄', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '待辦 ' }),
        row('todo_query', '查詢', msgTextAction('查詢', '待辦查詢選單')),
        row('todo_menu', '功能選單', msgTextAction('功能選單', '時光筆記')),
      ],
    },
  };
}

/** 這次新增：待辦「查詢」子選單——原本待辦選單裡的4顆查詢類按鈕都搬進來，
 *  再加上週報/月報/季報/年報（沿用round1/round2已經做好、測過的指令）、
 *  指定日期查詢（跟「紀錄」一樣用fillInText預填，使用者自己補日期）、
 *  跟AI洞察（先放佔位，見 handleAiInsightCommand 的說明）。 */
function todoQueryMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'todo_query'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '待辦查詢', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_query', '全部', msgTextAction('全部待辦', '查詢待辦')),
        row('todo_due', '今日', msgTextAction('今日待辦', '今日待辦')),
        row('todo_due', '明日', msgTextAction('明日待辦', '明日待辦')),
        row('todo_query', '週報', msgTextAction('待辦週報', '待辦週報')),
        row('todo_query', '月報', msgTextAction('待辦月報', '待辦月報')),
        row('todo_query', '季報', msgTextAction('待辦季報', '待辦季報')),
        row('todo_query', '年報', msgTextAction('待辦年報', '待辦年報')),
        row('todo_priority', '指定日期', { type: 'postback', label: '指定日期', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '查詢待辦 ' }),
        row('todo_overdue', '已逾期', msgTextAction('已逾期待辦', '已逾期待辦')),
        row('todo_priority', '高優先', msgTextAction('高優先待辦', '高優先待辦')),
        row('todo_priority', '🤖 AI洞察', msgTextAction('AI洞察', 'AI洞察')),
        row('todo_menu', '返回', msgTextAction('返回', '待辦選單')),
      ],
    },
  };
}

// ---------------------------------------------------------------
// 下面4個是這次新增的選單（行事曆／記事本／倒數日期／日期計算機），
// 做法跟上面 todoMenuBubble 完全一樣的套路。幾個共同的設計決定：
//
// 1.「新增」「查詢」兩顆通用按鈕直接沿用 todo_add／todo_query 這兩個
//    圖示——按鈕上顯示的文字（iconButtonBox 的 text 參數）才是使用者
//    看到的字，跟圖示檔名完全無關，所以沿用舊圖示不會讓畫面看起來
//    「跑錯模組」。
// 2. 按鈕視覺上顯示的文字，可以跟實際送出的指令文字不一樣（action 的
//    text/label 才是真正送出去的指令）——例如「全部行程」按下去實際
//    送出的是「查詢行事曆」，這樣按鈕才不會因為指令本身比較長而太擠。
// 3. 記事本原本沒有「查詢記事」這個指令（跟其他3個模組都不一樣），
//    這次補在 handleNoteCommand 那邊一起加上，選單才有東西可查。
// 4. 行事曆的新增指令沒有固定字首（就是「YYYY-MM-DD HH:MM 標題」），
//    沒辦法比照待辦／記事／倒數日預填一個關鍵字，改預填「今天的日期」
//    當起點；日期計算機每種算法需要的格式都不同、也沒有「不用打字」
//    版本，所以5顆按鈕全部都是「預填今天日期的完整範例指令」，使用者
//    改掉日期數字就能用，不用自己記10種語法。
// ---------------------------------------------------------------

/** 行事曆選單——這次改版：比照待辦選單同一套「紀錄／查詢／功能選單」3顆
 *  按鈕；原本「本週行程／本月行程／全部行程」3顆查詢類按鈕搬進下面的
 *  eventQueryMenuBubble子選單，功能完全沒拿掉，只是換個地方按。 */
function eventMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  const today = nowTaipeiParts();
  const todayStr = fmtDate(today.y, today.m, today.d);
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'evt_menu'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '行事曆', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_add', '紀錄', { type: 'postback', label: '紀錄', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: `${todayStr} ` }),
        row('todo_query', '查詢', msgTextAction('查詢', '行事曆查詢選單')),
        row('evt_menu', '功能選單', msgTextAction('功能選單', '時光筆記')),
      ],
    },
  };
}

/** 這次新增：行事曆「查詢」子選單——全部／今日／明日／本週清單／本月清單
 *  （沿用原本就有、沒有被拿掉的「本週行程／本月行程」清單式查詢，跟週報/
 *  月報等統計式查詢分開標示，避免混淆）／週報／月報／季報／年報／指定
 *  日期／AI洞察／返回。 */
function eventQueryMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'todo_query'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '行事曆查詢', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_query', '全部', msgTextAction('全部行程', '查詢行事曆')),
        row('todo_due', '今日', msgTextAction('今日行程', '今日行程')),
        row('todo_due', '明日', msgTextAction('明日行程', '明日行程')),
        row('evt_week', '本週清單', msgTextAction('本週行程', '本週行程')),
        row('evt_month', '本月清單', msgTextAction('本月行程', '本月行程')),
        row('todo_query', '週報', msgTextAction('行事曆週報', '行事曆週報')),
        row('todo_query', '月報', msgTextAction('行事曆月報', '行事曆月報')),
        row('todo_query', '季報', msgTextAction('行事曆季報', '行事曆季報')),
        row('todo_query', '年報', msgTextAction('行事曆年報', '行事曆年報')),
        row('todo_priority', '指定日期', { type: 'postback', label: '指定日期', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '查詢行事曆 ' }),
        row('todo_priority', '🤖 AI洞察', msgTextAction('AI洞察', 'AI洞察')),
        row('evt_menu', '返回', msgTextAction('返回', '行事曆選單')),
      ],
    },
  };
}

/** 記事選單——這次改版：比照待辦選單同一套「紀錄／查詢／功能選單」3顆按鈕。 */
function noteMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'note_menu'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '記事本', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_add', '紀錄', { type: 'postback', label: '紀錄', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '記事 ' }),
        row('todo_query', '查詢', msgTextAction('查詢', '記事查詢選單')),
        row('note_menu', '功能選單', msgTextAction('功能選單', '時光筆記')),
      ],
    },
  };
}

/** 這次新增：記事「查詢」子選單——誠實的限制：記事沒有「明日記事」這個
 *  指令（記事只有建立時間，沒有明確的「目標日期」概念），所以這裡不比照
 *  其他3個模組放「明日」，不去發明一個不存在的指令。 */
function noteQueryMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'todo_query'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '記事查詢', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_query', '全部', msgTextAction('全部記事', '查詢記事')),
        row('todo_due', '今日', msgTextAction('今日記事', '今日記事')),
        row('todo_query', '週報', msgTextAction('記事週報', '記事週報')),
        row('todo_query', '月報', msgTextAction('記事月報', '記事月報')),
        row('todo_query', '季報', msgTextAction('記事季報', '記事季報')),
        row('todo_query', '年報', msgTextAction('記事年報', '記事年報')),
        row('todo_priority', '指定日期', { type: 'postback', label: '指定日期', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '查詢記事 ' }),
        row('todo_priority', '🤖 AI洞察', msgTextAction('AI洞察', 'AI洞察')),
        row('note_menu', '返回', msgTextAction('返回', '記事選單')),
      ],
    },
  };
}

/** 倒數日選單——這次改版：比照待辦選單同一套「紀錄／查詢／功能選單」3顆按鈕。 */
function countdownMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'cd_menu'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '倒數日期', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_add', '紀錄', { type: 'postback', label: '紀錄', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '倒數日 ' }),
        row('todo_query', '查詢', msgTextAction('查詢', '倒數日查詢選單')),
        row('cd_menu', '功能選單', msgTextAction('功能選單', '時光筆記')),
      ],
    },
  };
}

/** 這次新增：倒數日「查詢」子選單。 */
function countdownQueryMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'todo_query'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '倒數日查詢', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_query', '全部', msgTextAction('全部倒數日', '查詢倒數日')),
        row('todo_due', '今日', msgTextAction('今日倒數日', '今日倒數日')),
        row('todo_due', '明日', msgTextAction('明日倒數日', '明日倒數日')),
        row('todo_query', '週報', msgTextAction('倒數日週報', '倒數日週報')),
        row('todo_query', '月報', msgTextAction('倒數日月報', '倒數日月報')),
        row('todo_query', '季報', msgTextAction('倒數日季報', '倒數日季報')),
        row('todo_query', '年報', msgTextAction('倒數日年報', '倒數日年報')),
        row('todo_priority', '指定日期', { type: 'postback', label: '指定日期', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '查詢倒數日 ' }),
        row('todo_priority', '🤖 AI洞察', msgTextAction('AI洞察', 'AI洞察')),
        row('cd_menu', '返回', msgTextAction('返回', '倒數日選單')),
      ],
    },
  };
}

/** 日期計算選單——5顆按鈕都是「預填今天日期的完整範例指令」，不是關鍵字開頭 */
function datecalcMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  const today = nowTaipeiParts();
  const todayStr = fmtDate(today.y, today.m, today.d);
  const fill = (label, template) => ({ type: 'postback', label, data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: template });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'dc_menu'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '日期計算機', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('dc_until', '到期還有幾天', fill('到期還有幾天', `到 ${todayStr} 還有幾天`)),
        row('dc_range', '計算天數區間', fill('計算天數區間', `計算 ${todayStr} 到 ${todayStr} 中間幾天`)),
        row('dc_addsub', '日期加減', fill('日期加減', '今天加7天是幾號')),
        row('dc_weekday', '查星期幾', fill('查星期幾', `${todayStr} 星期幾`)),
        row('dc_age', '算年齡', fill('算年齡', `${todayStr} 出生，現在幾歲`)),
      ],
    },
  };
}

/** 抽籤題目卡片——比照待辦/記事既有的「footer兩顆按鈕」版式。「🎲 抽籤」「刪除」
 *  兩顆按鈕都帶 displayText，網頁版才能把按鈕點擊安全轉譯成等效的文字指令
 *  （見 timenote.html 的 wireAction 說明），跟 todoBubble／noteBubble 同一套做法。 */
function drawBubble(ctx, id, rec) {
  const body = [];
  body.push({ type: 'text', text: rec.title || '', weight: 'bold', size: 'md', color: BRAND_TEXT, wrap: true });
  body.push({ type: 'text', text: rec.type === 'who' ? '👥 誰來做' : '🗳️ 選一個', size: 'xs', color: BRAND_SUBTLE });
  if (rec.lastResult) {
    body.push({ type: 'text', text: `上次抽到：${rec.lastResult}`, size: 'sm', color: BRAND_TEXT, wrap: true });
  }
  body.push({ type: 'text', text: `#${id}`, size: 'xxs', color: BRAND_SUBTLE });

  const footerButtons = [
    iconButtonBox(ctx, {
      slug: 'draw_menu', text: '🎲 抽籤',
      action: { type: 'postback', label: '抽籤', data: JSON.stringify({ a: 'draw_pick', id }), displayText: `抽籤 #${id}` },
    }),
    iconButtonBox(ctx, {
      slug: 'todo_delete', text: '刪除',
      action: { type: 'postback', label: '刪除', data: JSON.stringify({ a: 'draw_delreq', id }), displayText: `刪除抽籤 #${id}` },
    }),
  ];

  return {
    type: 'bubble', size: 'kilo',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: body },
    footer: { type: 'box', layout: 'horizontal', spacing: 'sm', paddingAll: '8px', contents: footerButtons },
  };
}

const DRAW_CAROUSEL_MAX = 10;

function drawCarouselReply(ctx, rows, label) {
  if (rows.length === 0) return textReply(`${label}：目前沒有任何題目`);
  const shown = rows.slice(0, DRAW_CAROUSEL_MAX);
  const bubbles = shown.map((r) => drawBubble(ctx, r.id, r.draw));
  const more = rows.length > DRAW_CAROUSEL_MAX ? `，僅顯示前${DRAW_CAROUSEL_MAX}筆` : '';
  return flexMessage(`${label}（共 ${rows.length} 筆）${more}`, { type: 'carousel', contents: bubbles });
}

/** 抽籤選單——比照待辦選單同一套「紀錄／查詢／功能選單」3顆按鈕。「紀錄」預填
 *  「新增抽籤 」，使用者接著打題目名稱（兩人模式）或「標題 選項:A/B」（清單模式）。 */
function drawMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'image', url: iconUrl(ctx, 'draw_menu'), size: '22px', flex: 0, aspectMode: 'fit' },
        { type: 'text', text: '抽籤', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('draw_menu', '紀錄', { type: 'postback', label: '紀錄', data: JSON.stringify({ a: 'noop' }), inputOption: 'openKeyboard', fillInText: '新增抽籤 ' }),
        row('todo_query', '查詢', msgTextAction('查詢', '抽籤清單')),
        // 這次移除：原本這裡有「↩️ 功能選單」→送出「時光筆記」的第三顆按鈕。抽籤已經搬到
        // 主程式「生活工具」裡（不再是時光筆記的模組），時光筆記不是它的入口了，所以這顆
        // 按鈕拿掉；LINE版可以直接點「工具」圖文選單回去，網頁版生活工具頁有自己的「←」。
      ],
    },
  };
}

async function lineReply(replyToken, messages, env) {
  if (!messages || messages.length === 0) return;
  await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ replyToken, messages }),
  });
}

// ---------------------------------------------------------------
// LINE 簽章驗證
// ---------------------------------------------------------------

async function verifyLineSignature(rawBody, signatureHeader, channelSecret) {
  if (!signatureHeader) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(channelSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const computed = base64FromArrayBuffer(sigBuf);
  return timingSafeEqual(computed, signatureHeader);
}

function base64FromArrayBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------
// 這次新增：「時光筆記」5模組主選單——原本只有 SDA 那邊的 LINE webhook
// 路徑會攔截「時光筆記」這句話直接回卡片（calnote自己完全不認得這句話）。
// 網頁版「時光筆記」走的是 /api/calnote 橋接，不會被SDA攔截、是直接打進
// calnote，所以子選單裡「功能選單」這顆按鈕（送出「時光筆記」文字）如果
// calnote自己不認得，網頁版會顯示「我沒有看懂這個指令格式」。在這裡補上
// 同樣內容的選單，LINE那邊因為SDA會先攔截、實際上不會真的打到這裡，兩邊
// 都正確；圖示沿用各模組選單本來就有的 todo_menu/evt_menu/note_menu/
// cd_menu/dc_menu，不用新增圖檔。
// ---------------------------------------------------------------
const RE_TIMENOTE_MENU = /^時光筆記$/;
function timeNoteMainMenuBubble(ctx) {
  const row = (slug, text, action) => iconButtonBox(ctx, { slug, text, action });
  return {
    type: 'bubble', size: 'kilo',
    header: {
      type: 'box', layout: 'horizontal', spacing: 'sm', alignItems: 'center', paddingAll: '12px',
      contents: [
        { type: 'text', text: '⏰ 時光筆記', weight: 'bold', size: 'lg', color: BRAND_TEXT },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px',
      contents: [
        row('todo_menu', '待辦選單', msgTextAction('待辦選單', '待辦選單')),
        row('evt_menu', '行事曆選單', msgTextAction('行事曆選單', '行事曆選單')),
        row('note_menu', '記事選單', msgTextAction('記事選單', '記事選單')),
        row('cd_menu', '倒數日選單', msgTextAction('倒數日選單', '倒數日選單')),
        row('dc_menu', '日期計算選單', msgTextAction('日期計算選單', '日期計算選單')),
        // 這次移除：「抽籤選單」這一row。抽籤已經搬到主程式「生活工具」，不再是時光筆記
        // 的模組之一；抽籤本身的資料／指令邏輯（handleDrawCommand等）完全保留不動，只是
        // 不再從這張「時光筆記」主選單卡片進入。
      ],
    },
  };
}

// ---------------------------------------------------------------
// 這次新增：AI洞察——目前先佔位。真正要交叉分析待辦/行事曆/記事/倒數日
// 資料，需要呼叫 Claude API，這需要使用者自己申請並在 Cloudflare 設定好
// ANTHROPIC_API_KEY 這個環境變數才能啟用（帳號申請、金鑰、信用卡這些
// 都只能使用者自己做，無法代勞）。先把指令跟選單按鈕都接好、測過，回
// 清楚的「籌備中」訊息；等金鑰設定好之後，只需要把這個函式內部換成真正
// 呼叫API分析，不用再動選單或其他任何程式碼。 */
const RE_AI_INSIGHT = /^AI洞察$/;
function handleAiInsightCommand(text, ctx) {
  if (!RE_AI_INSIGHT.test(text)) return null;
  return textReply('🤖 AI洞察功能還在準備中：需要先設定好 Claude API 金鑰才能啟用真正的分析，準備好之後會再通知你！');
}

// ---------------------------------------------------------------
// 單一事件處理（text message / postback）—— 供 webhook 入口與測試共用
// ---------------------------------------------------------------

async function handleSingleEvent(event, env, origin) {
  const source = event.source || {};
  const scope = scopeFromSource(source);
  const userId = source.userId || null;
  const kv = env.CALNOTE_KV;
  const ctx = { kv, scope, userId, env, origin };

  if (event.type === 'message' && event.message?.type === 'text') {
    const raw = event.message.text || '';
    const cmdText = extractCommandText(raw, event, source, env);
    if (cmdText == null) return null; // 群組中未被 @機器人 → 保持靜默

    let reply = RE_TIMENOTE_MENU.test(cmdText) ? flexMessage('時光筆記選單', timeNoteMainMenuBubble(ctx)) : null; // 這次新增
    if (!reply) reply = handleAiInsightCommand(cmdText, ctx); // 這次新增（佔位版）
    if (!reply) reply = await handleEventCommand(cmdText, ctx);
    if (!reply) reply = await handleNoteCommand(cmdText, ctx);
    if (!reply) reply = await handleTodoCommand(cmdText, ctx);
    if (!reply) reply = await handleCountdownCommand(cmdText, ctx);
    if (!reply) reply = handleDateCalcCommand(cmdText, ctx); // 計算本身無狀態，不吃 kv/scope；ctx 只給「日期計算選單」組圖示網址跟預填今天日期用
    if (!reply) reply = await handleDrawCommand(cmdText, ctx); // 這次新增：抽籤
    return reply; // 沒有任何指令比對成功 → null，不回覆（避免群組洗版）
  }

  if (event.type === 'postback') {
    const data = event.postback?.data || '';
    return handlePostback(data, ctx);
  }

  return null;
}

// ---------------------------------------------------------------
// Worker 入口
// ---------------------------------------------------------------

// ---------------------------------------------------------------
// 這次新增：webList——給網頁版「待做清單」「重要筆記」兩個分頁專用的結構化資料。
// 跟下面文字指令那條路（handleSingleEvent）完全分開、互不影響：這條路回傳的不是
// LINE訊息格式（不是text/flex），是單純的原始欄位陣列，讓網頁端自己決定怎麼畫
// （今日必辦／有空再做分組、打勾狀態、置頂徽章…），不用反過來解析Flex卡片的
// 內部結構。LINE webhook那邊（下面 export default 的 fetch）完全不會走到這裡，
// 只有 SDA 轉送、而且明確帶了 webList 參數的請求才會進來。
// ---------------------------------------------------------------
async function buildWebCards(kind, ctx) {
  const { kv, scope } = ctx;
  if (kind === 'todo') {
    const rows = await listTodosWithIds(kv, scope);
    // 清單範圍：一般待辦「未完成才顯示」（完成後比照既有習慣從清單消失）；
    // 每日重複待辦則不管 status，永遠顯示（它是每天都要再看到的固定項目），
    // 當天是否已完成一律用 isDoneToday() 現算，不是看 status 本身。
    const open = rows.filter((r) => r.t.repeat === 'daily' || r.t.status !== '已完成');
    open.sort((a, b) => {
      // 每日重複的排在同一組最前面（固定錨點），其餘依期限早到晚（沒期限排最後），
      // 期限相同或都沒期限時依編號排序，確保結果穩定、每次重新整理順序都一樣。
      const aDaily = a.t.repeat === 'daily', bDaily = b.t.repeat === 'daily';
      if (aDaily !== bDaily) return aDaily ? -1 : 1;
      const aDue = a.t.dueAtMs == null ? Infinity : a.t.dueAtMs;
      const bDue = b.t.dueAtMs == null ? Infinity : b.t.dueAtMs;
      if (aDue !== bDue) return aDue - bDue;
      return Number(a.id) - Number(b.id);
    });
    // 分組（今日必辦／有空再做）交給網頁端依 priority==='高' 來分，這裡只給原始欄位，
    // 不在後端先分組，避免未來分組規則要調整時，網頁、LINE兩邊的邏輯各存一份、容易兜不攏。
    return open.map((r) => ({
      id: r.id,
      title: r.t.title || '',
      priority: r.t.priority || '',
      repeat: r.t.repeat || '',
      done: isDoneToday(r.t),
      dueAtMs: r.t.dueAtMs,
      hasDueTime: !!r.t.hasDueTime,
      assignee: r.t.assignee || '',
    }));
  }
  if (kind === 'note') {
    const rows = await listNotesWithIds(kv, scope);
    rows.sort((a, b) => {
      if (a.note.pinned !== b.note.pinned) return a.note.pinned ? -1 : 1;
      return (b.note.updatedAt || '').localeCompare(a.note.updatedAt || '');
    });
    return rows.map((r) => ({
      id: r.id,
      pinned: !!r.note.pinned,
      content: r.note.content || '',
      updatedAt: r.note.updatedAt || '',
    }));
  }
  // 這次新增：給網頁版「倒數日」分頁用的結構化卡片資料。跟待辦／記事一樣，不在後端
  // 決定「哪一筆要放大當主顯示」——只給依「最接近」排序好的陣列，網頁端自己決定
  // 要不要把第一筆額外放大顯示（這裡的排序本身就是『自動挑最近一筆』這個決定的
  // 實際實作，網頁端不用也不應該再重新排序一次）。
  if (kind === 'countdown') {
    const rows = await listCountdownsWithIds(kv, scope);
    const todayP = nowTaipeiParts();
    const withTarget = rows.map((r) => ({ ...r, targetMs: effectiveCountdownTargetMs(r.cd, todayP) }));
    withTarget.sort((a, b) => a.targetMs - b.targetMs);
    return withTarget.map((r) => {
      const { days, direction } = cdDaysInfo(r.cd, todayP);
      const base = {
        id: r.id,
        title: r.cd.title || '',
        calendarType: r.cd.calendarType === 'lunar' ? 'lunar' : 'solar',
        repeatYearly: !!r.cd.repeatYearly,
        repeatWeekly: !!r.cd.repeatWeekly,
        // 這次新增：每日／每月重複，跟每週重複是同一類布林欄位。
        repeatDaily: !!r.cd.repeatDaily,
        repeatMonthly: !!r.cd.repeatMonthly,
        // 這次新增：quarterLabel（1~4或null）純粹是「每季重複」的分類標籤，原樣透傳給網頁端
        // 顯示用，不影響上面已經算好的 days／direction／targetMs（這幾個不管有沒有quarterLabel
        // 都是用同一套「每年重複」的日期運算，quarterLabel 不參與計算）。
        quarterLabel: r.cd.quarterLabel || null,
        days, direction, targetMs: r.targetMs,
        linkKind: r.cd.linkKind || '', linkId: r.cd.linkId || null,
      };
      if (r.cd.repeatMonthly) {
        // 這次新增：每月重複只需要「每個月的第幾天」，不需要年/月（跟每週重複只需要weekday同理）。
        base.monthDay = r.cd.d;
      } else if (r.cd.repeatWeekly) {
        base.weekday = dowOfYmd(r.cd.y, r.cd.m, r.cd.d);
      } else if (r.cd.calendarType === 'lunar') {
        base.lunarM = r.cd.lunarM;
        base.lunarD = r.cd.lunarD;
        base.lunarLeap = !!r.cd.lunarLeap;
        // 這次新增：選填的參考年份（例如出生年），純粹顯示用，原樣透傳，沒有就是 null。
        base.lunarRefYear = r.cd.lunarRefYear || null;
        // 這次新增：上面排序/天數都已經算出「下一次落在哪個農曆年」，這裡用同一顆
        // targetMs 反查對應的農曆年份，給網頁端顯示「丁未(2027)」這種干支+西元年格式用，
        // 不需要網頁端自己重新實作一次農曆換算。
        const targetLunar = solarToLunar(
          msToTaipeiParts(r.targetMs).y, msToTaipeiParts(r.targetMs).m, msToTaipeiParts(r.targetMs).d
        );
        if (targetLunar) {
          base.lunarYearNum = targetLunar.year;
          base.lunarYearGanzhi = fmtGanzhiYear(targetLunar.year);
        }
      } else {
        base.y = r.cd.y; base.m = r.cd.m; base.d = r.cd.d;
      }
      return base;
    });
  }
  // 這次新增：給網頁版「行事曆」分頁用的結構化卡片資料。
  // 跟待辦一樣，已標記完成（status==='已完成'）的從清單消失。
  // 日期範圍刻意用「那一天」（忽略時分）跟「今天」比較，不是比對精確的當下時刻——這樣
  // 「今天9點的會議」就算現在已經是下午3點，當天都還是會留在清單上（方便事後補點
  // 「完成」），只有日期真的跨過午夜之後才會從這個畫面消失；跟既有「行事曆」空白查詢指令
  // （RE_EVT_QUERY_BARE，所有未來行程，精確比對當下時刻）是刻意不同的兩套範圍，各自適合
  // 不同情境，不是疏忽。
  if (kind === 'event') {
    const rows = await listEventsWithIds(kv, scope);
    const todayP = nowTaipeiParts();
    const todayMs = taipeiPartsToMs(todayP.y, todayP.m, todayP.d, 0, 0);
    const withDay = rows.map((r) => {
      let targetDayMs = null;
      if (r.ev.startAtMs != null) {
        const p = msToTaipeiParts(r.ev.startAtMs);
        targetDayMs = taipeiPartsToMs(p.y, p.m, p.d, 0, 0);
      }
      return { ...r, targetDayMs };
    });
    const open = withDay.filter((r) => r.ev.status !== '已完成' && (r.targetDayMs == null || r.targetDayMs >= todayMs));
    open.sort((a, b) => (a.ev.startAtMs ?? Infinity) - (b.ev.startAtMs ?? Infinity));
    return open.map((r) => ({
      id: r.id,
      title: r.ev.title || '',
      status: r.ev.status || '',
      startAtMs: r.ev.startAtMs,
      location: r.ev.location || '',
      note: r.ev.note || '',
      urgent: !!r.ev.urgent,
      // 跟「那一天」距離今天幾天（忽略時分），篩選範圍已經排除「那一天」在今天之前的情況，
      // 所以這裡一定 >=0（0代表就是今天）；沒設定時間（理論上不會發生，RE_EVT_CREATE
      // 強制要求時間，這裡只是防禦寫法）就給 null。
      days: r.targetDayMs == null ? null : Math.round((r.targetDayMs - todayMs) / 86400000),
    }));
  }
  // 這次新增：給網頁版「抽籤」分頁用的結構化卡片資料。跟其他4個分頁不同的是，這個
  // scope 如果從來沒有任何抽籤題目，會先自動補上10個常用的預設題目（ensureDrawPresets），
  // 所以網頁版第一次打開「抽籤」分頁時就看得到截圖那種「誰來做／選一個」兩組題目，
  // 不會是空的——跟 LINE 那邊（handleDrawCommand 也會呼叫同一個函式）看到的是同一份資料。
  // 「誰來做」類型題目的實際選項（options）是「目前共用兩人稱呼」現算出來的，不是存在
  // 題目本身，所以這裡額外查一次 getDrawNames 填進每一筆回傳資料。
  if (kind === 'draw') {
    await ensureDrawPresets(kv, scope);
    const rows = await listDrawsWithIds(kv, scope);
    const names = await getDrawNames(kv, scope);
    rows.sort((a, b) => {
      if (a.draw.type !== b.draw.type) return a.draw.type === 'who' ? -1 : 1;
      return Number(a.id) - Number(b.id);
    });
    return rows.map((r) => ({
      id: r.id,
      type: r.draw.type,
      title: r.draw.title || '',
      options: r.draw.type === 'pick' ? (r.draw.options || []) : [names.a, names.b],
      lastResult: r.draw.lastResult || '',
      lastDrawnAt: r.draw.lastDrawnAt || '',
    }));
  }
  return [];
}

// ---------------------------------------------------------------
// 內部派送端點（V2 新增）：給「日常小秘書」(SDA) 的 _worker.js 用同一個
// LINE 官方帳號轉送過來——使用者改成只加一個LINE好友，不用另外加 calnote
// 這個機器人。SDA 那邊轉送來的請求不帶 LINE 簽章（因為不是 LINE 直接送
// 來的），改成比對共用密鑰 env.CALNOTE_INTERNAL_SECRET。
//
// 刻意不改動、不刪除下面既有的 LINE webhook 分支：如果之後想改回獨立
// LINE帳號，原本的路直接還能用，不用重寫。
// ---------------------------------------------------------------
async function handleInternalDispatch(request, env) {
  const secret = env.CALNOTE_INTERNAL_SECRET;
  if (!secret || request.headers.get('x-internal-secret') !== secret) {
    return new Response('unauthorized', { status: 401 });
  }
  let body;
  try { body = JSON.parse(await request.text()); } catch { return new Response('bad request', { status: 400 }); }
  const text = body && body.text;
  const source = body && body.source;
  // 這次新增：postback——網頁版「刪除」二次確認用。刪除指令一律先回傳LINE confirm
  // template（鐵律，安全考量），使用者點「確認刪除」/「取消」在真正的LINE對話裡
  // 其實是送出一個postback事件（data帶著{a,t}token），不是文字訊息。網頁版要做到
  // 同一套二次確認，就需要能送出postback形狀的事件，不能只送text——這裡讓body.postback
  // （送 postback.data 那段 JSON 字串）跟 text／webList 並列成第三種輸入形狀，直接
  // 餵給下面跟真正LINE postback事件完全相同的 handleSingleEvent 路徑（type:'postback'），
  // 共用同一套 pending-token＋requesterId比對的安全檢查，不是另外開一條較寬鬆的後門。
  const postback = body && body.postback;
  // 這次新增：webList 白名單加上 'draw'（給網頁版「抽籤」分頁用）。
  const WEB_LIST_KINDS = { todo: 'todo_cards', note: 'note_cards', countdown: 'countdown_cards', event: 'event_cards', draw: 'draw_cards' };
  const webList = body && Object.prototype.hasOwnProperty.call(WEB_LIST_KINDS, body.webList) ? body.webList : '';
  if (!source || !source.type || (!text && !webList && !postback)) {
    return new Response(JSON.stringify({ handled: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (webList) {
    try {
      const scope = scopeFromSource(source);
      const items = await buildWebCards(webList, { kv: env.CALNOTE_KV, scope });
      // 這次新增：'draw' 這個kind額外帶一個 meta 欄位（目前「誰來做」類型共用的兩人
      // 稱呼），讓網頁端在抽籤分頁上可以顯示/修改這組稱呼——即使 items 是空的（例如
      // 使用者把10個預設題目都刪光了）也查得到目前的稱呼設定。其他4個kind完全不受
      // 影響：meta 是 undefined，JSON.stringify 會直接省略這個欄位，跟沒加之前一樣。
      const meta = webList === 'draw' ? { names: await getDrawNames(env.CALNOTE_KV, scope) } : undefined;
      return new Response(JSON.stringify({ handled: true, kind: WEB_LIST_KINDS[webList], items, meta }), { status: 200, headers: { 'content-type': 'application/json' } });
    } catch (err) {
      console.error('webList 處理失敗', err);
      return new Response(JSON.stringify({ handled: false, error: 'internal error' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  }
  const event = postback
    ? { type: 'postback', postback: { data: postback }, source }
    : { type: 'message', message: { type: 'text', text, mention: body.mention }, source };
  // origin 用「這支 Worker 自己被打進來的網址」算出來（SDA 轉送時，打的也是
  // 這支 calnote Worker 的 /internal/dispatch，不是 SDA 自己的網址），待辦清單
  // 卡片裡的圖示網址才能正確組出來，不用另外寫死網域。
  const origin = new URL(request.url).origin;
  let reply = null;
  try {
    reply = await handleSingleEvent(event, env, origin);
  } catch (err) {
    console.error('internal dispatch 處理失敗', err);
    return new Response(JSON.stringify({ handled: false, error: 'internal error' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (!reply) {
    return new Response(JSON.stringify({ handled: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({ handled: true, reply }), { status: 200, headers: { 'content-type': 'application/json' } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/internal/dispatch') {
      return handleInternalDispatch(request, env);
    }

    if (request.method !== 'POST') {
      return new Response('行事曆／記事本系統 Webhook（獨立新專案，Phase 1）', { status: 200 });
    }

    const rawBody = await request.text();
    const signature = request.headers.get('x-line-signature');
    const ok = await verifyLineSignature(rawBody, signature, env.LINE_CHANNEL_SECRET);
    if (!ok) {
      return new Response('signature validation failed', { status: 401 });
    }

    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('bad request', { status: 400 }); }

    const events = payload.events || [];
    for (const event of events) {
      try {
        const reply = await handleSingleEvent(event, env, url.origin);
        if (reply && event.replyToken) {
          await lineReply(event.replyToken, reply, env);
        }
      } catch (err) {
        // 單一事件處理失敗不應影響其他事件；記錄後繼續
        console.error('事件處理失敗', err);
      }
    }

    return new Response('OK', { status: 200 });
  },
};

// ---------------------------------------------------------------
// 測試用匯出（正式運作不受影響，純粹方便 Node 測試直接呼叫內部函式）
// ---------------------------------------------------------------
export const __TEST__ = {
  nowTaipeiParts, msToTaipeiParts, taipeiPartsToMs, fmtTaipei, nowIsoTaipei,
  thisWeekRangeMs, thisMonthRangeMs, monthRangeMs,
  nextId, getRecord, putRecord, deleteRecord, listRecords, listEventsWithIds,
  scopeFromSource, isGroupish, extractCommandText,
  handleEventCommand, handleNoteCommand, handlePostback, requestDeleteConfirm,
  handleSingleEvent, verifyLineSignature, splitTitleStatus,
  // 待辦清單／倒數日期／日期計算機（calnote+App 合併後新增的三個模組）
  handleTodoCommand, handleCountdownCommand, handleDateCalcCommand,
  parseTodoRest, fmtTodoLine, listTodosWithIds, convertTodoToEvent,
  cdDaysInfo, fmtCountdownLine, listCountdownsWithIds,
  daysInMonth, addMonthsClamped, weekdayCharToDow, dowToWeekdayLabel,
  replyDateAdd, replyNextWeekday, mondayOfThisWeekMs,
  // 內部派送端點（給 SDA 轉送用）
  handleInternalDispatch,
  // 待辦清單 LINE 核心畫面（Flex Message／Icon化介面）
  iconUrl, todoBubble, todoMenuBubble, todoCarouselReply, todoResultReply, flexMessage,
  // 行事曆／記事本／倒數日期／日期計算機 這4個新增的選單卡片，以及補上的「查詢記事」
  eventMenuBubble, noteMenuBubble, countdownMenuBubble, datecalcMenuBubble,
  queryNotes, listNotesWithIds,
  // 這次新增：今日/明日/指定日期/週報/月報/季報（4模組共用的時間範圍工具＋各模組統計函式）
  todayRangeMs, tomorrowRangeMs, dayRangeMs, thisQuarterRangeMs, quarterRangeMs,
  parseIsoTaipeiMs, msInRange,
  eventDigest, todoDigest, noteDigest, countdownDigest,
  queryNotesByRange, queryCountdownsByTargetRange, effectiveCountdownTargetMs,
  // 這次再新增：年報（4模組共用的「今年」時間範圍工具，沿用既有的 digest 函式）
  thisYearRangeMs,
  // 這次新增：網頁版「待做清單」「重要筆記」兩個分頁要用的「每日重複」＋結構化卡片資料
  isDoneToday, buildWebCards, noteBubble, noteCarouselReply,
  // 這次新增：農曆⇄國曆換算＋倒數日的農曆／每週重複支援
  // （handleCountdownCommand／cdDaysInfo／listCountdownsWithIds 上面已經匯出過，不重複列）
  lunarToSolar, solarToLunar, lunarLeapMonthOf, lunarYearDays,
  fmtGanzhiYear, fmtLunarMonth, fmtLunarDay, dowOfYmd, nextWeekdayMs, newCountdownSkeleton,
  // 這次新增：倒數日的每日／每月／每季重複
  nextMonthlyMs,
  // 這次新增：抽籤（Draw）模組——題目CRUD、抽籤動作、兩人稱呼設定、預設題目、LINE選單/卡片
  handleDrawCommand, drawFromTemplate, updateDrawField, queryDraws,
  listDrawsWithIds, findDrawIdByTitle, splitDrawOptions, newDrawSkeleton, fmtDrawLine,
  getDrawNames, setDrawNames, ensureDrawPresets, DRAW_PRESETS,
  drawBubble, drawCarouselReply, drawMenuBubble,
};
