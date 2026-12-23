/* global AudioContext, CustomEvent, addEventListener, clearInterval, dispatchEvent, document, innerHeight, innerWidth, matchMedia, removeEventListener, requestAnimationFrame, setInterval, setTimeout */
const counts = [["00:16:10", 0, 0, 0], ["00:31:10", 0, 0, 0], ["00:46:10", 0, 0, 0], ["01:01:11", 5, 0, 0], ["01:16:11", 10, 0, 0], ["01:31:11", 13, 1, 3], ["01:46:11", 16, 1, 3], ["02:01:11", 18, 1, 3], ["02:16:11", 27, 1, 3], ["02:31:11", 31, 2, 5], ["02:46:11", 35, 4, 11], ["03:01:11", 39, 4, 11], ["03:16:11", 43, 5, 12], ["03:31:11", 48, 5, 12], ["03:46:12", 49, 7, 14], ["04:01:11", 51, 8, 17], ["04:16:11", 56, 8, 17], ["04:31:11", 58, 9, 18], ["04:46:12", 58, 12, 22], ["05:01:11", 60, 13, 23], ["05:16:12", 62, 13, 23], ["05:31:13", 66, 13, 23], ["05:46:12", 66, 15, 27], ["06:01:12", 71, 15, 27], ["06:16:12", 78, 15, 27], ["06:31:12", 78, 18, 34], ["06:39:15", 78, 19, 35]];
const $ = (id) => document.getElementById(id);
const sign = $('sign');
function flip(broken) {
  sign.textContent = broken ? '+' : '−';
  sign.setAttribute('aria-pressed', String(broken));
  sign.setAttribute('aria-label', broken ? 'Repair the code: change the plus back to a minus' : 'Break the code: change the minus to a plus');
  $('verdict').textContent = broken ? 'fails: expected 1 to be +0' : 'passes';
  $('verdict').classList.toggle('fails', broken);
}
let touched = false;
sign.addEventListener('click', () => { touched = true; flip(sign.getAttribute('aria-pressed') !== 'true'); });

const still = matchMedia('(prefers-reduced-motion: reduce)');
const stage = $('stage'), paper = $('paper'), lines = [...$('log').children];
const seconds = (t) => t.split(':').reduce((sum, n) => sum * 60 + Number(n), 0);
const times = lines.map((li) => seconds(li.querySelector('time').textContent));
const first = seconds(counts[0][0]), last = seconds(counts.at(-1)[0]);
const clamp = (n) => Math.min(1, Math.max(0, n));
const smooth = (n) => n * n * (3 - 2 * n);
// One row of headstones. They light up as the night's bugs are caught.
const yard = $('yard');
const headstones = Array.from({ length: 9 }, (_, i) => {
  const stone = document.createElement('i');
  stone.style.cssText = `left:${(i + .1) / 9 * 100}%;--tall:${[1, .86, 1.08, .94][(i * 7) % 4]}`;
  stone.style.backgroundImage = `url(graves/small-${i * 5 % 8 + 1}.webp)`;
  stone.style.rotate = `${[-2, 1.5, 0, 2, -1][i * 3 % 5]}deg`;
  yard.append(stone);
  return stone;
});
// The sky from midnight to morning: top, middle, horizon.
const skies = [[0, [13, 15, 24], [18, 19, 29], [27, 25, 34]], [.45, [32, 42, 66], [66, 66, 88], [150, 98, 82]], [1, [127, 163, 187], [205, 185, 166], [240, 185, 131]]];
function sky(light) {
  const to = skies.findIndex(([at]) => light <= at) || 1, [a, ...from] = skies[to - 1], [b, ...next] = skies[to];
  const mixed = from.map((colour, i) => `rgb(${colour.map((v, k) => Math.round(v + (next[i][k] - v) * (light - a) / (b - a))).join()})`);
  return `linear-gradient(${mixed[0]}, ${mixed[1]} 55%, ${mixed[2]})`;
}
let fed = 0, waiting = false;

// The press is made in the browser: no sound files, and silent until someone asks for it.
// A dot-matrix printer: pins strike in quick bursts as the head crosses, then the paper steps up.
function sample(audio, length, value) {
  const buffer = audio.createBuffer(1, Math.ceil(audio.sampleRate * length), audio.sampleRate), data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = value(i / audio.sampleRate, i);
  return buffer;
}
function sweep(audio, length) {
  const rate = 620 + Math.random() * 60, letters = Array.from({ length: Math.ceil(length * 48) }, () => Math.random() < .16 ? 0 : .55 + Math.random() * .45);
  return sample(audio, length, (t) => {
    const since = t % (1 / rate), edge = Math.min(1, t / .006, (length - t) / .01);
    const pin = Math.exp(-since * 2600) * (Math.sin(since * 2 * Math.PI * 3400) + .6 * Math.sin(since * 2 * Math.PI * 5300) + .7 * (Math.random() * 2 - 1));
    return pin * (letters[Math.floor(t * 48)] ?? 0) * edge;
  });
}
const click = (audio) => sample(audio, .014, (t) => (Math.random() * 2 - 1) * Math.exp(-t * 520));
const tear = (audio) => sample(audio, .42, (t) => (Math.random() * 2 - 1) * (.35 + .65 * Math.random() ** 6) * Math.min(1, t / .05) * Math.min(1, (.42 - t) / .03) * (.4 + t * 1.5));
function emit(audio, at, buffer, loud, above) {
  const source = audio.createBufferSource(), cut = audio.createBiquadFilter(), gain = audio.createGain();
  source.buffer = buffer; cut.type = 'highpass'; cut.frequency.value = above; gain.gain.value = loud;
  source.connect(cut).connect(gain).connect(audio.destination); source.start(at);
}
const feed = (audio, at, steps) => { for (let i = 0; i < steps; i++) emit(audio, at + i * .017, click(audio), .2, 2200); };
const noises = {
  row(audio, at) { emit(audio, at, sweep(audio, .15), .17, 900); feed(audio, at + .16, 3); },
  line(audio, at) { emit(audio, at, sweep(audio, .26), .2, 900); feed(audio, at + .27, 4); },
  done(audio, at) { feed(audio, at, 16); emit(audio, at + .3, tear(audio), .3, 1500); },
};
const lengths = { row: .215, line: .34, done: 0 };
let audio, loud = false, lastRow = 0, lastShown = 0, finished = false, quietUntil = 0;
function play(name) {
  dispatchEvent(new CustomEvent('press-noise', { detail: name }));
  if (!loud || (name !== 'done' && audio.currentTime < quietUntil)) return;
  quietUntil = audio.currentTime + lengths[name];
  noises[name](audio, audio.currentTime);
}
$('sound').addEventListener('click', async () => {
  audio ??= new AudioContext();
  loud = !loud;
  if (loud) { await audio.resume(); noises.line(audio, audio.currentTime); }
  $('sound').textContent = loud ? 'Mute' : 'Play sound';
  $('sound').setAttribute('aria-pressed', String(loud));
});

function draw() {
  waiting = false;
  const high = innerHeight, wide = innerWidth, phone = wide < 800;
  const p = clamp(-stage.getBoundingClientRect().top / (stage.offsetHeight - high));
  const night = clamp((p - .12) / .67), lift = smooth(clamp((p - .84) / .13));
  stage.style.setProperty('--hook', 1 - clamp(p / .09));
  stage.style.setProperty('--watch', clamp((p - .08) / .05) * (1 - clamp(lift * 2)));
  stage.style.setProperty('--lift', lift);
  stage.dataset.act = p < .07 ? 'hook' : p < .86 ? 'night' : 'morning';

  const now = first + night * (last - first);
  $('clock').textContent = [now / 3600, now / 60 % 60].map((n) => String(Math.floor(n)).padStart(2, '0')).join(':');
  const [, judged, prs, killed] = counts.findLast(([t]) => seconds(t) <= now + 1) ?? counts[0];
  $('judged').textContent = judged; $('prs').textContent = prs; $('prword').textContent = prs === 1 ? 'pull request' : 'pull requests'; $('killed').textContent = killed;
  const shown = times.filter((t) => t <= now + 1).length, keep = phone ? 3 : 5;
  lines.forEach((li, i) => { li.hidden = i >= shown || i < shown - keep; li.classList.toggle('new', i === shown - 1); });

  const ratio = 1345 / 1600, floor = high - 22;
  const width = phone ? wide * .88 : Math.min(wide * .46, (floor - 90) / ratio);
  const full = width * ratio;
  const peek = phone ? 46 : Math.min(full, high * .27);
  // The press feeds one text line at a time.
  const want = peek + (full + 14 - peek) * night;
  const out = Math.round(want / 9) * 9 * fed;
  if (shown > lastShown && p > .1) play('line');
  else if (Math.round(want / 9) > lastRow && p > .1) play('row');
  if (lift > .02 && !finished) play('done');
  lastShown = shown; lastRow = Math.round(want / 9); finished = lift > .02;
  const x = phone ? (wide - width) / 2 : wide - width - Math.max(24, wide * .045);
  const grown = Math.min(wide * .94, (high - 56) / ratio) / width;
  const scale = 1 + (grown - 1) * lift;
  const endX = (wide - width * scale) / 2, endY = (high - full * scale) / 2;
  headstones.forEach((stone, i) => stone.classList.toggle('dead', p > .1 && killed >= (i + 1) / 9 * 35));
  document.querySelector('.scene').style.background = sky(.45 * smooth(clamp((night - .55) / .45)) + .55 * lift);
  const ground = phone ? floor - out : floor;
  const room = phone ? 84 : Math.min(168, high - 22 - document.querySelector('.hook').offsetTop - document.querySelector('.hook').offsetHeight - 18);
  const left = phone ? x : Math.max(16, wide * .045), plot = phone ? width : x - left - 34;
  yard.style.cssText = `left:${left}px;width:${plot}px;top:${ground}px;--room:${Math.max(56, Math.min(room, plot * .2))}px;opacity:${1 - clamp(lift * 2)}`;
  // The moon keeps to the empty sky right of the first headline line, and sets before the paper reaches it.
  const line = document.querySelector('.hook h1 span'), top = document.querySelector('.hook').offsetTop;
  const size = phone ? 34 : Math.min(150, line.offsetHeight * 1.05), sheet = floor - out;
  const moonX = phone ? wide - 54 : x + width - size - wide * .02 - wide * .1 * night, moonY = phone ? 18 : top + (line.offsetHeight - size) / 2;
  const clear = phone ? 1 - clamp((night - .6) / .2) : clamp((sheet - moonY - size) / 60);
  $('moon').style.cssText = `width:${size}px;height:${size}px;transform:translate(${moonX}px, ${moonY}px);opacity:${clear * (1 - clamp(lift * 3))}`;
  const sun = Math.min(150, wide * .16);
  $('sun').style.cssText = `width:${sun}px;height:${sun}px;transform:translate(${wide * .045}px, ${high - high * .62 * lift}px);opacity:${clamp(lift * 4)}`;
  paper.style.width = `${width}px`;
  paper.style.transform = `translate(${x + (endX - x) * lift}px, ${floor - out + (endY - floor + out) * lift}px) scale(${scale})`;
}
const queue = () => { if (!waiting) { waiting = true; requestAnimationFrame(draw); } };

function start() {
  const moving = !still.matches;
  document.documentElement.classList.toggle('moving', moving);
  $('sound').hidden = !moving;
  if (!moving) {
    removeEventListener('scroll', queue); removeEventListener('resize', queue);
    lines.forEach((li) => { li.hidden = false; li.classList.remove('new'); });
    paper.removeAttribute('style'); stage.removeAttribute('style'); document.querySelector('.scene').removeAttribute('style'); delete stage.dataset.act;
    $('clock').textContent = '06:39'; $('judged').textContent = 78; $('prs').textContent = 19; $('killed').textContent = 35;
    return;
  }
  addEventListener('scroll', queue, { passive: true }); addEventListener('resize', queue);
  let row = 0;
  const rise = setInterval(() => { fed = ++row / 8; draw(); if (row === 8) clearInterval(rise); }, 110);
  draw();
  setTimeout(() => { if (!touched) flip(true); }, 2200);
}
still.addEventListener('change', start);
start();
