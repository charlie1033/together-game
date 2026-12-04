// 提意見：Google 登入、送出意見、今天的意見列表、按讚
// 所有從伺服器來的文字一律用 textContent 顯示。
'use strict';
{
  const CLIENT_ID = '417505909147-vrfm6d4dn2922r630j55ighdepv7i2p1.apps.googleusercontent.com';
  const IDEA_MAX = 30;
  const $ = (id) => document.getElementById(id);
  let me = null, gisState = 'none', deleteArmed = null;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const show = (id, on) => { $(id).hidden = !on; };
  function status(msg, bad) {
    const s = $('ideaStatus');
    s.textContent = msg || '';
    s.classList.toggle('bad', !!bad);
  }

  async function api(method, path, body) {
    const res = await fetch(path, {
      method, credentials: 'same-origin',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* 不是 JSON */ }
    if (!res.ok || !data) throw new Error((data && data.error) || '連線失敗，請稍後再試。');
    return data;
  }

  // ---------- Google 登入（只有打開「提意見」才載入 Google 的程式） ----------
  function loadGis() {
    if (gisState !== 'none') return;
    gisState = 'loading';
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => { gisState = 'ready'; renderGis(); };
    s.onerror = () => { gisState = 'none'; status('Google 登入載入失敗，請檢查網路後重新打開。', true); };
    document.head.append(s);
  }
  function renderGis() {
    if (gisState !== 'ready' || !window.google) return;
    google.accounts.id.initialize({ client_id: CLIENT_ID, callback: onCredential, ux_mode: 'popup', auto_select: false, itp_support: true });
    $('gsiButton').textContent = '';
    google.accounts.id.renderButton($('gsiButton'), { theme: 'filled_black', size: 'large', text: 'signin_with', shape: 'pill', locale: 'zh-TW' });
  }
  async function onCredential(resp) {
    status('登入中…');
    try { me = await api('POST', '/api/login', { credential: resp.credential }); status(''); render(); loadList(); }
    catch (e) { status(e.message, true); }
  }

  // ---------- 畫面 ----------
  async function open() {
    status('');
    try { me = await api('GET', '/api/me'); }
    catch { ['ideaLogin', 'ideaAccount', 'ideaForm', 'ideaListBox'].forEach(id => show(id, false)); show('ideaOffline', true); return; }
    show('ideaOffline', false);
    render();
    loadList();
  }

  function render() {
    const inn = me && me.loggedIn;
    show('ideaLogin', !inn);
    show('ideaAccount', inn);
    show('ideaForm', inn);
    show('ideaListBox', true);
    if (!inn) { loadGis(); renderGis(); return; }
    $('nickName').textContent = me.nickname;
    $('nickInput').value = me.nickname;
    show('nickEdit', false);
    resetDelete();
    const posted = me.postedToday;
    $('idea').disabled = posted || me.banned;
    $('ideaSend').disabled = posted || me.banned;
    $('ideaSend').textContent = posted ? '今天已經提過了，明天再來' : '送出';
    $('likeNote').textContent = me.banned ? '這個帳號已被停權。' :
      me.canLike ? '覺得哪則不錯就按讚。每晚 12 點從最多讚的意見裡挑改動。' :
      `新帳號要等到 ${me.canLikeFrom}（台灣時間）才能按讚，防止開分身刷讚。`;
  }

  async function loadList() {
    const box = $('ideaList');
    let data;
    try { data = await api('GET', '/api/ideas'); }
    catch (e) { box.textContent = ''; box.append(el('p', 'note', e.message)); return; }
    box.textContent = '';
    $('ideaDay').textContent = data.day;
    if (!data.ideas.length) { box.append(el('p', 'note', '今天還沒有人提意見，你來當第一個！')); return; }
    for (const it of data.ideas) {
      const row = el('div', 'idea-row');
      const txt = el('div', 'idea-text');
      txt.append(el('div', '', it.text), el('small', 'meta', `— ${it.nickname}${it.mine ? '（你）' : ''}`));
      if (it.liked && !it.likedCounted) txt.append(el('small', 'meta warnline', '你的讚這次沒計入：同一個網路今天已經有 3 個帳號按過讚。'));
      const btn = el('button', 'like' + (it.liked ? ' on' : ''), `👍 ${it.likes}`);
      btn.setAttribute('aria-pressed', it.liked ? 'true' : 'false');
      btn.setAttribute('aria-label', `按讚，目前 ${it.likes} 個讚`);
      btn.disabled = !(me && me.loggedIn && me.canLike) || it.mine;
      btn.onclick = async () => {
        btn.disabled = true;
        try { await api(it.liked ? 'DELETE' : 'POST', `/api/ideas/${it.id}/like`); await loadList(); }
        catch (e) { status(e.message, true); btn.disabled = false; }
      };
      row.append(txt, btn);
      box.append(row);
    }
  }

  async function send() {
    const text = $('idea').value.trim();
    if (!text) { status('先寫點什麼吧。', true); return; }
    $('ideaSend').disabled = true;
    status('送出中…');
    try {
      await api('POST', '/api/ideas', { text });
      $('idea').value = ''; $('ideaCount').textContent = '0';
      status('收到了！今晚 12 點會從最多讚的意見裡挑改動。');
      me.postedToday = true;
      render(); loadList();
    } catch (e) { status(e.message, true); $('ideaSend').disabled = false; }
  }

  async function saveNick() {
    try { me = await api('PUT', '/api/me', { nickname: $('nickInput').value.trim() }); status('暱稱改好了。'); render(); loadList(); }
    catch (e) { status(e.message, true); }
  }
  async function logout() {
    try { await api('POST', '/api/logout'); } catch { /* 照樣當作登出 */ }
    if (window.google) google.accounts.id.disableAutoSelect();
    me = { loggedIn: false }; status('已登出。'); render(); loadList();
  }
  function resetDelete() {
    clearTimeout(deleteArmed); deleteArmed = null;
    $('deleteAcct').textContent = '刪除帳號';
  }
  async function deleteAccount() {
    if (!deleteArmed) {   // 按兩次才刪，避免誤觸
      $('deleteAcct').textContent = '再按一次確認刪除';
      deleteArmed = setTimeout(resetDelete, 5000);
      return;
    }
    resetDelete();
    try { await api('DELETE', '/api/me'); me = { loggedIn: false }; status('帳號、意見和讚都已經刪除。'); render(); loadList(); }
    catch (e) { status(e.message, true); }
  }

  // ---------- 綁定 ----------
  document.querySelector('[data-open="m-idea"]').addEventListener('click', open);
  $('ideaSend').addEventListener('click', send);
  $('idea').addEventListener('input', () => {
    const box = $('idea'), chars = [...box.value];
    if (chars.length > IDEA_MAX) box.value = chars.slice(0, IDEA_MAX).join('');
    $('ideaCount').textContent = Math.min(chars.length, IDEA_MAX);
  });
  $('nickChange').addEventListener('click', () => { show('nickEdit', true); $('nickInput').focus(); });
  $('nickSave').addEventListener('click', saveNick);
  $('nickInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveNick(); });
  $('logout').addEventListener('click', logout);
  $('deleteAcct').addEventListener('click', deleteAccount);
  $('toRules').addEventListener('click', (e) => { e.preventDefault(); $('m-idea').classList.remove('open'); });
}
