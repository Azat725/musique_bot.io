// The screen stays mounted when a cabinet changes. All dimensions are in the same 360 × 248 viewBox.
const rect = (x, y, w, h, r, color) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${color}"/>`;
const circle = (x, y, r, color) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}"/>`;
const path = (d, color) => `<path d="${d}" fill="${color}"/>`;
const line = (d, color, width = 2) => `<path d="${d}" stroke="${color}" stroke-width="${width}" stroke-linecap="round" fill="none"/>`;
const repeat = (count, draw) => Array.from({ length: count }, (_, i) => draw(i)).join('');
const brass = '#d6af6c', brown = '#3a251b', chrome = '#d6d6c9', ink = '#222425';
function dial(x, y, radius, trim = brass, angle = -32) {
  return `<g transform="translate(${x} ${y}) rotate(${angle})">${circle(0, 0, radius + 2, ink)}
    ${circle(0, 0, radius, trim)}${circle(0, 0, radius - 3, '#383734')}
    ${repeat(10, i => `<path transform="rotate(${i * 36})" d="M0 ${3 - radius}v2" stroke="${trim}"/>`)}
    ${line(`M0 1V${5 - radius}`, chrome, 2.5)}</g>`;
}
const cabinets = {
  ussr: {
    glass: [54, 32, 252, 158, 15],
    art: () => rect(31, 228, 298, 12, 3, brown) + rect(16, 13, 328, 220, 14, '#4a291f')
      + rect(20, 17, 320, 211, 10, '#93502f')
      + repeat(4, i => line(`M${24 + i * 4} 30v168 M${336 - i * 4} 30v168`, '#6d3d26', 1))
      + rect(41, 20, 278, 182, 28, brass) + rect(44, 23, 272, 176, 27, brown)
      + rect(62, 205, 236, 19, 3, brown)
      + repeat(40, i => rect(68 + i * 5.7, 207, 2, 15, 1, brass))
      + dial(40, 212, 12) + dial(320, 212, 12, brass, 40)
      + path('M180 206l17 8-17 8-17-8z', '#ac4836') + circle(180, 214, 3, brass),
  },
  us: {
    glass: [48, 40, 264, 151, 26],
    art: () => line('M177 35L104 3M177 35L250 3', '#99948c', 3)
      + path('M165 185h30l6 40 46 9v6H113v-6l46-9z', ink)
      + rect(26, 24, 308, 184, 56, '#a62d20') + rect(31, 27, 298, 174, 51, '#e54c30')
      + rect(40, 33, 280, 165, 46, chrome) + rect(43, 36, 274, 159, 44, ink)
      + rect(107, 197, 146, 21, 10, '#86251b')
      + dial(123, 207, 10, chrome) + dial(237, 207, 10, chrome, 20)
      + repeat(12, i => rect(146 + 6 * i, 204, 3, 6, 1, '#422524')),
  },
  jp: {
    glass: [33, 52, 226, 158, 11],
    art: () => line('M94 48V22Q94 16 102 16H235Q242 16 242 22V48', ink, 8)
      + line('M313 46L186 4', '#8b8f8a', 3) + circle(186, 4, 3, chrome)
      + rect(30, 220, 300, 13, 2, ink) + rect(12, 33, 336, 193, 9, '#c6bea6')
      + rect(14, 35, 330, 187, 7, '#f4e9c9') + rect(21, 41, 250, 179, 18, '#3f4340')
      + rect(277, 41, 60, 178, 4, '#242729')
      + dial(307, 74, 22, chrome) + dial(307, 124, 17, chrome, 26)
      + repeat(11, i => line(`M286 ${154 + i * 5}h42`, '#90928c', 1.5))
      + rect(284, 145, 9, 4, 1, '#ef643e'),
  },
  de: {
    glass: [29, 36, 245, 166, 8],
    art: () => path('M46 212h17l-14 31h-8zM314 212h-17l14 31h8z', brown)
      + rect(5, 14, 350, 208, 4, '#673e26') + rect(10, 20, 340, 196, 1, '#b37645')
      + rect(18, 25, 267, 188, 9, chrome) + rect(21, 28, 261, 182, 10, ink)
      + rect(290, 26, 54, 186, 1, '#cfb38c')
      + repeat(21, i => line(`M294 ${31 + i * 4}h46`, '#513c2e', 2))
      + rect(290, 118, 54, 95, 1, ink) + dial(317, 142, 17, chrome)
      + repeat(5, i => rect(297 + i * 8, 169, 6, 16, 1, i === 0 ? '#a6452e' : chrome))
      + dial(304, 199, 8, chrome) + dial(330, 199, 8, chrome, 23),
  },
  fr: {
    glass: [67, 35, 226, 151, 22],
    art: () => path('M144 193h72l-22 29 66 13-2 6H102l-2-6 66-13z', '#285264')
      + path('M18 49Q19 23 65 18Q180 4 295 18Q341 23 342 49L327 171Q320 204 285 208Q180 219 75 208Q40 204 33 171Z', '#163a4c')
      + path('M24 50Q25 25 69 23Q180 10 291 23Q335 25 336 50L321 168Q313 199 283 201H77Q47 199 39 168Z', '#417c87')
      + rect(56, 25, 248, 171, 43, '#efdfbe') + rect(60, 29, 240, 163, 41, ink)
      + repeat(8, i => line(`M${34 + i} ${54 + i * 9}h11M${326 - i} ${54 + i * 9}h-11`, '#183d45', 3))
      + dial(48, 147, 12) + dial(312, 147, 12, brass, 35)
      + line('M123 201l57 7 57-7', brass, 2.5) + circle(180, 205, 4, '#cf5c36'),
  },
  uk: {
    glass: [69, 31, 222, 149, 17],
    art: () => rect(48, 222, 264, 17, 3, brown)
      + path('M39 232V38Q40 10 70 10H290Q320 10 321 38V232Z', '#3e211b')
      + rect(46, 16, 268, 209, 20, '#633629') + rect(52, 20, 256, 171, 30, '#b28456')
      + rect(59, 23, 242, 164, 28, brown) + rect(83, 193, 194, 28, 5, '#bc9b6c')
      + repeat(5, i => line(`M88 ${197 + 5 * i}h184`, '#563a26', 2))
      + repeat(13, i => line(`M${90 + 15 * i} 195v24`, '#896d47', 2))
      + dial(63, 204, 14) + dial(297, 204, 14, brass, 45)
      + rect(163, 198, 34, 18, 4, brown) + path('M169 203l5 4 6-6 6 6 5-4-3 9h-16z', brass),
  },
};

export const countries = Object.keys(cabinets);
export function tvArt(country) {
  return `<svg viewBox="0 0 360 248" preserveAspectRatio="none" aria-hidden="true">${cabinets[country].art()}</svg>`;
}

export function setCabinet(stage, country) {
  stage.querySelector('.pod-cabinet').innerHTML = tvArt(country);
  const [x, y, w, h, curve] = cabinets[country].glass;
  Object.assign(stage.querySelector('.pod-glass').style, {
    left: x / 3.6 + '%', top: y / 2.48 + '%', width: w / 3.6 + '%', height: h / 2.48 + '%',
    borderRadius: curve + '% / ' + curve * 1.4 + '%',
  });
}
