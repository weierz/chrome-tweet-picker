// Content script: adds hover buttons to images, videos and tweets on X/Twitter.
(() => {
  'use strict';

  // ---------- handover on extension update ----------
  // When the extension is updated or reloaded, this copy loses its link to the
  // extension, and background.js injects a fresh copy into the open tab. The
  // fresh copy announces itself; this one then goes quiet and lets it handle
  // everything, including the buttons already on the page.
  let retired = false;
  let observer = null;
  const TAKEOVER = 'tws-takeover';
  document.dispatchEvent(new CustomEvent(TAKEOVER));
  document.addEventListener(TAKEOVER, () => {
    retired = true;
    observer && observer.disconnect();
  }, { once: true });

  // ---------- video URL cache (fed by inject.js) ----------
  const mediaMap = new Map(); // media id -> mp4 url
  const tweetMap = new Map(); // tweet id -> [{ mediaId, url }]
  const models = new Map();   // tweet id -> full tweet data (see card.js)

  // A timeline's copy of an article post carries only its preview; don't let
  // it replace a full copy seen earlier.
  const hasBody = (t) => !!(t && t.article && t.article.blocks);
  window.addEventListener('message', (e) => {
    if (retired || e.source !== window || !e.data) return;
    if (e.data.__tws === 'articleDone' || e.data.__tws === 'detailDone') {
      const key = `${e.data.__tws}:${e.data.id}`;
      const waits = pageWaits.get(key) || [];
      pageWaits.delete(key);
      for (const w of waits) w(e.data.ok);
      return;
    }
    if (e.data.__tws !== 'media') return;
    for (const [k, v] of Object.entries(e.data.media || {})) mediaMap.set(k, v);
    for (const [k, v] of Object.entries(e.data.tweets || {})) tweetMap.set(k, v);
    for (const [k, v] of Object.entries(e.data.models || {})) {
      const old = models.get(k);
      if (hasBody(old) && v.article && !hasBody(v)) models.set(k, { ...v, article: old.article });
      // The on-demand article fetch lacks some fields (views); only take its body.
      else if (old && hasBody(v) && !hasBody(old)) models.set(k, { ...old, article: v.article });
      else models.set(k, v);
    }
    schedule();
  });

  // Ask inject.js (page world) to load something from X's API; resolves once
  // its result has been scanned into `models` (true) or the request failed.
  const pageWaits = new Map(); // 'articleDone:<id>' -> [resolve]
  function askPage(type, done, id) {
    return new Promise((resolve) => {
      const key = `${done}:${id}`;
      const waits = pageWaits.get(key) || [];
      waits.push(resolve);
      pageWaits.set(key, waits);
      if (waits.length === 1) window.postMessage({ __tws: type, id }, location.origin);
      setTimeout(() => resolve(false), 10000);
    });
  }
  // An article's full body.
  const fullArticle = (id) => askPage('getArticle', 'articleDone', id);
  // A post's conversation: the posts above it and the replies below.
  const conversation = (id) => askPage('getDetail', 'detailDone', id);

  const SHARE_LABEL = 'Copy tweet as image';
  const THREAD_LABEL = 'Copy thread as image';

  class TweetPage {
    static textSelector = '[data-testid="tweetText"], div[lang], div.whitespace-pre-wrap[dir="auto"]';
    static quoteSelector = 'div[role="link"]';

    static ownElements(article, selector) {
      const articleScope = article.matches('article') ? article : article.closest('article');
      const quoteScope = article.closest(TweetPage.quoteSelector);

      return [...article.querySelectorAll(selector)].filter((element) =>
        element.closest('article') === articleScope && element.closest(TweetPage.quoteSelector) === quoteScope);
    }

    static articles() {
      return [...document.querySelectorAll('article')].filter((article) =>
        !article.parentElement.closest(`article, ${TweetPage.quoteSelector}`));
    }

    static textElements(article) {
      return [...article.querySelectorAll(TweetPage.textSelector)].filter((element) =>
        !element.closest('[data-testid="User-Name"], [data-testid="card.wrapper"]') &&
        !element.parentElement.closest(TweetPage.textSelector));
    }

    static textElement(article) {
      const articleScope = article.matches('article') ? article : article.closest('article');

      return TweetPage.textElements(article).find((element) =>
        element.closest('article') === articleScope &&
        element.closest(TweetPage.quoteSelector) === article.closest(TweetPage.quoteSelector));
    }

    static statusLink(article) {
      const statusLinks = TweetPage.ownElements(article, 'a[href*="/status/"]');

      return statusLinks.find((statusLink) => /\/status\/\d+$/.test(statusLink.getAttribute('href')) &&
        !statusLink.closest(TweetPage.textSelector));
    }

    static menu(article) {
      return TweetPage.ownElements(article, '[data-testid="caret"], button[data-slot="xds-menu-trigger"]')
        .find((button) => button.matches('[data-testid="caret"]') ||
          button.querySelector('use[href="#icon-more-dots-hor"]'));
    }

    static quotedArticle(article) {
      const articleScope = article.matches('article') ? article : article.closest('article');
      const quoteFrame = [...article.querySelectorAll(TweetPage.quoteSelector)].find((element) =>
        element.parentElement.closest('article') === articleScope &&
        element.parentElement.closest(TweetPage.quoteSelector) === article.closest(TweetPage.quoteSelector));

      return quoteFrame && (quoteFrame.querySelector('article') || quoteFrame);
    }
  }

  // ---------- settings (toolbar popup, options.html) ----------
  const settings = { autoLike: false, autoBookmark: false, autoExpand: false };
  try {
    chrome.storage.sync.get(settings, (r) => { Object.assign(settings, r); expandTweets(); });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (retired || area !== 'sync') return;
      for (const k of Object.keys(changes)) if (k in settings) settings[k] = changes[k].newValue;
      if (changes.autoExpand) expandTweets();
    });
  } catch (_) {}

  // After a successful copy/share, press X's own Like / Bookmark buttons.
  // Only the "not yet" states match ("like", "bookmark"), so nothing is ever undone.
  function engage(scope) {
    if (!scope) return;
    if (settings.autoLike) scope.querySelector('[data-testid="like"]')?.click();
    if (settings.autoBookmark) scope.querySelector('[data-testid="bookmark"]')?.click();
  }

  // Photo viewer: the bottom bar has Like; Bookmark is only on the tweet in the
  // side panel, which also lists replies, so find the tweet by the URL's id.
  // Press each action once (bar first) so nothing toggles twice.
  function engageViewer(dialog) {
    if (!dialog) return;
    const id = (location.pathname.match(/\/status\/(\d+)/) || [])[1];
    const tweet = id && [...dialog.querySelectorAll('article')].find((a) => tweetInfo(a).id === id);
    const pick = (testid) =>
      [...dialog.querySelectorAll(`[data-testid="${testid}"]`)].find((b) => !b.closest('article')) ||
      tweet?.querySelector(`[data-testid="${testid}"]`);
    if (settings.autoLike) pick('like')?.click();
    if (settings.autoBookmark) pick('bookmark')?.click();
  }

  // ---------- helpers ----------
  const svg = (inner) =>
    `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  const ICONS = {
    copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
    download: svg('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>'),
    share: svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>'),
    ok: svg('<path d="M20 6 9 17l-5-5"/>'),
    err: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    busy: svg('<path d="M21 12a9 9 0 1 1-6.2-8.56"/>'),
  };

  function bg(msg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          const err = chrome.runtime.lastError;
          if (err) return reject(new Error(err.message));
          if (!r || !r.ok) return reject(new Error((r && r.error) || 'Unknown error'));
          resolve(r);
        });
      } catch (e) {
        reject(new Error('Extension was reloaded — refresh the page'));
      }
    });
  }

  // Small LRU of promises: repeat requests share one fetch; failures aren't kept.
  function memo(map, key, make, max) {
    if (map.has(key)) {
      const hit = map.get(key);
      map.delete(key);
      map.set(key, hit);
      return hit;
    }
    const p = make();
    map.set(key, p);
    p.catch(() => { if (map.get(key) === p) map.delete(key); });
    while (map.size > max) map.delete(map.keys().next().value);
    return p;
  }

  function b64ToBlob(b64, mime) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function makeBtn(action, label, extraClass = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `tws-btn tws-${action} ${extraClass}`.trim();
    b.dataset.twsAction = action;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = ICONS[action];
    return b;
  }

  function setState(btn, state) {
    const action = btn.dataset.twsAction;
    clearTimeout(btn.__twsTimer);
    btn.classList.remove('tws-busy', 'tws-ok', 'tws-err');
    if (state === 'busy') { btn.classList.add('tws-busy'); btn.innerHTML = ICONS.busy; return; }
    if (state === 'ok' || state === 'err') {
      btn.classList.add(`tws-${state}`);
      btn.innerHTML = ICONS[state];
      btn.__twsTimer = setTimeout(() => setState(btn, null), 1500);
      return;
    }
    btn.innerHTML = ICONS[action];
  }

  // Run a button's job. The spinner only appears if it takes a moment; with the
  // hover prefetch most clicks finish before that.
  async function work(btn, job) {
    btn.__twsWorking = true;
    const t = setTimeout(() => setState(btn, 'busy'), 250);
    try {
      await job();
      clearTimeout(t);
      done(btn);
    } catch (err) {
      clearTimeout(t);
      done(btn, err);
    } finally {
      btn.__twsWorking = false;
    }
  }

  // Feedback lives on the button itself: green check on success, red X on
  // failure (hover the button to see the error message).
  function done(btn, err) {
    if (err) {
      btn.title = `Failed: ${err.message}`;
      setState(btn, 'err');
      console.warn('[Tweet Picker]', err);
    } else {
      btn.title = btn.getAttribute('aria-label');
      setState(btn, 'ok');
    }
  }

  function tweetInfo(article) {
    const link = article && (TweetPage.statusLink(article) ||
      article.closest('[data-slot="embedded-tweet-frame"]')?.querySelector('a[href*="/status/"]'));
    const m = link && link.getAttribute('href').match(/\/([^/]+)\/status\/(\d+)/);
    if (m) return { user: m[1], id: m[2] };
    const p = location.pathname.match(/\/([^/]+)\/status\/(\d+)/);
    return p ? { user: p[1], id: p[2] } : { user: 'tweet', id: String(Date.now()) };
  }

  const safe = (s) => String(s).replace(/[^\w.-]+/g, '_');

  // ---------- decorate DOM ----------
  const IMG_SEL = 'img[src*="pbs.twimg.com/media/"]';

  // Press X's inline "Show more" on long tweets. Only the <button> form, which
  // expands in place; a link form would open the tweet's page instead.
  function expandTweets() {
    if (!settings.autoExpand || !document.body) return;
    document.querySelectorAll('button[data-testid="tweet-text-show-more-link"]').forEach((b) => b.click());
  }

  function decorate() {
    expandTweets();
    // Images (timeline photos + photo viewer)
    document.querySelectorAll('[data-testid="tweetPhoto"], [data-testid="swipe-to-dismiss"]').forEach((host) => {
      const existing = host.querySelector(':scope > .tws-copy');
      const isVideo = host.querySelector('video, [data-testid="videoPlayer"]');
      if (isVideo || !host.querySelector(IMG_SEL)) { existing && existing.remove(); return; }
      if (!existing) {
        host.classList.add('tws-host');
        host.appendChild(makeBtn('copy', 'Copy image'));
      }
    });

    // Videos & GIFs
    document.querySelectorAll('[data-testid="videoPlayer"]').forEach((host) => {
      if (host.querySelector(':scope > .tws-download')) return;
      host.classList.add('tws-host');
      host.appendChild(makeBtn('download', 'Download video'));
    });

    // Tweets
    // Re-checked on every pass: on page load X can render a tweet before its
    // header icons, and Grok's button can arrive after "···".
    TweetPage.articles().forEach((article) => {
      const found = headerStack(article);
      if (!found) return; // header not rendered yet; the next pass retries
      let btn = article.querySelector('.tws-share');
      if (!btn) {
        btn = makeBtn('share', SHARE_LABEL, 'tws-share-inline');
        const icon = found.caret.querySelector('svg');
        if (icon) btn.style.setProperty('--tws-icon', getComputedStyle(icon).color);
      }
      const label = inThread(tweetInfo(article).id) ? THREAD_LABEL : SHARE_LABEL;
      if (btn.getAttribute('aria-label') !== label) {
        btn.setAttribute('aria-label', label);
        if (!btn.__twsWorking && !btn.classList.contains('tws-err')) btn.title = label;
      }
      // Grok's wrapper brings its own 8px gap; next to "···" alone we add it.
      btn.classList.toggle('tws-gap', !found.shared);
      if (found.stack.firstElementChild !== btn) found.stack.prepend(btn);
    });
  }

  // The row holding the "···" menu and its sibling icons (e.g. Grok): climb from
  // the menu button until an ancestor also contains another button.
  function headerStack(article) {
    const caret = TweetPage.menu(article);
    // No menu yet, or not laid out (widths read 0): wait for a later pass.
    if (!caret || !caret.getBoundingClientRect().width) return null;
    for (let node = caret.parentElement; node && node !== article; node = node.parentElement) {
      // The icon stack is narrow; anything wider is the rest of the header.
      if (node.querySelector('[data-testid="User-Name"]') || node.getBoundingClientRect().width > 200) break;
      const other = [...node.querySelectorAll('button, [role="button"]')]
        .some((b) => b !== caret && !b.classList.contains('tws-btn'));
      if (other) return { stack: node, caret, shared: true };
    }
    return { stack: caret.parentElement, caret, shared: false };
  }

  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => requestAnimationFrame(() => { scheduled = false; if (!retired) decorate(); }), 150);
  }

  function start() {
    if (retired) return;
    decorate();
    observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });

  // ---------- event handling ----------
  // Swallow pointer events on our buttons so X doesn't open the photo,
  // toggle the video, or navigate to the tweet.
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'dblclick']) {
    window.addEventListener(type, (e) => {
      if (retired || !(e.target instanceof Element) || !e.target.closest('.tws-btn')) return;
      e.stopImmediatePropagation();
      if (type === 'mousedown') e.preventDefault();
    }, true);
  }

  window.addEventListener('click', (e) => {
    if (retired) return;
    const btn = e.target instanceof Element && e.target.closest('.tws-btn');
    if (!btn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (btn.__twsWorking) return;
    const action = btn.dataset.twsAction;
    if (action === 'copy') copyImage(btn);
    else if (action === 'download') downloadVideo(btn);
    else if (action === 'share') shareTweet(btn);
  }, true);

  // ---------- 1. copy image ----------
  function originalUrl(src) {
    try {
      const u = new URL(src);
      if (u.searchParams.has('name')) { u.searchParams.set('name', 'orig'); return u.href; }
      return src.replace(/:(\w+)$/, '') + ':orig';
    } catch (_) {
      return src;
    }
  }

  async function fetchAsPng(url) {
    const r = await bg({ type: 'fetch', url });
    const blob = b64ToBlob(r.b64, r.mime);
    if (blob.type === 'image/png') return blob;
    const bmp = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close();
    return canvas.convertToBlob({ type: 'image/png' });
  }

  // Full-size PNGs are large, so only the last few are kept.
  const pngCache = new Map();
  const imagePng = (src) =>
    memo(pngCache, src, () => fetchAsPng(originalUrl(src)).catch(() => fetchAsPng(src)), 4);
  const hostImageSrc = (host) => {
    const img = host.querySelector(IMG_SEL);
    return img && (img.currentSrc || img.src);
  };

  function copyImage(btn) {
    const src = hostImageSrc(btn.parentElement);
    if (!src) return;
    work(btn, async () => {
      // Pass a promise so the clipboard write keeps the click's user activation.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': imagePng(src) })]);
      // Timeline photo -> its tweet; photo viewer -> the viewer's action bar.
      const article = btn.closest('article');
      if (article) engage(article);
      else engageViewer(btn.closest('[role="dialog"]'));
    });
  }

  // ---------- 2. download video ----------
  async function findVideoUrl(player) {
    const video = player.querySelector('video');
    const src = (video && (video.currentSrc || video.src)) || '';
    if (/^https:\/\/video\.twimg\.com\/.+\.mp4/.test(src)) return src; // GIFs are plain MP4s

    const poster = (video && video.poster) || player.querySelector('img')?.src || '';
    const gif = poster.match(/tweet_video_thumb\/([\w-]+)\./);
    if (gif) return `https://video.twimg.com/tweet_video/${gif[1]}.mp4`;

    const mediaId = (poster.match(/(?:ext_tw_video_thumb|amplify_video_thumb|media)\/(\d+)/) || [])[1];
    if (mediaId && mediaMap.has(mediaId)) return mediaMap.get(mediaId);

    const article = player.closest('article');
    const { id: tweetId } = tweetInfo(article);
    const players = article ? [...article.querySelectorAll('[data-testid="videoPlayer"]')] : [player];
    const index = Math.max(0, players.indexOf(player));
    const list = tweetMap.get(tweetId);
    if (list) {
      const hit = (mediaId && list.find((v) => v.mediaId === mediaId)) || list[index];
      if (hit) return hit.url;
    }
    const r = await bg({ type: 'resolveVideo', tweetId, mediaId, index });
    return r.url;
  }

  function downloadVideo(btn) {
    const player = btn.parentElement;
    work(btn, async () => {
      const url = await findVideoUrl(player);
      if (!url) throw new Error('No downloadable video found');
      const { user, id } = tweetInfo(player.closest('article'));
      await bg({ type: 'download', url, filename: `${safe(user)}_${safe(id)}.mp4` });
    });
  }

  // ---------- 3. share tweet as image ----------
  // The image is drawn from the tweet's data (card.js), not screenshotted,
  // so nothing on the page moves and long text / all images are included.

  function fromSyndication(d, depth = 0) {
    if (!d || !d.id_str) return null;
    const media = (d.mediaDetails || []).map((m) => ({
      type: m.type,
      url: m.media_url_https,
      w: m.original_info && m.original_info.width,
      h: m.original_info && m.original_info.height,
    }));
    const quote = depth < 2 ? fromSyndication(d.quoted_tweet, depth + 1) : null;
    const entities = d.entities || {};
    const body = TwsCard.cleanText(d.text, d.display_text_range, entities.urls,
      entities.media || d.mediaDetails, quote && quote.id);
    const u = d.user || {};
    return {
      id: d.id_str,
      lang: d.lang,
      user: { name: u.name, handle: u.screen_name, avatar: u.profile_image_url_https, verified: !!(u.is_blue_verified || u.verified) },
      createdAt: d.created_at,
      replyTo: d.in_reply_to_status_id_str || null,
      replyToUser: d.in_reply_to_screen_name || null,
      selfThread: (d.self_thread && d.self_thread.id_str) || null,
      text: body.text,
      links: body.links,
      media,
      quote,
      card: TwsCard.cardOf(d.card, entities.urls),
      article: d.article && d.article.title ? {
        id: d.article.rest_id,
        title: d.article.title,
        preview: d.article.preview_text || '',
        cover: (() => {
          const i = d.article.cover_media && d.article.cover_media.media_info;
          return i && i.original_img_url ? { url: i.original_img_url, w: i.original_img_width, h: i.original_img_height } : null;
        })(),
        blocks: null,
      } : null,
      counts: { replies: d.conversation_count, likes: d.favorite_count },
    };
  }

  // Tweet text from the page. X shortens link text visually ("site.com/pa…")
  // but keeps the full URL in hidden spans, so read links via textContent.
  function domText(el) {
    if (!el) return '';
    let out = '';
    const walk = (node) => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) out += n.data;
        else if (n.tagName === 'IMG') out += n.alt || '';
        else if (n.tagName === 'A' && /^https?:\/\/t\.co\//.test(n.href)) out += n.textContent.replace(/…$/, '');
        else if (n.tagName === 'BR') out += '\n';
        else walk(n);
      }
    };
    walk(el);
    return out.trim();
  }

  function domCard(article) {
    const w = article.querySelector('[data-testid="card.wrapper"]');
    if (!w) return null;
    const img = w.querySelector('img');
    const from = (w.parentElement || w).innerText.match(/From ([^\s]+)/);
    return {
      url: '',
      large: !!w.querySelector('[data-testid="card.layoutLarge.media"]'),
      title: w.querySelector('a[aria-label]')?.getAttribute('aria-label') || '',
      domain: from ? from[1] : '',
      description: '',
      image: img ? { url: img.src } : null,
    };
  }

  // Last resort: read what's on the page (text may be cut at "Show more").
  function fromDom(article, info) {
    const nameEl = article.querySelector('[data-testid="User-Name"] a span') ||
      TweetPage.ownElements(article, '[dir="auto"].font-semibold')[0];
    const textElement = TweetPage.textElement(article);
    const quotedArticle = TweetPage.quotedArticle(article);
    const media = [];
    TweetPage.ownElements(article, 'img[src*="pbs.twimg.com/media/"], video[poster]').forEach((el) => {
      if (el.tagName === 'VIDEO') media.push({ type: 'video', url: el.poster });
      else media.push({ type: 'photo', url: el.src });
    });
    return {
      id: info.id,
      lang: textElement?.getAttribute('lang') || '',
      user: {
        name: nameEl ? nameEl.textContent : info.user,
        handle: info.user,
        avatar: (article.querySelector('[data-testid="Tweet-User-Avatar"] img') ||
          TweetPage.ownElements(article, '.x-avatar img')[0])?.src || '',
        verified: TweetPage.ownElements(article, '[data-testid="icon-verified"], svg[aria-label="认证账号"], svg[aria-label="Verified account"]').length > 0,
      },
      createdAt: article.querySelector('time')?.getAttribute('datetime'),
      text: domText(textElement),
      links: [],
      media,
      quote: quotedArticle ? fromDom(quotedArticle, tweetInfo(quotedArticle)) : null,
      card: domCard(article),
      counts: {},
    };
  }

  function finish(t) {
    const fix = (x) => {
      if (!x) return x;
      const out = { ...x, quote: fix(x.quote) };
      if (x.cardRaw !== undefined) out.card = TwsCard.cardOf(x.cardRaw, x.cardUrls);
      out.url = `https://x.com/${(x.user && x.user.handle) || 'i'}/status/${x.id}`;
      return out;
    };
    return fix(t);
  }

  const synCache = new Map();
  const syndicated = (id) => memo(synCache, id, async () => {
    const { data } = await bg({ type: 'syndication', tweetId: id });
    const t = fromSyndication(data);
    if (!t) throw new Error('Tweet not found');
    return t;
  }, 100);

  async function tweetModel(article) {
    const info = tweetInfo(article);
    let t = models.get(info.id);
    if (!t) {
      try { t = await syndicated(info.id); } catch (_) {}
    }
    // An article post: fetch its full body if only the preview is known.
    if (t && t.article && !hasBody(t)) {
      await fullArticle(info.id);
      if (hasBody(models.get(info.id))) t = models.get(info.id);
    }
    const model = finish(t || fromDom(article, info));
    // X Money box: X's data only has the pay link, so read the payee off the
    // page. X's box is a link to the payee's profile reading "Pay @handle
    // with X Money". card.js uses it only for a pay link (else the author).
    const payBox = [...article.querySelectorAll('a[href]')].find((el) =>
      !el.closest('[data-testid="User-Name"], [data-testid="tweetText"], div[role="link"]') &&
      /Money/.test(el.innerText) && /@\w{1,15}/.test(el.innerText));
    const payee = payBox && /^\/(\w{1,15})$/.exec(new URL(payBox.href).pathname);
    if (payee) model.moneyPayee = payee[1];
    const stocks = pageStocks(article);
    if (stocks.length) model.stocks = stocks;
    return model;
  }

  // X's cashtag boxes ("$NVDA" -> logo, name, price, change, day chart; its
  // "Trade on …" row is left out). They aren't in the post's data, so read
  // them off the page. Each box is a link holding the stock logo
  // (abs.twimg.com/.../finance/.../stock/…) and a chart.
  function pageStocks(article) {
    const out = [];
    const quoteBox = (el) => el.closest('div[role="link"]');
    for (const img of article.querySelectorAll('img[src*="/finance/"][src*="/stock/"]')) {
      const box = img.closest('a');
      if (!box || quoteBox(box) || out.some((s) => s.box === box)) continue;
      const lines = box.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
      const price = lines.find((l) => /^[^\d\s+−-]{0,3}[\d.,]+$/.test(l) && /\d/.test(l));
      const change = lines.find((l) => /^[+−-][\d.,]+%$/.test(l));
      const pi = lines.indexOf(price);
      if (!price || pi < 2) continue;
      const changeEl = [...box.querySelectorAll('*')].find((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim() === change));
      const line = [...box.querySelectorAll('svg path')].find((p) => p.getAttribute('stroke') && p.getAttribute('stroke') !== 'none');
      const vb = (line && line.ownerSVGElement.getAttribute('viewBox') || '').split(/\s+/).map(Number);
      out.push({
        box,
        name: lines[pi - 2],
        ticker: lines[pi - 1],
        price,
        change: change || '',
        color: changeEl ? rgbHex(getComputedStyle(changeEl).color) : '',
        logo: img.src,
        chart: line && vb.length === 4 && vb[2] > 0 && vb[3] > 0 ? { d: line.getAttribute('d'), w: vb[2], h: vb[3] } : null,
      });
    }
    return out.map(({ box, ...s }) => s);
  }

  function rgbHex(c) {
    const m = (c.match(/\d+/g) || []).slice(0, 3).map(Number);
    return m.length === 3 ? '#' + m.map((n) => n.toString(16).padStart(2, '0')).join('') : '';
  }

  function largeUrl(url) {
    try {
      const u = new URL(url);
      if (!/(^|\.)twimg\.com$/.test(u.hostname) || !/\/(media|\w*video_thumb)\//.test(u.pathname)) return url;
      u.searchParams.set('name', 'large');
      return u.href;
    } catch (_) {
      return url;
    }
  }

  // Compressed image blobs for the share card, kept so a hover can prefetch them.
  const blobCache = new Map();
  function imageBlob(url) {
    return memo(blobCache, url, () => {
      const get = async (u) => {
        const r = await bg({ type: 'fetch', url: u });
        return b64ToBlob(r.b64, r.mime);
      };
      const big = largeUrl(url);
      return big === url ? get(url) : get(big).catch(() => get(url));
    }, 60);
  }

  async function loadImage(url) {
    return createImageBitmap(await imageBlob(url));
  }

  function pageTheme() {
    const m = (getComputedStyle(document.body).backgroundColor.match(/\d+/g) || []).map(Number);
    if (m.length < 3 || (m.length > 3 && m[3] === 0)) return 'light';
    if (m[0] + m[1] + m[2] > 600) return 'light';
    return m[2] > 30 ? 'dim' : 'dark';
  }

  // Translations can target a language other than X's interface language.
  // Grok can also omit the text language, so an explicit original-text control
  // identifies those translations without treating every changed text as one.
  const baseLang = (l) => (l || '').toLowerCase().split('-')[0];
  function pageTranslation(article, t) {
    const texts = TweetPage.textElements(article);
    const quoteScopes = [...new Set(texts.map((element) => element.closest('div[role="link"]')).filter(Boolean))];
    const one = (tweet, scope) => {
      if (!tweet || !tweet.lang || !scope) return tweet;
      const inScope = (element) => (element.closest('div[role="link"]') || article) === scope;
      const hasTranslation = [...scope.querySelectorAll('button, [role="button"], [data-testid]')]
        .some((element) => inScope(element) &&
          (element.getAttribute('data-testid') === 'tweet-text-show-original-link' ||
            /^(show original|显示原文|顯示原文|原文を表示)$/i.test(element.textContent.trim())));
      const translatedTexts = texts.filter(inScope).filter((element) => {
        const shownLanguage = element.getAttribute('lang');

        return (shownLanguage && baseLang(shownLanguage) !== baseLang(tweet.lang)) ||
          (hasTranslation && domText(element) !== tweet.text);
      });
      const translatedText = translatedTexts.map(domText).filter(Boolean).pop();

      return translatedText ? { ...tweet, text: translatedText, links: [], translatedFrom: tweet.lang } : tweet;
    };
    const main = one(t, article);
    let quote = one(t.quote, quoteScopes[0]);
    if (quote && quote.quote) quote = { ...quote, quote: one(quote.quote, quoteScopes[1]) };

    return { ...main, quote };
  }

  async function renderTweet(article) {
    const model = pageTranslation(article, await tweetModel(article));
    return TwsCard.render(model, { theme: pageTheme(), loadImage });
  }

  // ---------- threads ----------
  // A thread is the author's chain of replies to themself. Starting from the
  // clicked post: climb to the post it answers while that's by the same author,
  // then follow the author's own reply below each post.
  const sameUser = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const handleOf = (t) => (t && t.user && t.user.handle) || '';
  const byId = (a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

  function selfReply(t) {
    let best = null;
    for (const c of models.values()) {
      if (c.replyTo === t.id && sameUser(handleOf(c), handleOf(t)) && (!best || byId(c, best) < 0)) best = c;
    }
    return best;
  }

  function chainOf(id) {
    const start = models.get(id);
    if (!start) return [];
    const up = [];
    for (let t = start; t && up.length < 500;) {
      up.unshift(t);
      if (!t.replyTo || !sameUser(t.replyToUser, handleOf(t))) break;
      t = models.get(t.replyTo);
    }
    const chain = up;
    for (let t = selfReply(start); t && chain.length < 500 && !chain.includes(t); t = selfReply(t)) chain.push(t);
    return chain;
  }

  // Is this post (as far as we know) part of a thread?
  function inThread(id) {
    const t = models.get(id);
    if (!t) return false;
    if (t.replyTo && sameUser(t.replyToUser, handleOf(t))) return true;
    if (t.selfThread) return true;
    return !!selfReply(t);
  }

  // Load what's missing at either end: the start (the post the first one
  // answers) and the rest (each request returns the author's next replies).
  async function loadThread(id) {
    const asked = new Set();
    let chain = chainOf(id);
    for (let i = 0; i < 40; i++) {
      const head = chain[0], tail = chain[chain.length - 1];
      let next = null;
      if (head && head.replyTo && sameUser(head.replyToUser, handleOf(head)) && !asked.has(head.id)) next = head.id;
      else if (tail && !asked.has(tail.id)) next = tail.id;
      if (!next) break;
      asked.add(next);
      const ok = await conversation(next);
      if (!ok && next === id) break; // the API isn't available; use what we have
      chain = chainOf(id);
    }
    return chain;
  }

  async function renderThread(article) {
    const info = tweetInfo(article);
    const chain = await loadThread(info.id);
    if (chain.length < 2) return renderTweet(article);
    const posts = await Promise.all(chain.map(async (t) => {
      if (t.article && !hasBody(t)) {
        await fullArticle(t.id);
        if (hasBody(models.get(t.id))) t = models.get(t.id);
      }
      const visibleArticle = t.id === info.id ? article :
        TweetPage.articles()
          .find((element) => tweetInfo(element).id === t.id);

      return visibleArticle ? pageTranslation(visibleArticle, finish(t)) : finish(t);
    }));
    return TwsCard.renderThread(posts, { theme: pageTheme(), loadImage });
  }

  let rendering = false;
  function shareTweet(btn) {
    const article = btn.closest('article');
    if (!article || rendering) return;

    rendering = true;
    const thread = inThread(tweetInfo(article).id);
    work(btn, async () => {
      // Pass the pending render as a promise so the write keeps the click's user activation.
      const png = thread ? renderThread(article) : renderTweet(article);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      engage(article);
    }).finally(() => { rendering = false; });
  }

  // ---------- prefetch on hover ----------
  // Resting the pointer on a photo or tweet for a moment starts the downloads
  // its button needs, so the click itself is (nearly) instant. Scrolling past
  // doesn't count: the pointer has to stay put.
  async function prefetchTweet(article) {
    const model = await tweetModel(article);
    for (const u of TwsCard.imageUrls(model)) imageBlob(u).catch(() => {});
  }

  let hoverTimer = 0;
  let hoverTarget = null;
  document.addEventListener('mouseover', (e) => {
    if (retired || !(e.target instanceof Element)) return;
    const host = e.target.closest('.tws-host');
    const target = (host && host.querySelector(':scope > .tws-copy') && host) ||
      e.target.closest('article[data-testid="tweet"]');
    if (target === hoverTarget) return;
    hoverTarget = target;
    clearTimeout(hoverTimer);
    if (!target) return;
    hoverTimer = setTimeout(() => {
      if (target.matches('article')) prefetchTweet(target).catch(() => {});
      else {
        const src = hostImageSrc(target);
        if (src) imagePng(src).catch(() => {});
        const article = target.closest('article');
        if (article) prefetchTweet(article).catch(() => {});
      }
    }, 200);
  }, { passive: true });
})();
