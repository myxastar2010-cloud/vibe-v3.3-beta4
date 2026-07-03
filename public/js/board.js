'use strict';

/*
 * Расширение «Доска» — интеграция настоящего tldraw для совместной работы.
 *
 * tldraw — React-библиотека. React и tldraw грузятся ЛЕНИВО с CDN (esm.sh по
 * import-map из index.html), только при первом открытии доски (~1–2 МБ). CSS —
 * отдельным <link> с jsdelivr.
 *
 * Совместная работа в реальном времени — поверх существующего Socket.IO:
 *   • локальные изменения документа (source:'user', scope:'document') →
 *     'board:diff' остальным участникам (RecordsDiff: added/updated/removed);
 *   • входящие диффы применяем через store.mergeRemoteChanges + store.applyDiff
 *     (помечаются как remote → не возвращаются в наш user-слушатель, нет эха);
 *   • поздним участникам сервер отдаёт последний снапшот документа
 *     (room.boardSnapshot), который мы шлём с дебаунсом ('board:snapshot').
 *
 * «Заморозка» (оптимизация): при остановке расширения React-дерево tldraw
 * полностью демонтируется (освобождает CPU/память), а снапшот хранится на
 * сервере — при повторном запуске рисунок восстанавливается.
 */
(() => {
  if (typeof VibeExt === 'undefined') return;

  // tldraw 3.x — ДО модели лицензий 4.0+: в проде (HTTPS-домен) НЕ требует
  // лицензионный ключ и не «вырубается» через несколько секунд. Версия в
  // index.html (import map) и здесь (CSS) должны совпадать.
  const TLDRAW_VER = '3.15.6';
  const CSS_URL = 'https://cdn.jsdelivr.net/npm/tldraw@' + TLDRAW_VER + '/tldraw.css';
  const LOAD_TIMEOUT = 25000;

  let libs = null;          // { React, RD, TL }
  let loadingPromise = null;
  let root = null;          // React root
  let editor = null;        // tldraw Editor
  let store = null;         // editor.store
  let unlisten = null;      // отписка от store.listen
  let sock = null;          // Socket.IO
  let bound = false;        // навешаны ли сетевые слушатели
  let initApplied = false;  // применён ли начальный снапшот
  let pendingInit;          // снапшот, пришедший до onMount (undefined = не приходил)
  const pendingDiffs = [];  // диффы, пришедшие до готовности стора
  let snapTimer = null;     // дебаунс отправки снапшота
  let mountSeq = 0;         // токен текущего монтирования (отмена устаревших загрузок)
  let outDiff = null, flushTimer = 0; // коалесинг исходящих диффов (аудит C3)

  /* ---------- Ленивая загрузка библиотек ---------- */
  function ensureCss() {
    if (document.getElementById('__tldraw_css')) return;
    const link = document.createElement('link');
    link.id = '__tldraw_css';
    link.rel = 'stylesheet';
    link.href = CSS_URL;
    document.head.appendChild(link);
  }

  function loadLibs() {
    if (libs) return Promise.resolve(libs);
    if (loadingPromise) return loadingPromise;
    ensureCss();
    const load = Promise.all([
      import('react'),
      import('react-dom/client'),
      import('tldraw'),
    ]).then(([React, RD, TL]) => { libs = { React, RD, TL }; return libs; });
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), LOAD_TIMEOUT));
    loadingPromise = Promise.race([load, timeout]).catch((e) => { loadingPromise = null; throw e; });
    return loadingPromise;
  }

  function loadingNode(text) {
    const w = el('div', 'board-loading');
    w.appendChild(el('div', 'board-loading-ring'));
    w.appendChild(el('div', 'board-loading-text', text || 'Загружаем доску…'));
    return w;
  }

  /* ---------- Сеть ---------- */
  function bindNet(socket) {
    sock = socket;
    if (bound || !sock) return;
    sock.on('board:diff', onRemoteDiff);
    sock.on('board:init', onInit);
    sock.on('connect', onReconnect);    // после обрыва/переподключения — догнать состояние
    bound = true;
  }
  function unbindNet() {
    if (!sock || !bound) return;
    sock.off('board:diff', onRemoteDiff);
    sock.off('board:init', onInit);
    sock.off('connect', onReconnect);
    bound = false;
  }
  // WSS-соединение в РФ периодически рвётся (DPI) — после reconnect заново
  // запрашиваем снапшот доски, чтобы синхронизироваться, не потеряв чужие правки.
  function onReconnect() {
    if (editor && sock) { try { sock.emit('board:request'); } catch {} }
  }

  function onRemoteDiff(diff) {
    if (!diff) return;
    if (!editor || !initApplied) { pendingDiffs.push(diff); return; }
    applyDiff(diff);
  }
  function applyDiff(diff) {
    try {
      store.mergeRemoteChanges(() => {
        // 3.x/5.x: applyDiff есть; на всякий — ручной фолбэк через put/remove
        if (typeof store.applyDiff === 'function') { store.applyDiff(diff, { runCallbacks: false }); return; }
        const put = [];
        if (diff.added) for (const k in diff.added) put.push(diff.added[k]);
        if (diff.updated) for (const k in diff.updated) put.push(diff.updated[k][1]);
        if (put.length) store.put(put);
        if (diff.removed) { const ids = Object.keys(diff.removed); if (ids.length) store.remove(ids); }
      });
    } catch (e) { console.warn('board applyDiff', e); }
  }

  function onInit(data) {
    const snap = data && data.snap;
    if (!editor) { pendingInit = snap || null; return; }
    applyInit(snap);
  }
  function applyInit(snap) {
    try {
      if (snap && snap.document) {
        store.mergeRemoteChanges(() => snapLoad(snap.document));
      }
    } catch (e) { console.warn('board loadSnapshot', e); }
    initApplied = true;
    while (pendingDiffs.length) applyDiff(pendingDiffs.shift());
  }

  /* Снапшот документа доски — версионно-устойчиво (3.x и 5.x):
     5.x: getSnapshot(store).document / loadSnapshot(store,{document}).
     иначе: store.getStoreSnapshot() / store.loadStoreSnapshot(). Клиенты в
     комнате одной версии → формат всегда симметричен. */
  function snapDoc() {
    const TL = libs && libs.TL;
    try { if (TL && TL.getSnapshot) return TL.getSnapshot(store).document; } catch {}
    try { if (store.getStoreSnapshot) return store.getStoreSnapshot(); } catch {}
    return null;
  }
  function snapLoad(doc) {
    if (!doc) return;
    const TL = libs && libs.TL;
    try { if (TL && TL.loadSnapshot) { TL.loadSnapshot(store, { document: doc }); return; } } catch {}
    if (store.loadStoreSnapshot) store.loadStoreSnapshot(doc);
  }

  function scheduleSnapshot() {
    clearTimeout(snapTimer);
    snapTimer = setTimeout(sendSnapshot, 1200);
  }
  function sendSnapshot() {
    if (!editor || !sock) return;
    try {
      const document = snapDoc();
      if (document) sock.emit('board:snapshot', { snap: { document } });
    } catch (e) { console.warn('board snapshot', e); }
  }

  /* Коалесинг исходящих диффов (аудит C3): при рисовании tldraw шлёт десятки
     изменений в секунду. Копим их в один RecordsDiff и отправляем пачкой раз в
     ~40 мс — резко меньше сообщений, не упираемся в серверный лимит, нет десинка.
     setTimeout (а не rAF): тикает и в свёрнутой вкладке (rAF там замирает). */
  function mergeOutDiff(c) {
    if (!c) return;
    if (!outDiff) outDiff = { added: {}, updated: {}, removed: {} };
    if (c.added)   for (const k in c.added)   { outDiff.added[k] = c.added[k]; delete outDiff.removed[k]; }
    if (c.updated) for (const k in c.updated) { outDiff.updated[k] = c.updated[k]; }
    if (c.removed) for (const k in c.removed) { outDiff.removed[k] = c.removed[k]; delete outDiff.added[k]; delete outDiff.updated[k]; }
  }
  function flushOutDiff() {
    flushTimer = 0;
    if (sock && outDiff) sock.emit('board:diff', outDiff);
    outDiff = null;
  }

  /* ---------- tldraw ---------- */
  function onMount(ed) {
    editor = ed;
    store = ed.store;
    // тёмная тема — под общий стиль сайта
    try { editor.user.updateUserPreferences({ colorScheme: 'dark' }); } catch {}
    // Android-планшеты: рисование выходило «точками» — устройство считало ведение
    // пальцем жестом прокрутки и переставало слать pointermove. Фикс: на
    // pointerdown ЗАХВАТЫВАЕМ указатель (setPointerCapture) → координаты движения
    // непрерывно идут в tldraw → плавная линия (и синхронно у всех участников).
    // CSS touch-action:none на холсте/контейнере — дополнительная страховка.
    try {
      const c = ed.getContainer();
      if (c) {
        c.style.touchAction = 'none';
        c.addEventListener('pointerdown', (e) => {
          try { c.setPointerCapture(e.pointerId); } catch {}
        }, true);
      }
    } catch {}
    // локальные изменения документа → остальным + (с дебаунсом) снапшот серверу
    unlisten = store.listen((entry) => {
      // АУДИТ C3: копим изменения и шлём пачкой (см. mergeOutDiff/flushOutDiff)
      mergeOutDiff(entry.changes);
      if (!flushTimer) flushTimer = setTimeout(flushOutDiff, 40);
      scheduleSnapshot();
    }, { source: 'user', scope: 'document' });
    // начальный снапшот: если уже пришёл — применяем; иначе запрашиваем
    if (pendingInit !== undefined) { applyInit(pendingInit); pendingInit = undefined; }
    else if (sock) sock.emit('board:request');
  }

  // Наш док управления теперь в ПРАВОМ нижнем углу — освобождаем его, прячем
  // нижнюю-правую панель помощи tldraw (HelpMenu). Навигация (зум) слева остаётся.
  const TL_COMPONENTS = { HelpMenu: null };

  function render(host) {
    const { React, RD, TL } = libs;
    root = RD.createRoot(host);
    root.render(
      React.createElement('div', { className: 'tl-host' },
        React.createElement(TL.Tldraw, { onMount, components: TL_COMPONENTS })
      )
    );
  }

  /* ---------- Жизненный цикл расширения ---------- */
  VibeExt.register({
    id: 'board',
    title: 'Доска',
    icon: 'board',

    // текущий редактор tldraw (null, пока доска не смонтирована) — для интеграции
    getEditor() { return editor; },

    mount(host, ctx) {
      const seq = ++mountSeq;
      initApplied = false;
      pendingInit = undefined;
      pendingDiffs.length = 0;
      bindNet(ctx && ctx.socket);
      host.textContent = '';
      host.appendChild(loadingNode());
      loadLibs().then(() => {
        if (seq !== mountSeq) return; // расширение успели закрыть/переоткрыть
        host.textContent = '';
        render(host);
      }).catch((e) => {
        if (seq !== mountSeq) return;
        console.warn('tldraw load failed', e);
        host.textContent = '';
        host.appendChild(loadingNode('Не удалось загрузить доску. Проверьте интернет и попробуйте ещё раз.'));
      });
    },

    unmount() {
      mountSeq++; // отменяет незавершённую загрузку
      clearTimeout(snapTimer);
      clearTimeout(flushTimer); flushTimer = 0; outDiff = null; // аудит C3: сбросить буфер диффов
      if (editor && sock) { try { sendSnapshot(); } catch {} } // финальный снапшот серверу
      if (unlisten) { try { unlisten(); } catch {} unlisten = null; }
      if (root) { try { root.unmount(); } catch {} root = null; }
      unbindNet();
      editor = null;
      store = null;
      initApplied = false;
      pendingInit = undefined;
      pendingDiffs.length = 0;
    },
  });
})();
