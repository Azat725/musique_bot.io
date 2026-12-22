// Small, temporary ink marks. Each path is drawn in a 40 × 32 box.
const marks = {
  classic: ['M20 3a13 13 0 1 0 .1 0M20 7a9 9 0 1 0 .1 0M20 13a3 3 0 1 0 .1 0', 'scale(.35)', 'scale(1.3)'],
  loving: ['M20 27C-6 10 14 0 20 11C26 0 46 10 20 27Z', 'scale(.5)', 'translateY(-13px) scale(1.1)'],
  navy: ['M12 23V8l16-4v15M12 12l16-4M12 23a4 3 0 1 1-4-3h4M28 19a4 3 0 1 1-4-3h4', 'rotate(-18deg)', 'translate(7px,-15px) rotate(12deg)'],
  noir: ['M3 5H37V27H3ZM3 10H37M3 22H37M20 10V22M7 7h2m5 0h2m6 0h2m5 0h2M7 25h2m5 0h2m6 0h2m5 0h2', 'translateX(12px)', 'translateX(-12px)'],
  bordo: ['M10 4H30C34 24 6 24 10 4ZM10 11Q16 7 21 11T30 11M20 19V28M13 28H27', 'rotate(-16deg)', 'rotate(11deg)'],
  green: ['M5 24a15 15 0 0 1 30 0M20 24 31 13M10 22H7M12 14l-2-2M20 12V9M30 22h3', 'rotate(-42deg)', 'rotate(8deg)'],
  richesse: ['M20 2Q21 15 32 16Q21 17 20 30Q19 17 8 16Q19 15 20 2ZM32 3v7m-3-3h6', 'scale(.3) rotate(-60deg)', 'scale(1.15) rotate(30deg)'],
  obsidian: ['M6 12 14 4H26L34 12 20 29ZM6 12H34M14 4 17 12 20 29 24 12 26 4', 'scaleX(.2)', 'scaleX(1.15)'],
  terracotta: ['M3 23H37M7 27H30M10 23a10 10 0 0 1 20 0M20 4v4M7 10l3 3M33 10l-3 3', 'translateY(-7px)', 'translateY(6px)'],
  tuscan: ['M6 28Q24 18 32 5M14 23Q3 16 6 10Q16 12 14 23M21 18Q15 9 21 4Q26 10 21 18M19 20Q27 14 35 19Q28 26 19 20', 'rotate(27deg)', 'rotate(-14deg)'],
  ussr: ['M20 2 24 12 35 12 26 19 29 30 20 23 11 30 14 19 5 12 16 12Z', 'scale(1.7) rotate(-24deg)', 'scale(.85)'],
  ddr: ['M4 26V9H21V26ZM12 26 22 6 32 26ZM29 6a7 7 0 1 0 .1 0', 'translateX(-8px) scaleX(.55)', 'translateX(3px)'],
  eighties: ['M3 16H9L14 5 21 27 26 10 30 16H37M5 22h4M29 22h6', 'scaleY(.15)', 'scaleY(1.3)'],
  depression: ['M3 5H37V12Q30 16 37 20V27H3V20Q10 16 3 12ZM26 6V9M26 13V16M26 20V23M11 12H21M11 16H19M11 20H21', 'rotate(-15deg) scale(1.4)', 'rotate(-8deg) scale(.9)'],
};

const surfaces = '.nav__item,.card,.side-b__play,.btn,.play-btn,.tile';
function scatter(button, rect) {
  const depth = parseFloat(getComputedStyle(button, '::after').opacity);
  if (!depth || button.classList.contains('snow-cleared')) return;
  button.classList.add('snow-cleared');
  setTimeout(() => button.classList.remove('snow-cleared'), 850);
  for (let i = 0; i < 9; i++) {
    const bit = document.createElement('i');
    bit.className = 'snow-bit';
    bit.style.left = rect.left + rect.width * (.14 + i * .09) + 'px';
    bit.style.top = rect.top + 'px';
    bit.style.opacity = depth;
    bit.style.setProperty('--drift', (Math.random() - .5) * 44 + 'px');
    bit.style.animationDuration = 450 + Math.random() * 350 + 'ms';
    document.body.append(bit);
    setTimeout(() => bit.remove(), 850);
  }
}

document.addEventListener('click', event => {
  const button = event.target.closest?.(surfaces);
  if (!button || button.disabled || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const theme = document.documentElement.dataset.theme;
  if (theme !== 'winter' && !button.matches('.side-b__play,.play-btn')) return;
  const rect = button.getBoundingClientRect();
  if (theme === 'winter') {
    if (document.getElementById('winter-snow')) scatter(button, rect);
    return;
  }
  const [path, from, to] = marks[theme] || marks.classic;
  const mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  mark.setAttribute('aria-hidden', 'true');
  mark.setAttribute('viewBox', '0 0 40 32');
  mark.classList.add('theme-mark');
  mark.style.left = Math.max(12, Math.min(innerWidth - 34, rect.left + rect.width / 2 - 11)) + 'px';
  mark.style.top = (rect.top < 30 ? rect.bottom + 4 : rect.top - 22) + 'px';
  mark.style.setProperty('--from', from);
  mark.style.setProperty('--to', to);
  mark.innerHTML = `<path d="${path}"/>`;
  document.querySelector('.theme-mark')?.remove();
  document.body.append(mark);
  setTimeout(() => mark.remove(), 450);
}, true);
