import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const GENERATOR_FILE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(GENERATOR_FILE), '..');
const OUT = path.join(ROOT, 'profile', 'generated');
const CACHE = path.join(ROOT, 'profile', 'github-cache.json');
const config = JSON.parse(await readFile(path.join(ROOT, 'profile.config.json'), 'utf8'));
// The site's type: Geist for names and prose, Geist Mono for labels and
// numbers. Each SVG embeds only the faces it uses.
const fontData = (file) => readFile(path.join(ROOT, 'fonts', file)).then((bytes) => bytes.toString('base64'));
const FONTS = {
  mono: { family: 'Geist Mono', weight: '400', data: await fontData('GeistMono-latin.woff2') },
  sans: { family: 'Geist', weight: '100 900', data: await fontData('Geist-latin.woff2') },
};
// The same photo as the site's public/author.jpg.
const avatar = (await readFile(path.join(ROOT, 'profile', 'avatar.jpg'))).toString('base64');
const { github, blog, profile, theme: c, motion, effects, layout } = config;
const W = layout.width;
const speed = Math.max(0.05, motion.speed || 1);
const seconds = (value) => `${(value / speed).toFixed(2)}s`;

const esc = (value = '') => String(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const clamp = (value = '', max) => String(value).length > max ? `${String(value).slice(0, max - 1)}…` : String(value);
const compact = (n = 0) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
const dateLong = (value) => new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(value));
const mix = (a, b, t) => `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t).toString(16).padStart(2, '0')).join('')}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const decodeHtml = (value) => value
  .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
  .replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

function wrap(text, max = 42, lines = 2) {
  const source = String(text || 'No description yet.');
  const words = source.split(/\s+/);
  const out = [];
  let line = '';
  for (const [index, word] of words.entries()) {
    if (`${line} ${word}`.trim().length > max && line) {
      out.push(line);
      line = word;
      if (out.length === lines - 1) {
        line = words.slice(index).join(' ');
        break;
      }
    } else line = `${line} ${word}`.trim();
  }
  if (out.length < lines && line) out.push(line);
  const last = out.length - 1;
  if (last >= 0 && out[last].length > max) out[last] = `${out[last].slice(0, max - 1).replace(/[\s,.;:]+\S*$/, '')}…`;
  else if (last >= 0 && out.join(' ').length < source.length) out[last] = `${clamp(out[last], max - 1)}…`;
  return out.slice(0, lines);
}

const UA = 'monochrome-profile-readme';

async function githubJson(endpoint) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': UA };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com${endpoint}`, { headers });
  if (!response.ok) throw Object.assign(new Error(`GitHub API ${response.status}: ${endpoint}`), { status: response.status });
  return response.json();
}

const prevCache = await readFile(CACHE, 'utf8').then(JSON.parse).catch(() => ({}));
const safely = async (label, load, fallback) => {
  try { return await load(); } catch (error) {
    console.warn(`${label} unavailable, using cached value: ${error.message}`);
    return fallback ?? null;
  }
};

async function fetchRank() {
  const response = await fetch(`https://gitista.com/data/${config.rank.country.toLowerCase()}.json`, { headers: { 'User-Agent': UA } });
  if (!response.ok) throw new Error(`gitista HTTP ${response.status}`);
  const json = await response.json();
  const me = json.contributors?.find((entry) => entry.login.toLowerCase() === github.username.toLowerCase());
  if (!me) throw new Error('not listed on gitista');
  return { countryRank: me.countryRank, worldRank: me.worldRank, countryName: json.country.name, total: json.totalContributors };
}

async function fetchCalendar(from, to) {
  const query = from ? `?from=${from}&to=${to}` : '';
  const response = await fetch(`https://github.com/users/${github.username}/contributions${query}`, { headers: { 'User-Agent': `Mozilla/5.0 ${UA}` } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  const counts = new Map();
  for (const match of html.matchAll(/<tool-tip[^>]*\bfor="([^"]+)"[^>]*>\s*(No|\d[\d,]*) contributions?\b/g)) {
    counts.set(match[1], match[2] === 'No' ? 0 : Number(match[2].replaceAll(',', '')));
  }
  const today = new Date().toISOString().slice(0, 10);
  const days = [];
  for (const [tag] of html.matchAll(/<td\b[^>]*data-date="[^"]*"[^>]*>/g)) {
    const attr = (name) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1];
    const id = attr('id');
    const day = attr('data-date');
    if (day && id && counts.has(id) && day <= today) days.push({ day, level: Number(attr('data-level') || 0), count: counts.get(id) });
  }
  if (!days.length) throw new Error('contribution calendar markup changed');
  return days.sort((a, b) => a.day.localeCompare(b.day));
}

async function fetchStreak() {
  const days = await fetchCalendar();
  if (days.length < 300) throw new Error('contribution calendar markup changed');
  let longest = { length: 0, start: '', end: '' };
  let run = null;
  for (const { day, count } of days) {
    if (count > 0) {
      run = run ? { ...run, length: run.length + 1, end: day } : { length: 1, start: day, end: day };
      if (run.length > longest.length) longest = run;
    } else run = null;
  }
  let current = { length: 0, start: '', end: '' };
  let index = days.length - 1;
  if (days[index].count === 0) index--;
  while (index >= 0 && days[index].count > 0) {
    current = { length: current.length + 1, start: days[index].day, end: current.end || days[index].day };
    index--;
  }
  return {
    total: days.reduce((sum, entry) => sum + entry.count, 0),
    current,
    longest,
    from: days[0].day,
    to: days.at(-1).day,
  };
}

async function fetchOwnRepos() {
  const repos = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await githubJson(`/users/${github.username}/repos?per_page=100&type=owner&page=${page}`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos.filter((repo) => !repo.fork);
}

async function fetchStats(own) {
  const name = github.username;
  const sizes = {};
  for (const repo of own) if (repo.language) sizes[repo.language] = (sizes[repo.language] || 0) + 1;
  const top = Object.entries(sizes).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const topTotal = top.reduce((sum, [, size]) => sum + size, 0) || 1;
  const count = async (endpoint) => (await githubJson(endpoint)).total_count;
  const [commits, pulls, issues] = await Promise.all([
    count(`/search/commits?q=author:${name}&per_page=1`),
    count(`/search/issues?q=author:${name}+type:pr&per_page=1`),
    count(`/search/issues?q=author:${name}+type:issue&per_page=1`),
  ]);
  return {
    stars: own.reduce((sum, repo) => sum + repo.stargazers_count, 0),
    commits,
    pulls,
    issues,
    languages: top.map(([language, size]) => ({ name: language, share: size / topTotal })),
  };
}

async function fetchBlog() {
  const response = await fetch(blog.url, { headers: { 'User-Agent': `Mozilla/5.0 ${UA}` } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  const origin = new URL(blog.url).origin;
  const posts = [];
  for (const chunk of html.split('<li ').slice(1)) {
    const href = chunk.match(/href="(\/blog\/[^"#?]+)"/)?.[1];
    const title = chunk.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/)?.[1];
    const published = chunk.match(/<time\b[^>]*dateTime="([^"]+)"/)?.[1];
    if (!href || !title || !published) continue;
    const minutes = chunk.match(/<span>(\d+)(?:<!-- -->)?\s*min read<\/span>/)?.[1];
    posts.push({ title: decodeHtml(title.replace(/<[^>]+>/g, '')).trim(), url: origin + href, published, minutes: minutes ? Number(minutes) : null });
  }
  if (!posts.length) throw new Error('blog markup changed');
  return posts.sort((a, b) => b.published.localeCompare(a.published));
}

const byPushed = (a, b) => b.pushed_at.localeCompare(a.pushed_at);
const slim = (repo) => ({
  name: repo.name,
  full_name: repo.full_name,
  html_url: repo.html_url,
  homepage: repo.homepage || '',
  description: repo.description,
  language: repo.language,
  stargazers_count: repo.stargazers_count,
  pushed_at: repo.pushed_at,
});

async function loadGithubData() {
  try {
    const rawUser = await githubJson(`/users/${github.username}`);
    const user = { login: rawUser.login, public_repos: rawUser.public_repos, followers: rawUser.followers, following: rawUser.following, created_at: rawUser.created_at };
    const own = await fetchOwnRepos();
    const excluded = new Set((github.exclude ?? []).map((name) => name.toLowerCase()));
    const visible = own.filter((repo) => !repo.archived && !excluded.has(repo.name.toLowerCase()));
    const featured = github.featured.map((name) => visible.find((repo) => repo.name.toLowerCase() === name.toLowerCase())).filter(Boolean);
    const rest = visible.filter((repo) => !featured.includes(repo)).sort(byPushed).slice(0, github.list);
    const repos = [...featured, ...rest].map(slim);
    if (!repos.length) throw new Error('no repositories found');
    const rank = config.rank?.enabled ? await safely('gitista rank', fetchRank, prevCache.rank) : null;
    // Contribution counts only load when the stats card is switched on.
    const streak = layout.showStats ? await safely('contribution streak', fetchStreak, prevCache.streak) : null;
    const stats = layout.showStats ? await safely('profile stats', () => fetchStats(own), prevCache.stats) : null;
    const posts = await safely('blog posts', fetchBlog, prevCache.posts);
    const result = { user, repos, rank, streak, stats, posts };
    await mkdir(path.dirname(CACHE), { recursive: true });
    await writeFile(CACHE, `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } catch (error) {
    if (!prevCache.user || !prevCache.repos?.length) throw error;
    console.warn(`GitHub fetch failed; using cached data: ${error.message}`);
    const excluded = new Set((github.exclude ?? []).map((name) => name.toLowerCase()));
    const cached = prevCache.repos.filter((repo) => !excluded.has(repo.name.toLowerCase()));
    const pinned = github.featured.map((name) => cached.find((repo) => repo.name.toLowerCase() === name.toLowerCase())).filter(Boolean);
    return {
      ...prevCache,
      rank: config.rank?.enabled ? prevCache.rank : null,
      streak: layout.showStats ? prevCache.streak : null,
      stats: layout.showStats ? prevCache.stats : null,
      repos: [...pinned, ...cached.filter((repo) => !pinned.includes(repo)).sort(byPushed)],
    };
  }
}

const data = await loadGithubData();
const generatorSource = await readFile(GENERATOR_FILE, 'utf8');
let assetVersion = '';

function style(body) {
  const used = [FONTS.mono, /class="[^"]*\bsans\b/.test(body) && FONTS.sans].filter(Boolean);
  return `<style>
    /* Geist and Geist Mono: SIL Open Font License 1.1, see fonts/ */
    ${used.map((font) => `@font-face{font-family:'${font.family}';src:url(data:font/woff2;base64,${font.data}) format('woff2');font-weight:${font.weight}}`).join('\n    ')}
    text{font-family:'Geist Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-weight:400}image{image-rendering:pixelated}
    .sans{font-family:Geist,Inter,"Segoe UI",Arial,sans-serif}
    .t1{fill:${c.text1}}.t2{fill:${c.text2}}.t3{fill:${c.text3}}.accent{fill:${c.accent}}.ok{fill:${c.ok}}
    .body{font-size:14px}.code{font-size:13px}.code-sm{font-size:12px}.label{font-size:12px;letter-spacing:.14em;text-transform:uppercase}.micro{font-size:11px;letter-spacing:.14em;text-transform:uppercase}
    .title{font-size:24px;letter-spacing:-.025em}.display{font-size:34px;font-weight:600;letter-spacing:-.035em}.cap{paint-order:stroke;stroke:${c.page};stroke-width:3px;stroke-linejoin:round}
    @media(prefers-reduced-motion:reduce){.motion{display:none!important}.reduced{display:block!important}}
  </style>`;
}

function shell(width, height, title, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title"><title id="title">${esc(title)}</title>${style(body)}<rect width="${width}" height="${height}" fill="${c.page}"/>${body}<rect x=".5" y=".5" width="${width - 1}" height="${height - 1}" fill="none" stroke="${c.line}"/></svg>\n`;
}

function pendingMark(x, y) {
  if (!effects.pendingMark) return '';
  const cells = [[0,0],[5,0],[0,5],[5,5]];
  const still = cells.map(([dx, dy], index) => `<rect x="${x + dx}" y="${y + dy}" width="3" height="3" fill="${c.accent}" opacity="${index ? .28 : 1}"/>`).join('');
  if (!motion.enabled) return still;
  const animated = cells.map(([dx, dy], index) => `<rect x="${x + dx}" y="${y + dy}" width="3" height="3" fill="${c.accent}" opacity="${index ? .28 : 1}"><animate attributeName="opacity" values="${cells.map((_, step) => step === index ? 1 : .28).join(';')};${index === 0 ? 1 : .28}" dur="${seconds(motion.pendingDuration)}" calcMode="discrete" repeatCount="indefinite"/></rect>`).join('');
  return `<g class="motion">${animated}</g><g class="reduced" style="display:none">${still}</g>`;
}

function panelHead(width, name, meta = '', status = '') {
  const safeName = clamp(name, Math.max(12, Math.floor(width / 16)));
  const statusX = Math.min(width - 180, 28 + safeName.length * 8);
  const statusMarkup = status ? `${pendingMark(statusX, 14)}<text x="${statusX + 16}" y="24" class="label t1">${esc(status)}</text>` : '';
  return `<rect width="${width}" height="38" fill="${c.panel}"/><line x1="0" x2="${width}" y1="37.5" y2="37.5" stroke="${c.line}"/><text x="12" y="24" class="code t1">${esc(safeName)}</text>${statusMarkup}<text x="${width - 12}" y="24" text-anchor="end" class="code-sm t3">${esc(clamp(meta, Math.floor(width / 15)))}</text>`;
}

// The header banner is the homepage banner of malekgarahellal.com, rendered
// to a PNG by scripts/galaxy-banner.mjs in FindMalek/website (same shader,
// colours and 8x8 Bayer dither, after the Big Bang). Re-copy
// assets/og/galaxy-readme.png from there when the site banner changes.
const banner = (await readFile(path.join(ROOT, 'assets', 'banner.png'))).toString('base64');
const SCENE_H = 380;

// Hairline ticks along the bottom of the scene, a long one every fifth.
function ruler(y) {
  const ticks = [];
  for (let index = 0, x = 16; x <= W - 16; index++, x += 16) ticks.push(`<line x1="${x + .5}" x2="${x + .5}" y1="${y - (index % 5 ? 4 : 8)}" y2="${y}" stroke="${index % 5 ? c.line : c.text3}"/>`);
  return ticks.join('');
}

function headerSvg() {
  const sceneY = 38;
  const bandY = sceneY + SCENE_H;
  const bandH = 240;
  const H = bandY + bandH;
  const split = 535;
  const { user, rank } = data;
  const lowerLeft = rank
    ? statCell(split, bandY + bandH / 2, 172, bandH / 2, 'Open source rank', `#${rank.countryRank} ${rank.countryName}`, false, 'accent', `#${rank.worldRank} worldwide`)
    : statCell(split, bandY + bandH / 2, 172, bandH / 2, 'Based', profile.location || profile.state);
  const intro = wrap(profile.intro, 58, 2);
  const host = new URL(profile.site).host.replace(/^www\./, '');
  const body = `${panelHead(W, `${github.username} / README.md`, host, 'building')}
    <image x="0" y="${sceneY}" width="${W}" height="${SCENE_H}" href="data:image/png;base64,${banner}"/>
    <text x="20" y="${sceneY + 26}" class="micro t3 cap">${esc(`fig. 01  ${host} banner, 8x8 bayer, 4 tones`)}</text>
    <text x="${W - 20}" y="${sceneY + 26}" text-anchor="end" class="micro t3 cap">${esc(profile.coordinates || '')}</text>
    ${ruler(bandY)}
    <line x1="0" x2="${W}" y1="${bandY + .5}" y2="${bandY + .5}" stroke="${c.line}"/>
    <line x1="${split + .5}" x2="${split + .5}" y1="${bandY}" y2="${H}" stroke="${c.line}"/>
    <clipPath id="avatar"><rect x="26" y="${bandY + 28}" width="88" height="88" rx="18"/></clipPath>
    <image x="26" y="${bandY + 28}" width="88" height="88" clip-path="url(#avatar)" preserveAspectRatio="xMidYMid slice" style="image-rendering:auto" href="data:image/jpeg;base64,${avatar}"/>
    <rect x="26.5" y="${bandY + 28.5}" width="87" height="87" rx="17.5" fill="none" stroke="${c.line}"/>
    <text x="136" y="${bandY + 70}" class="sans display t1">${esc(clamp(profile.name, 22))}</text>
    <text x="137" y="${bandY + 98}" class="code-sm t3">${esc(clamp(`${profile.handle} · ${profile.role}`, 44))}</text>
    ${intro.map((line, index) => `<text x="26" y="${bandY + 154 + index * 21}" class="sans body t2">${esc(line)}</text>`).join('')}
    <text x="26" y="${bandY + 214}" class="micro t3">Now</text><text x="70" y="${bandY + 214}" class="code-sm t1">${esc(clamp(profile.status, 52))}</text>
    ${statCell(split, bandY, 172, bandH / 2, 'Repositories', compact(user.public_repos))}
    ${statCell(split + 172, bandY, W - split - 172, bandH / 2, 'Followers', compact(user.followers), true)}
    ${lowerLeft}
    ${statCell(split + 172, bandY + bandH / 2, W - split - 172, bandH / 2, 'Focus', profile.focus, true)}`;
  return shell(W, H, `${profile.name}, ${profile.role}. Under the banner of ${new URL(profile.site).host}, a dithered spiral galaxy.${rank ? ` #${rank.countryRank} open source contributor in ${rank.countryName}, #${rank.worldRank} worldwide.` : ''}`, body);
}

function statCell(x, y, width, height, label, value, rightEdge = false, valueClass = 't1', sub = '') {
  return `<g><line x1="${x}" x2="${x + width}" y1="${y + height + .5}" y2="${y + height + .5}" stroke="${c.line}"/><line x1="${x + width + .5}" x2="${x + width + .5}" y1="${y}" y2="${y + height}" stroke="${rightEdge ? 'none' : c.line}"/><text x="${x + 16}" y="${y + 27}" class="micro t3">${esc(label)}</text><text x="${x + 16}" y="${y + 62}" class="code ${valueClass}" font-size="24">${esc(clamp(value, 14))}</text>${sub ? `<text x="${x + 16}" y="${y + 84}" class="code-sm t3">${esc(clamp(sub, 24))}</text>` : ''}</g>`;
}

const stars = (n) => `${n} ${n === 1 ? 'star' : 'stars'}`;
const repoMeta = (repo) => (repo.stargazers_count ? stars(repo.stargazers_count) : '');
// Featured cards read like the site's selected work: its line, its meta and
// a link to the case study.
const caseStudy = (repo) => github.caseStudies?.[repo.name.toLowerCase()];
const repoUrl = (repo) => caseStudy(repo)?.url || repo.homepage?.trim() || repo.html_url;
const homepageHost = (repo) => repo.homepage?.trim() ? new URL(repo.homepage).host.replace(/^www\./, '') : repo.full_name.split('/')[0];

const COVER_W = W / 2;
const COVER_H = 230;

function coverImage(repo) {
  const file = path.join(ROOT, 'assets', 'covers', `${repo.name.toLowerCase()}.jpg`);
  return readFile(file).then((bytes) => bytes.toString('base64'), () => '');
}

function projectSvg(repo, cover) {
  const width = COVER_W;
  const study = caseStudy(repo);
  const lines = wrap(study?.description || repo.description, 56, 2);
  const coverY = 38;
  const stripY = coverY + COVER_H;
  const y0 = stripY + 34;
  const visual = cover
    ? `<rect x="0" y="${coverY}" width="${width}" height="${COVER_H}" fill="${c.well}"/><image x="0" y="${coverY}" width="${width}" height="${COVER_H}" preserveAspectRatio="xMidYMin slice" style="image-rendering:auto" href="data:image/jpeg;base64,${cover}"/>`
    : `<rect x="0" y="${coverY}" width="${width}" height="${COVER_H}" fill="${c.well}"/><text x="${width / 2}" y="${coverY + COVER_H / 2 + 8}" text-anchor="middle" class="sans display t3" font-size="32">${esc(repo.name)}</text>`;
  const strip = `<text x="12" y="${stripY + 22}" class="code-sm t3">${esc(clamp(study?.meta || repo.language || 'GitHub repository', 46))}</text>${study ? `<text x="${width - 12}" y="${stripY + 22}" text-anchor="end" class="code-sm t2">case study</text>` : ''}`;
  const body = `${panelHead(width, repo.name, study ? new URL(study.url).pathname : homepageHost(repo))}${visual}
    <rect x="0" y="${stripY}" width="${width}" height="34" fill="${c.panel}"/><line x1="0" x2="${width}" y1="${stripY + .5}" y2="${stripY + .5}" stroke="${c.line}"/>${strip}
    <line x1="0" x2="${width}" y1="${y0 + .5}" y2="${y0 + .5}" stroke="${c.line}"/>
    <text x="20" y="${y0 + 36}" class="sans body t1">${esc(lines[0] || '')}</text><text x="20" y="${y0 + 57}" class="sans body t1">${esc(lines[1] || '')}</text>
    <text x="20" y="${y0 + 98}" class="code-sm t3">${esc(repo.language || 'mixed')}</text><text x="${width - 20}" y="${y0 + 98}" text-anchor="end" class="code-sm t3">${esc(repoMeta(repo))}</text>`;
  return shell(width, y0 + 120, `${repo.full_name}: ${study?.description || repo.description || 'GitHub repository'}`, body);
}

function reposSvg(repos) {
  const headerH = 38;
  const rowH = 56;
  const H = headerH + repos.length * rowH;
  const rows = repos.map((repo, index) => {
    const y = headerH + index * rowH;
    return `${index ? `<line x1="0" x2="${W}" y1="${y + .5}" y2="${y + .5}" stroke="${c.lineFaint}"/>` : ''}<text x="16" y="${y + 33}" class="code t1">${esc(clamp(repo.name, 20))}</text><text x="200" y="${y + 33}" class="sans" font-size="14" fill="${c.text2}">${esc(clamp(repo.description || 'No description yet.', 58))}</text><text x="660" y="${y + 33}" class="code-sm t3">${esc(repo.language || 'mixed')}</text><text x="${W - 16}" y="${y + 33}" text-anchor="end" class="code-sm t3">${esc(repoMeta(repo))}</text>`;
  }).join('');
  return shell(W, H, `More repositories by ${github.username}, most recently pushed first`, `${panelHead(W, 'more repositories', 'latest 3 contributed to')}${rows}`);
}

function postsSvg(posts) {
  const headerH = 38;
  const rowH = 54;
  const rows = posts.map((post, index) => {
    const y = headerH + index * rowH;
    const meta = `${dateLong(post.published)}${post.minutes ? ` · ${post.minutes} min` : ''}`;
    return `${index ? `<line x1="0" x2="${W}" y1="${y + .5}" y2="${y + .5}" stroke="${c.lineFaint}"/>` : ''}<text x="16" y="${y + 32}" class="sans" font-size="15" fill="${c.text1}">${esc(clamp(post.title, 64))}</text><text x="${W - 16}" y="${y + 32}" text-anchor="end" class="code-sm t3">${esc(meta)}</text>`;
  }).join('');
  return shell(W, headerH + posts.length * rowH, `Latest writing on ${new URL(blog.url).host}: ${posts.map((post) => post.title).join('; ')}`, `${panelHead(W, 'writing', (() => { const url = new URL(blog.link || blog.url); return `${url.host.replace(/^www\./, '')}${url.pathname}`; })())}${rows}`);
}

function statsSvg(stats, streak) {
  const top = 38;
  const rowH = 90;
  const items = [['Stars earned', stats.stars], ['Commits', stats.commits], ['Pull requests', stats.pulls], ['Issues', stats.issues]];
  if (streak) items.push(['Current streak', `${streak.current.length}d`], ['Longest streak', `${streak.longest.length}d`]);
  const cell = W / items.length;
  const cells = items.map(([label, value], index) => statCell(Math.round(index * cell), top, Math.round(cell), rowH, label, typeof value === 'number' ? compact(value) : value, index === items.length - 1)).join('');
  const y0 = top + rowH;
  const barX = 16;
  const barW = W - 32;
  const shades = [0, 0.25, 0.5, 0.68, 0.8].map((t) => mix(c.text1, c.page, t));
  let used = 0;
  let acc = 0;
  const segments = stats.languages.map((language, index) => {
    acc += language.share;
    const x = barX + used;
    const width = (index === stats.languages.length - 1 ? barW : Math.round(acc * barW)) - used;
    used += width;
    return `<rect x="${x}" y="${y0 + 40}" width="${Math.max(0, width - 2)}" height="10" fill="${shades[index]}"/>`;
  }).join('');
  const legend = stats.languages.map((language, index) => {
    const x = barX + index * (barW / 5);
    return `<rect x="${x}" y="${y0 + 69}" width="8" height="8" fill="${shades[index]}"/><text x="${x + 14}" y="${y0 + 77}" class="code-sm t2">${esc(clamp(language.name, 12))} ${Math.round(language.share * 100)}%</text>`;
  }).join('');
  const body = `${panelHead(W, 'stats', `github.com/${github.username}`)}${cells}
    <text x="${barX}" y="${y0 + 27}" class="micro t3">Top languages by repo</text>${segments}${legend}`;
  return shell(W, y0 + 100, `${github.username} stats: ${stats.stars} stars, ${stats.commits} commits, ${stats.pulls} pull requests, ${stats.issues} issues. Top languages: ${stats.languages.map((l) => l.name).join(', ')}`, body);
}

function linkSvg(label, width = W / 4) {
  return shell(width, 68, label, `<text x="12" y="41" class="label t1">${esc(label)} ↗</text>`);
}

function readme(featured, more, posts, links) {
  const img = (name, alt, width = '100%') => `<img src="./profile/generated/${name}.svg?v=${assetVersion}" width="${width}" alt="${esc(alt)}">`;
  const headerAlt = `${profile.name}, ${profile.role}. ${data.user.public_repos} repositories, ${data.user.followers} followers${data.rank ? `, #${data.rank.countryRank} open source contributor in ${data.rank.countryName}` : ''}`;
  const cards = featured.map((repo, index) => `<a href="${repoUrl(repo)}">${img(`project-${String(index + 1).padStart(2, '0')}`, `${repo.name}: ${caseStudy(repo)?.description || repo.description || 'GitHub repository'}`, '50%')}</a>`).join('');
  const list = more.length ? `<a href="https://github.com/${github.username}?tab=repositories">${img('repos', `More repositories by ${github.username}: ${more.map((repo) => `${repo.name} (${repo.language || 'mixed'}, ${repo.stargazers_count} stars) ${repo.description || ''}`.trim()).join('; ')}`)}</a>\n\n` : '';
  const writing = posts.length ? `<a href="${blog.link || blog.url}">${img('posts', `Latest writing: ${posts.map((post) => post.title).join('; ')}`)}</a>\n\n` : '';
  const stats = layout.showStats && data.stats ? `<a href="https://github.com/${github.username}">${img('stats', `Stats: ${data.stats.stars} stars, ${data.stats.commits} commits, ${data.stats.pulls} pull requests, ${data.stats.issues} issues${data.streak ? `, current streak ${data.streak.current.length} days, longest ${data.streak.longest.length} days` : ''}`)}</a>\n\n` : '';
  const linkCells = links.map((link, index) => `<a href="${link.url}">${img(`link-${String(index + 1).padStart(2, '0')}`, link.label, `${100 / links.length}%`)}</a>`).join('');
  return `<!-- Generated by scripts/build-profile.mjs. Edit profile.config.json, not this file. -->
<p align="center"><a href="${profile.site || `https://github.com/${github.username}`}">${img('header', headerAlt)}</a></p>

${cards}

${list}${writing}${stats}<p align="center">${linkCells}</p>
`;
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const featured = data.repos.slice(0, github.featured.length);
const more = data.repos.slice(github.featured.length, github.featured.length + github.list);
const covers = await Promise.all(featured.map(coverImage));
const posts = (data.posts || []).slice(0, blog.limit);
const links = profile.links.slice(0, 6);
assetVersion = createHash('sha256')
  .update(JSON.stringify(config))
  .update(JSON.stringify(data))
  .update(generatorSource)
  .update(Object.values(FONTS).map((font) => font.data).join(''))
  .update(avatar)
  .update(covers.join(''))
  .digest('hex')
  .slice(0, 10);
await writeFile(path.join(OUT, 'header.svg'), headerSvg());
await Promise.all(featured.map((repo, index) => writeFile(path.join(OUT, `project-${String(index + 1).padStart(2, '0')}.svg`), projectSvg(repo, covers[index]))));
if (more.length) await writeFile(path.join(OUT, 'repos.svg'), reposSvg(more));
if (posts.length) await writeFile(path.join(OUT, 'posts.svg'), postsSvg(posts));
if (layout.showStats && data.stats) await writeFile(path.join(OUT, 'stats.svg'), statsSvg(data.stats, data.streak));
await Promise.all(links.map((link, index) => writeFile(path.join(OUT, `link-${String(index + 1).padStart(2, '0')}.svg`), linkSvg(link.label, W / links.length))));
await writeFile(path.join(ROOT, 'README.md'), readme(featured, more, posts, links));
console.log(`Built profile for @${github.username}: ${featured.length} featured, ${more.length} listed, ${posts.length} posts.`);
