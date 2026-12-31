// Scrolling video rows. Reads examples/1.mp4, 2.mp4 ... 12.mp4 (skips any that don't exist).
(async function () {
  const found = (await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const url = '/examples/' + (i + 1) + '.mp4';
    try { return (await fetch(url, { method: 'HEAD' })).ok ? url : null; } catch (e) { return null; }
  }))).filter(Boolean);
  if (!found.length) return;

  const style = document.createElement('style');
  style.textContent = `
  .bb-wall{margin:44px 0;overflow:hidden;text-align:center;-webkit-mask-image:linear-gradient(90deg,transparent,#000 8%,#000 92%,transparent);mask-image:linear-gradient(90deg,transparent,#000 8%,#000 92%,transparent)}
  .bb-wall h2{margin:0 0 18px;font-size:clamp(22px,3vw,34px)}
  .bb-row{display:flex;width:max-content;margin-bottom:14px;animation:bbScroll var(--t) linear infinite}
  .bb-row.back{animation-direction:reverse}
  .bb-row:hover{animation-play-state:paused}
  .bb-row video{width:clamp(220px,24vw,340px);aspect-ratio:16/9;object-fit:cover;border-radius:18px;margin-right:14px;background:#11111c;border:1px solid rgba(196,181,253,.2)}
  @keyframes bbScroll{to{transform:translateX(-50%)}}
  @media(prefers-reduced-motion:reduce){.bb-row{animation:none}}`;
  document.head.appendChild(style);

  const wall = document.createElement('div');
  wall.className = 'bb-wall';
  wall.innerHTML = '<h2>Made to move</h2>';

  // Only play what is on screen, so the page stays fast
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const watcher = new IntersectionObserver(entries => entries.forEach(({ target, isIntersecting }) => {
    if (!isIntersecting) return target.pause();
    if (!target.src) target.src = target.dataset.src;
    if (!still) target.play().catch(() => {});
  }), { rootMargin: '150px' });

  [false, true].forEach(back => {
    let list = back ? [...found].reverse() : [...found];
    while (list.length < 6) list = list.concat(list);
    const row = document.createElement('div');
    row.className = 'bb-row' + (back ? ' back' : '');
    row.style.setProperty('--t', list.length * 7 + 's');
    list.concat(list).forEach(url => {   // doubled so the loop has no gap
      const v = document.createElement('video');
      v.muted = v.loop = v.playsInline = true;
      v.preload = 'metadata';
      v.dataset.src = url;
      if (still) v.src = url;
      row.appendChild(v);
      watcher.observe(v);
    });
    wall.appendChild(row);
  });

  const hero = document.querySelector('.va-home-hero');   // home page
  const plans = document.querySelector('main .plans');     // pricing page
  if (hero) hero.after(wall);
  else if (plans) plans.after(wall);
})();
