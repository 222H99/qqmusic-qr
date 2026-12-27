/**
 * cxxi · QQ 音乐扫码登录服务（零依赖，只用 Node 内置模块）
 * 启动：node server.js        默认端口 3300（可用 PORT 改）
 * 作用：手机 QQ 扫码 → 服务端拿到并保存 Cookie → 前端读歌单/拿播放地址
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3300;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
// 登录态存哪：云平台（Railway/Render）挂卷后把 DATA_DIR 指到卷目录，重启不丢
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { }
const DATA_FILE = path.join(DATA_DIR, 'login.json');

/* ---------------- cookie jar ---------------- */
function jar() { return new Map(); }
function jarGet(j, n) { return j.get(n) || ''; }
function jarStr(j) { return Array.from(j.entries()).map(function (e) { return e[0] + '=' + e[1]; }).join('; '); }
function absorb(j, res) {
  const sc = res.headers['set-cookie'] || [];
  sc.forEach(function (line) {
    const p = String(line).split(';')[0];
    const i = p.indexOf('=');
    if (i > 0) {
      const n = p.slice(0, i).trim(), v = p.slice(i + 1).trim();
      if (n && v && v !== 'deleted') j.set(n, v);
    }
  });
}

/* ---------------- http helpers ---------------- */
function request(url, opt) {
  opt = opt || {};
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    const headers = Object.assign({ 'User-Agent': UA, 'Accept': '*/*' }, opt.headers || {});
    if (opt.jar && opt.jar.size) headers.Cookie = jarStr(opt.jar);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: opt.method || 'GET', headers: headers }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        if (opt.jar) absorb(opt.jar, res);
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buf: buf, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.setTimeout(opt.timeout || 15000, function () { req.destroy(new Error('请求超时')); });
    if (opt.body) req.write(opt.body);
    req.end();
  });
}
async function follow(url, opt) {
  let cur = url, hops = 0;
  while (hops++ < 8) {
    const r = await request(cur, opt);
    const loc = r.headers.location;
    if (r.status >= 300 && r.status < 400 && loc) { cur = new URL(loc, cur).href; continue; }
    return r;
  }
  throw new Error('跳转过多');
}
function parseLoose(text) {
  let t = String(text || '').trim();
  if (t[0] === '{' || t[0] === '[') { try { return JSON.parse(t); } catch (e) { return null; } }
  const i = t.indexOf('('), j = t.lastIndexOf(')');
  if (i >= 0 && j > i) { try { return JSON.parse(t.slice(i + 1, j)); } catch (e) { return null; } }
  return null;
}

/* ---------------- 无状态设计 ----------------
 * 服务端不保存任何人的 QQ 登录态：扫码成功后把 cookie 一次性交回发起扫码的浏览器，
 * 由那个浏览器自己保存，之后每次请求用请求头 X-QQ-Cookie 带上来
 * （旧版 ?cookieStr= 仍兼容，但不建议，会留在访问日志里）。
 * 这样公开站点也不会串号，服务重启也不用重扫。
 */
function jarFromStr(str) {
  const j = jar();
  String(str || '').split(';').forEach(function (p) {
    const i = p.indexOf('=');
    if (i > 0) { const n = p.slice(0, i).trim(), v = p.slice(i + 1).trim(); if (n && v) j.set(n, v); }
  });
  return j;
}
function sessionJar(q) {
  if (q && q.cookieStr) return jarFromStr(q.cookieStr);
  return null;
}
function syncJar() { /* 无状态：不落盘 */ }
function uinOf(j) {
  const raw = jarGet(j, 'uin') || jarGet(j, 'qm_uin') || jarGet(j, 'p_uin') || '';
  return String(raw).replace(/\D/g, '').replace(/^0+/, '');
}

/* ---------------- 扫码 ---------------- */
const qrSessions = new Map();
function h33(s) { let h = 0; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) & 0x7fffffff; return h; }

async function qrNew() {
  const j = jar();
  const xurl = 'https://xui.ptlogin2.qq.com/cgi-bin/xlogin?appid=716027609&daid=383&style=33&hide_title_bar=1'
    + '&low_login=0&qlogin_auto_login=1&no_verifyimg=1&link_target=blank&target=self'
    + '&s_url=' + encodeURIComponent('https://y.qq.com/') + '&pt_3rd_aid=100497308';
  await follow(xurl, { jar: j, headers: { 'Referer': 'https://y.qq.com/' } });
  const r = await request('https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=150&v=4&t=' + Date.now() + '&daid=383&pt_3rd_aid=100497308', { jar: j, headers: { 'Referer': 'https://xui.ptlogin2.qq.com/' } });
  const sig = jarGet(j, 'qrsig');
  if (!sig) throw new Error('没拿到二维码');
  const key = crypto.randomBytes(10).toString('hex');
  qrSessions.set(key, { jar: j, token: h33(sig), ts: Date.now(), status: 'wait' });
  // 清掉过期的
  const now = Date.now();
  qrSessions.forEach(function (v, k) { if (now - v.ts > 10 * 60 * 1000) qrSessions.delete(k); });
  return { key: key, img: 'data:image/png;base64,' + r.buf.toString('base64') };
}

async function qrCheck(key) {
  const s = qrSessions.get(key);
  if (!s) return { code: '65', msg: '二维码已过期，点一下刷新' };
  const url = 'https://ssl.ptlogin2.qq.com/ptqrlogin?u1=' + encodeURIComponent('https://graph.qq.com/oauth2.0/login_jump')
    + '&ptqrtoken=' + s.token + '&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-' + Date.now()
    + '&js_ver=20120116&js_type=1&login_sig=' + encodeURIComponent(jarGet(s.jar, 'pt_login_sig'))
    + '&pt_uistyle=40&aid=716027609&daid=383&pt_3rd_aid=100497308&has_onekey=1';
  const r = await request(url, { jar: s.jar, headers: { 'Referer': 'https://xui.ptlogin2.qq.com/' } });
  const m = r.text.match(/ptuiCB\('(\d+)','0','([^']*)','0','([^']*)'\s*,\s*'([^']*)'\s*\)/);
  if (!m) return { code: '-1', msg: '解析失败：' + String(r.text).slice(0, 90).replace(/\s+/g, ' ') };
  const code = m[1], cb = m[2], msg = m[3], nick = m[4];
  if (code === '0') {
    let ok = false;
    try {
      await follow(cb, { jar: s.jar });
      await follow('https://y.qq.com/', { jar: s.jar });
      try {
        await request('https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=' + encodeURIComponent(JSON.stringify({ comm: { ct: 24, cv: 0 }, req: { module: 'music.UserInfo.userInfoServer', method: 'GetLoginUserInfo', param: {} } })), { jar: s.jar, headers: { 'Referer': 'https://y.qq.com/' } });
      } catch (e) { }
      ok = true;
    } catch (e) { ok = false; }
    const uin = uinOf(s.jar);
    s.status = 'ok';
    let cookieOut = '';
    if (ok && uin) {
      try { await apiPlaylists(s.jar, uin); } catch (e) { }
      cookieOut = jarStr(s.jar);
    }
    qrSessions.delete(key);
    return {
      code: '0', msg: msg, nick: nick || (uin ? ('QQ ' + uin) : ''),
      uin: uin, cookie: cookieOut, ok: !!(ok && uin)
    };
  }
  if (code === '65') s.status = 'expired';
  return { code: code, msg: msg };
}

/* ---------------- QQ 音乐业务接口 ---------------- */
async function qqFetchJson(url, j) {
  const r = await request(url, { jar: j, headers: { 'Referer': 'https://y.qq.com/' } });
  syncJar(j);
  return parseLoose(r.text);
}
async function qqPost(obj, j) {
  const b = JSON.stringify(obj);
  const r = await request('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST', body: b, jar: j, headers: {
      'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b)
    }
  });
  syncJar(j);
  return parseLoose(r.text);
}
function songRow(x) {
  const al = x.album || {};
  const alMid = al.mid || x.albummid || '';
  const ar = (x.singer || []).map(function (s) { return s && s.name; }).filter(Boolean).join(' / ');
  return {
    mid: x.mid || x.songmid || '',
    title: x.name || x.title || x.songname || '未知歌曲',
    artist: ar || x.singername || '未知歌手',
    album: al.name || x.albumname || '',
    cover: alMid ? ('https://y.qq.com/music/photo_new/T002R300x300M000' + alMid + '.jpg') : '',
    dur: Number(x.interval) || 0
  };
}
async function apiPlaylists(j, uin) {
  const d = await qqFetchJson('https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=' + uin
    + '&inCharset=utf8&outCharset=utf-8&notice=0&format=json&uin=' + uin + '&needNewCode=1&g_tk=5381', j);
  const data = (d && d.data) || {};
  const list = data.disslist || [];
  return list.map(function (x) {
    return { id: String(x.dissid), name: x.dissname, cover: x.logo || '', count: x.song_count || 0 };
  });
}
async function apiPlaylist(j, id) {
  const d = await qqFetchJson('https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&disstid='
    + id + '&format=json&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0', j);
  const cd = (d && d.cdlist && d.cdlist[0]) || {};
  const songs = (cd.songlist || []).map(songRow).filter(function (t) { return t.mid; });
  return { name: cd.dissname || '', songs: songs };
}
async function apiSongUrl(j, mid) {
  const d = await qqPost({ req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid: '10000', songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } } }, j);
  const data = (d && d.req_0 && d.req_0.data) || {};
  const info = (data.midurlinfo && data.midurlinfo[0]) || {};
  const sip = (data.sip && data.sip[0]) || '';
  return info.purl ? (sip + info.purl) : '';
}
async function apiSearch(j, word, n) {
  const d = await qqPost({ comm: { ct: '19', cv: '1859', uin: '0' }, req_0: { module: 'music.search.SearchCgiService', method: 'DoSearchForQQMusicDesktop', param: { query: word, num_per_page: n || 20, page_num: 1, search_type: 0 } } }, j);
  const list = (((d || {}).req_0 || {}).data || {}).body || {};
  const songs = ((list.song || {}).list || []).map(songRow);
  return songs;
}

/* ---------------- http server ---------------- */
function json(res, obj, code) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}
const server = http.createServer(async function (req, res) {
  // 可选防盗用：设置环境变量 ALLOW_ORIGIN=https://你的站点域名 后，只允许该来源调用
  const allowList = String(process.env.ALLOW_ORIGIN || '').split(',').map(function (x) { return x.trim().replace(/\/+$/, ''); }).filter(Boolean);
  if (allowList.length && req.method !== 'OPTIONS') {
    const og = String(req.headers.origin || '').replace(/\/+$/, '');
    if (og && allowList.indexOf(og) < 0) { res.writeHead(403, { 'Access-Control-Allow-Origin': og, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify({ ok: false, error: '这个服务只给指定站点用' })); }
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
    return res.end();
  }
  const u = new URL(req.url, 'http://x');
  const q = {};
  u.searchParams.forEach(function (v, k) { q[k] = v; });
  // 登录态优先从请求头拿：不进 URL，就不会出现在访问日志/历史/Referer 里
  const hk = req.headers['x-qq-cookie'];
  if (hk) q.cookieStr = String(hk);
  const p = u.pathname.replace(/\/+$/, '') || '/';
  try {
    if (p === '/' || p === '/status') {
      return json(res, { ok: true, name: 'cxxi-qqmusic', mode: 'stateless', now: Date.now() });
    }
    if (p === '/qr/new') {
      const r = await qrNew();
      return json(res, { ok: true, key: r.key, img: r.img });
    }
    if (p === '/qr/check') {
      if (!q.key) return json(res, { ok: false, error: '缺少 key' }, 400);
      const r = await qrCheck(q.key);
      return json(res, Object.assign({ ok: true }, r));
    }
    if (p === '/logout') {
      return json(res, { ok: true, note: '无状态服务：登录态在浏览器本地，清掉本地即可' });
    }
    if (p === '/me') {
      const j = sessionJar(q);
      if (!j) return json(res, { ok: false, error: '还没登录' }, 401);
      const uin = uinOf(j) || q.uin || '';
      // 用一次歌单接口验证 cookie 是否还有效
      let alive = false;
      if (uin) { try { await apiPlaylists(j, uin); alive = true; } catch (e) { alive = false; } }
      if (!alive) return json(res, { ok: false, error: '登录已过期，请重新扫码' }, 401);
      return json(res, { ok: true, uin: uin, nick: q.nick || ('QQ ' + uin), avatar: uin ? ('https://q1.qlogo.cn/g?b=qq&nk=' + uin + '&s=100') : '' });
    }
    if (p === '/playlists') {
      const j = sessionJar(q);
      if (!j) return json(res, { ok: false, error: '还没登录' }, 401);
      const uin = q.uin || uinOf(j);
      if (!uin) return json(res, { ok: false, error: '缺少 QQ 号' }, 400);
      const list = await apiPlaylists(j, uin);
      return json(res, { ok: true, list: list });
    }
    if (p === '/playlist') {
      const j = sessionJar(q);
      if (!j) return json(res, { ok: false, error: '还没登录' }, 401);
      if (!q.id) return json(res, { ok: false, error: '缺少歌单 id' }, 400);
      const r = await apiPlaylist(j, q.id);
      return json(res, { ok: true, name: r.name, songs: r.songs });
    }
    if (p === '/songurl') {
      const j = sessionJar(q);
      if (!j) return json(res, { ok: false, error: '还没登录' }, 401);
      if (!q.mid) return json(res, { ok: false, error: '缺少 mid' }, 400);
      const url = await apiSongUrl(j, q.mid);
      return json(res, { ok: true, url: url });
    }
    if (p === '/search') {
      const j = sessionJar(q);
      if (!j) return json(res, { ok: false, error: '还没登录' }, 401);
      if (!q.key && !q.word) return json(res, { ok: false, error: '缺少关键词' }, 400);
      const songs = await apiSearch(j, q.key || q.word, Number(q.n) || 20);
      return json(res, { ok: true, songs: songs });
    }
    return json(res, { ok: false, error: 'not found' }, 404);
  } catch (e) {
    return json(res, { ok: false, error: String(e && e.message || e) }, 500);
  }
});
server.listen(PORT, function () {
  console.log('cxxi qqmusic qr server on http://0.0.0.0:' + PORT);
});
