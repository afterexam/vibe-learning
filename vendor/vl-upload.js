// Shared bounded-concurrency attachment upload pool for home.html and template.html.
// Served at /_vendor/vl-upload.js with Cache-Control: no-cache.
(() => {
  'use strict';

  const DEFAULT_CONCURRENCY = 4;
  const MAX_CONCURRENCY = 6;

  function clampConcurrency(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1) return DEFAULT_CONCURRENCY;
    return Math.min(MAX_CONCURRENCY, Math.floor(n));
  }

  // Bounded work-stealing pool: starts the next item as soon as any worker finishes.
  // Rejections from individual workers are caught so remaining items continue unaffected.
  async function runPool(items, worker, concurrency) {
    const list = Array.isArray(items) ? items : [...(items || [])];
    if (!list.length) return [];
    const limit = Math.min(clampConcurrency(concurrency), list.length);
    const results = new Array(list.length);
    let next = 0;

    async function runWorker() {
      while (true) {
        const idx = next++;
        if (idx >= list.length) return;
        try {
          results[idx] = { status: 'fulfilled', value: await worker(list[idx], idx) };
        } catch (reason) {
          results[idx] = { status: 'rejected', reason };
        }
      }
    }

    const workers = [];
    for (let i = 0; i < limit; i++) workers.push(runWorker());
    await Promise.all(workers);
    return results;
  }

  // 压小：最长边 1600，转成 JPEG，太大就再降质量（服务端一次最多收约 1MB）
  function shrinkImage(file) {
    return new Promise((ok, bad) => {
      const url = URL.createObjectURL(file);
      const im = new Image();
      im.onload = () => {
        URL.revokeObjectURL(url);
        const k = Math.min(1, 1600 / Math.max(im.naturalWidth, im.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(im.naturalWidth * k));
        c.height = Math.max(1, Math.round(im.naturalHeight * k));
        const g = c.getContext('2d');
        g.fillStyle = '#fff';
        g.fillRect(0, 0, c.width, c.height);
        g.drawImage(im, 0, 0, c.width, c.height);
        let q = 0.88;
        let d = c.toDataURL('image/jpeg', q);
        while (d.length > 900000 && q > 0.4) {
          q -= 0.12;
          d = c.toDataURL('image/jpeg', q);
        }
        if (d.length > 900000) {
          const c2 = document.createElement('canvas');
          c2.width = Math.round(c.width / 2);
          c2.height = Math.round(c.height / 2);
          c2.getContext('2d').drawImage(c, 0, 0, c2.width, c2.height);
          d = c2.toDataURL('image/jpeg', 0.8);
        }
        ok(d);
      };
      im.onerror = () => {
        URL.revokeObjectURL(url);
        bad(new Error('读不了这张图'));
      };
      im.src = url;
    });
  }

  function formatBatchError(counts) {
    const decode = counts.decodeFailed || 0;
    const imgUp = counts.imgUploadFailed || 0;
    const fileUp = counts.fileUploadFailed || 0;
    const total = decode + imgUp + fileUp;
    if (total === 0) return '';
    if (total === 1) {
      if (decode === 1) return '有一张图读不了，跳过了。';
      if (imgUp === 1) return '有一张图没传上去，再试一次。';
      return '有一个文件没传上去，再试一次。';
    }
    const parts = [];
    if (decode > 0) parts.push('有 ' + decode + ' 张图读不了');
    if (imgUp > 0) parts.push('有 ' + imgUp + ' 张图没传上去');
    if (fileUp > 0) parts.push('有 ' + fileUp + ' 个文件没传上去');
    if (decode === total) return parts[0] + '，跳过了。';
    return parts.join('，') + '，再试一次。';
  }

  let activeBatches = 0;

  async function uploadBatch(rawFiles, opts) {
    const {
      isBalanced = false,
      fileExt,
      fileMax = 20 << 20,
      imgMax = 10,
      canUpload = () => true,
      uploadUrl = '/api/upload',
      getList,
      setList,
      newId = () => Math.random().toString(36).slice(2, 10),
      render = () => {},
      notify = () => {},
      clearOnStart = false,
      concurrency = DEFAULT_CONCURRENCY,
      shrink = shrinkImage,
      fetchImpl = (url, init) => fetch(url, init),
    } = opts || {};

    let files = [...(rawFiles || [])].filter(Boolean);
    const isImg = (f) => /^image\//.test((f && f.type) || '');
    // 文件（PDF、Word、压缩包……）只有均衡模式收
    const nonImg = files.filter((f) => !isImg(f));
    let warn = '';
    if (nonImg.length) {
      if (!isBalanced) warn = '只有均衡模式能读附件（PDF、Word、压缩包……），先在模式菜单里切到均衡。';
      else if (fileExt && nonImg.some((f) => !fileExt.test((f && f.name) || ''))) warn = '有的文件类型读不了，跳过了。';
      else if (nonImg.some((f) => (f && f.size) > fileMax)) warn = '一个文件最多 20 MB，太大的跳过了。';
    }
    files = files.filter((f) => isImg(f) || (isBalanced && (!fileExt || fileExt.test((f && f.name) || '')) && f.size > 0 && f.size <= fileMax));
    if (!files.length) {
      if (warn) notify(warn);
      return { uploaded: 0, failed: 0 };
    }
    if (!canUpload()) {
      notify('没连上本机服务，不能附图。');
      return { uploaded: 0, failed: 0 };
    }
    const many = isBalanced ? ' 个附件' : ' 张图';
    const room = imgMax - getList().length;
    if (room <= 0) {
      notify('一次最多附 ' + imgMax + many + '。');
      return { uploaded: 0, failed: 0 };
    }
    const initialMsg = files.length > room ? '一次最多附 ' + imgMax + many + '，多的没加上。' : warn;
    if (initialMsg) notify(initialMsg);
    else if (clearOnStart && activeBatches === 0) notify('');

    // 按原始选择顺序一次性分配占位条目，确保渲染顺序与提交顺序严格一致
    const jobs = files.slice(0, room).map((file) => {
      const img = isImg(file);
      const entry = img
        ? { id: newId(), src: '', name: '', fname: file.name || '' }
        : { id: newId(), src: '', name: '', file: true, fname: file.name };
      return { file, img, entry };
    });

    setList(getList().concat(jobs.map((j) => j.entry)));
    render();

    const isStillPresent = (entry) => getList().includes(entry);
    const counts = { decodeFailed: 0, imgUploadFailed: 0, fileUploadFailed: 0 };
    let uploaded = 0;

    function handleFailure(entry, kind) {
      if (!isStillPresent(entry)) return;
      setList(getList().filter((y) => y !== entry));
      render();
      counts[kind] += 1;
      const msg = formatBatchError(counts);
      if (msg) notify(msg);
    }

    activeBatches += 1;
    try {
      await runPool(jobs, async ({ file, img, entry }) => {
        if (!isStillPresent(entry)) return;

        if (!img) {
          // 文件不压：原样字节传上去，原名放在 X-Filename 头里
          try {
            const r = await fetchImpl(uploadUrl, {
              method: 'POST',
              cache: 'no-store',
              headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) },
              body: file,
            });
            const j = r && r.ok ? await r.json() : null;
            if (!j || !j.name) throw new Error('upload_failed');
            if (!isStillPresent(entry)) return;
            entry.name = j.name;
            entry.fname = j.fname || file.name;
            uploaded += 1;
            render();
          } catch {
            handleFailure(entry, 'fileUploadFailed');
          }
          return;
        }

        let dataUrl;
        try {
          dataUrl = await shrink(file);
        } catch {
          handleFailure(entry, 'decodeFailed');
          return;
        }
        if (!isStillPresent(entry)) return;
        entry.src = dataUrl;
        render();

        try {
          const r = await fetchImpl(uploadUrl, {
            method: 'POST',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: entry.src }),
          });
          const j = r && r.ok ? await r.json() : null;
          if (!j || !j.name) throw new Error('upload_failed');
          if (!isStillPresent(entry)) return;
          entry.name = j.name;
          uploaded += 1;
          render();
        } catch {
          handleFailure(entry, 'imgUploadFailed');
        }
      }, concurrency);
    } finally {
      activeBatches -= 1;
    }

    return {
      uploaded,
      failed: counts.decodeFailed + counts.imgUploadFailed + counts.fileUploadFailed,
    };
  }

  const api = {
    DEFAULT_CONCURRENCY,
    runPool,
    shrinkImage,
    uploadBatch,
    formatBatchError,
  };

  if (typeof globalThis !== 'undefined') globalThis.VLUpload = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
