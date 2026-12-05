// KPIダッシュボード API（AWS Lambda / Node.js 20）
// 構成：Lambda（関数URL）＋ S3（保存先）
//
// 環境変数：
//   BUCKET       … データを保存するS3バケット名
//   READ_TOKEN   … 読み取り用の合言葉（Claude・Notion・同僚に渡す）
//   WRITE_TOKEN  … 書き込み用の合言葉（ダッシュボードにだけ入れる）
//   JAWS_API_KEY … ジョーズくん外部APIの鍵（jaws_〜）。このLambdaだけが持つ
//   JAWS_API_URL … ジョーズくん外部APIのURL（既定 https://app.levela.co.jp/advances-course-task/api/external/v1/dashboard）
//   IG_API_KEY   … 生徒インスタAPI（levela 読み取りAPI・internalスコープ）の鍵。このLambdaだけが持つ
//   IG_API_URL   … 生徒インスタAPIのURL（既定 https://e53s7f7nwd.execute-api.ap-northeast-1.amazonaws.com）
//
// ジョーズくん：1時間ごと（EventBridge）に取りに行き、S3の jaws/latest.json に保存する。
//   読み取りは管理者だけ：POST {URL} 本文 {"token":WRITE_TOKEN,"action":"jaws"[,"mgId":"…"]}
//
// 生徒インスタAPI：1日2回（EventBridge・日本時間9時と21時）に /students を全件取り、S3の ig/latest.json に保存する。
//   生徒の氏名・クラスが入るため、読み取りは管理者だけ：POST {URL} 本文 {"auth":WRITE_TOKEN,"action":"ig"[,"refresh":true]}
//   合言葉を token ではなく auth で受け取るのは、この機能が無い古いLambdaに同じ本文が届いても403で断られ、
//   「書き込み」と誤解されて latest.json を空で上書きされないようにするため
//   READ_TOKEN（GET）では読めない。
//
// 書き込み：POST {URL}  本文 {"token":WRITE_TOKEN,"data":{...}}  ← ダッシュボードが自動で送る
// 読み取り：GET  {URL}?token=READ_TOKEN&type=summary|cohort|students|coaching|program|monthly|all[&ym=2026/10][&date=2026-10-16]

import { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';

const s3 = new S3Client({});
const B = process.env.BUCKET;
const LATEST = 'latest.json';
const HIST = 'history/';

const res = (code, obj) => ({
  statusCode: code,
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify(obj)
});

async function getJson(key) {
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: B, Key: key }));
    return JSON.parse(await r.Body.transformToString());
  } catch (e) { return null; }
}
async function putJson(key, obj) {
  await s3.send(new PutObjectCommand({ Bucket: B, Key: key, Body: JSON.stringify(obj), ContentType: 'application/json' }));
}
async function history() {
  const r = await s3.send(new ListObjectsV2Command({ Bucket: B, Prefix: HIST }));
  return (r.Contents || []).map(o => o.Key.replace(HIST, '').replace('.json', '')).sort().reverse().slice(0, 30);
}

const JAWS_LATEST = 'jaws/latest.json';
const JAWS_HIST = 'jaws/history/';
const JAWS_URL = process.env.JAWS_API_URL || 'https://app.levela.co.jp/advances-course-task/api/external/v1/dashboard';

// ジョーズくんからデータを取ってS3に保存（定期実行・手動実行の両方で使う）
async function fetchJaws() {
  if (!process.env.JAWS_API_KEY) return { ok: false, error: 'JAWS_API_KEY が未設定です' };
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 90000);
  try {
    const r = await fetch(JAWS_URL, { headers: { Authorization: 'Bearer ' + process.env.JAWS_API_KEY, Accept: 'application/json' }, signal: ctl.signal });
    const text = await r.text();
    if (!r.ok) return { ok: false, status: r.status, error: 'ジョーズくんAPIのエラー', detail: text.slice(0, 300) };
    const data = JSON.parse(text);
    const saved = { fetchedAt: new Date().toISOString(), data };
    const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 13).replace('T', '_'); // 日本時間の日付_時
    await putJson(JAWS_LATEST, saved);
    await putJson(JAWS_HIST + day + '.json', saved);
    return { ok: true, fetchedAt: saved.fetchedAt };
  } catch (e) { return { ok: false, error: e.name === 'AbortError' ? 'ジョーズくんAPIが90秒以内に返りませんでした' : String(e.message || e) }; }
  finally { clearTimeout(t); }
}

const IG_LATEST = 'ig/latest.json';
const IG_HIST = 'ig/history/';
const IG_URL = (process.env.IG_API_URL || 'https://e53s7f7nwd.execute-api.ap-northeast-1.amazonaws.com').replace(/\/+$/, '');
// ダッシュボードで使う項目だけ残す（student_key などは保存しない）
const IG_KEEP = ['account_id', 'username', 'student_id', 'student_name', 'class_name', 'genre', 'fetch_status', 'consecutive_not_found', 'last_success_at',
  'followers_count', 'media_count', 'posted_on_date', 'latest_media_at', 'growth_7d', 'growth_28d'];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 1ページ取る。429と5xx・通信エラーは 1→2→4→8秒 待って最大5回まで（APIの決まりどおり）。400/401/403/404 は再試行しない
async function igGet(path) {
  for (let i = 0; ; i++) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await fetch(IG_URL + path, { headers: { Authorization: 'Bearer ' + process.env.IG_API_KEY, Accept: 'application/json' }, signal: ctl.signal });
      if (r.ok) return await r.json();
      if (!(r.status === 429 || r.status >= 500) || i >= 4) {
        const text = await r.text();
        throw Object.assign(new Error('生徒インスタAPIのエラー（' + r.status + '）'), { status: r.status, detail: text.slice(0, 300) });
      }
    } catch (e) { if (e.status || i >= 4) throw e; }
    finally { clearTimeout(t); }
    await sleep(1000 * 2 ** i);
  }
}

// 生徒インスタAPIから全生徒を取ってS3に保存（定期実行・手動実行の両方で使う）。途中で失敗したら保存しない
async function fetchIg() {
  if (!process.env.IG_API_KEY) return { ok: false, error: 'IG_API_KEY が未設定です' };
  try {
    const rows = []; let cursor = null, date = null;
    for (let page = 0; page < 20; page++) {
      const j = await igGet('/students?limit=2000' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      date = date || j.date || null;
      for (const r of j.data || []) { const o = {}; for (const k of IG_KEEP) o[k] = r[k] ?? null; rows.push(o); }
      cursor = j.nextCursor; if (!cursor) break;
    }
    if (!rows.length) return { ok: false, error: '生徒インスタAPIから1件も返りませんでした' };
    const saved = { fetchedAt: new Date().toISOString(), date, count: rows.length, rows };
    await putJson(IG_LATEST, saved);
    if (date) await putJson(IG_HIST + date + '.json', saved);
    return { ok: true, fetchedAt: saved.fetchedAt, date, count: rows.length };
  } catch (e) { return { ok: false, status: e.status || null, error: String(e.message || e), detail: e.detail || null }; }
}

// mgId で担当生徒に絞る（生徒の配列を探して mgId が一致するものだけ残す）
function filterByMg(d, mgId) {
  if (!mgId || !d) return d;
  const pickMg = x => String((x && (x.mgId ?? x.mg_id ?? (x.mg && x.mg.id))) ?? '') === String(mgId);
  const out = Array.isArray(d) ? d.filter(pickMg) : { ...d };
  if (!Array.isArray(d)) for (const k of Object.keys(out)) {
    if (Array.isArray(out[k]) && out[k].some(x => x && typeof x === 'object' && ('mgId' in x || 'mg_id' in x))) out[k] = out[k].filter(pickMg);
    if (/^mgs?$/i.test(k) && Array.isArray(out[k])) out[k] = out[k].filter(x => String(x.id ?? x.mgId) === String(mgId));
  }
  return out;
}

export const handler = async (event) => {
  // 定期実行（EventBridge）：生徒インスタAPI
  if (event && event.ig === 'refresh') {
    const r = await fetchIg(); console.log('[ig]', JSON.stringify(r)); return r;
  }
  // 定期実行（EventBridge）
  if (event && (event.source === 'aws.events' || event['detail-type'] === 'Scheduled Event' || event.jaws === 'refresh')) {
    const r = await fetchJaws(); console.log('[jaws]', JSON.stringify(r)); return r;
  }
  const method = event.requestContext?.http?.method || event.httpMethod || 'GET';

  if (method === 'POST') {
    let body;
    try {
      const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
      body = JSON.parse(raw);
    } catch (e) { return res(400, { error: 'JSONが読めません' }); }
    if (body && body.action === 'ig' && body.auth && !body.token) body.token = body.auth;
    if (!body || body.token !== process.env.WRITE_TOKEN) return res(403, { error: '書き込みの合言葉が違います' });
    // ジョーズくんのデータ（管理者だけ）
    if (body.action === 'jaws') {
      let J = await getJson(JAWS_LATEST);
      if (!J || body.refresh) { const r = await fetchJaws(); if (!r.ok && !J) return res(502, r); J = await getJson(JAWS_LATEST); }
      return res(200, { fetchedAt: J.fetchedAt, data: filterByMg(J.data, body.mgId) });
    }
    // 生徒インスタAPIのデータ（管理者だけ）
    if (body.action === 'ig') {
      let G = await getJson(IG_LATEST);
      if (!G || body.refresh) { const r = await fetchIg(); if (!r.ok && !G) return res(502, r); G = (await getJson(IG_LATEST)) || G; }
      return res(200, G);
    }
    const data = body.data || {};
    data.updatedAt = new Date().toISOString();
    const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 日本時間の日付
    await putJson(LATEST, data);
    await putJson(HIST + day + '.json', data);
    return res(200, { ok: true, updatedAt: data.updatedAt });
  }

  const q = event.queryStringParameters || {};
  if (q.token !== process.env.READ_TOKEN) return res(403, { error: '読み取りの合言葉が違います' });
  const D = await getJson(q.date ? HIST + q.date + '.json' : LATEST);
  if (!D) return res(404, { error: 'まだデータがありません。ダッシュボードを一度開いてください。' });
  const pick = () => (D.cohorts || []).find(c => c.ym === q.ym);

  // 営業時の商談分析（Levela 営業分析APIを中継。キーはこのLambdaだけが持つ）
  if (q.type === 'sales') {
    if (!process.env.SALES_API_KEY) return res(503, { error: 'SALES_API_KEY が未設定です' });
    const name = String(q.name || '').replace(/[\s　]/g, '');
    if (!name) return res(400, { error: 'name=生徒名 を指定してください' });
    const sql = "WITH latest AS (SELECT DISTINCT ON (recording_id) recording_id, summary, issues_heard, proposal, hearing_details, root_cause, closing_result FROM analysis_results ORDER BY recording_id, created_at DESC NULLS LAST, id DESC) " +
      "SELECT r.customer_name, r.start_time, r.assignee, r.result_status, r.cancel_status, a.summary, a.issues_heard, a.proposal, a.hearing_details, a.root_cause, a.closing_result " +
      "FROM recordings_cache r LEFT JOIN latest a ON a.recording_id = r.id " +
      "WHERE replace(replace(coalesce(r.customer_name,''),' ',''),'　','') LIKE %s ORDER BY r.start_time DESC LIMIT 5";
    try {
      const up = await fetch('https://app.levela.co.jp/api-dashboard/gw/sales/api/data/query', {
        method: 'POST',
        headers: { 'X-API-Key': process.env.SALES_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql, params: ['%' + name + '%'], limit: 5 })
      });
      const j = await up.json();
      if (!up.ok) return res(up.status, { error: '営業分析APIのエラー', detail: j.error || j.detail || null });
      return res(200, { name, recordings: j.rows || [] });
    } catch (e) { return res(502, { error: '営業分析APIに接続できません' }); }
  }

  switch (q.type || 'index') {
    case 'index':
      return res(200, { updatedAt: D.updatedAt, cohorts: (D.cohorts || []).map(c => c.ym), types: ['summary', 'cohort', 'students', 'coaching', 'program', 'programs', 'monthly', 'all'], history: await history() });
    case 'summary': return res(200, { updatedAt: D.updatedAt, quarter: D.quarter, cohorts: D.summary || [] });
    case 'cohort': { const c = pick(); return c ? res(200, c) : res(404, { error: 'ym=2026/10 のように卒業月を指定してください' }); }
    case 'students': { const c = pick(); return c ? res(200, { ym: c.ym, updatedAt: D.updatedAt, students: c.allStudents || c.students || [] }) : res(404, { error: 'ym を指定してください' }); }
    case 'programs': return res(200, { updatedAt: D.updatedAt, rows: D.programRows || [] });
    case 'coaching': return res(200, { updatedAt: D.updatedAt, months: D.coaching || [] });
    case 'program': return res(200, { updatedAt: D.updatedAt, program: D.program || null });
    case 'monthly': return res(200, { updatedAt: D.updatedAt, monthly: D.monthly || null });
    case 'all': return res(200, D);
    default: return res(400, { error: 'type が不明です' });
  }
};
