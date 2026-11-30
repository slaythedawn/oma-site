#!/usr/bin/env node
/**
 * Static health check for the site. Catches the things that actually break this
 * repo: a moved image, a blog post that never made it into the sitemap, a
 * copy-pasted canonical pointing at the wrong page.
 *
 *   node scripts/check-site.mjs              structural checks only (no network)
 *   node scripts/check-site.mjs --external   also verify off-site links respond
 */

import { readFileSync, existsSync, statSync, globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, relative } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SITE = 'https://www.onlinemodelacademy.com';
const checkExternal = process.argv.includes('--external');

const problems = [];
const fail = (page, message) => problems.push(`${page}: ${message}`);

// page -> Set of other pages that link to it. Used below to catch a new
// article that only the blog index and sitemap point at — technically live,
// but with no in-body link equity flowing to it and a real risk of never
// being crawled from anywhere but the listing page.
const inboundLinks = new Map();

const pages = globSync('**/*.html', { cwd: ROOT })
  // content/ holds the source template, project/ the superseded prototype —
  // neither is a deployed page.
  .filter((p) => !['node_modules/', 'project/', 'content/'].some((d) => p.startsWith(d)))
  .sort();

if (pages.length === 0) {
  console.error('check-site: found no HTML pages — is the working directory right?');
  process.exit(1);
}

// Only attributes that genuinely carry a URL. `content="..."` is deliberately
// excluded: it is overwhelmingly meta-tag prose, and the URLs it does carry
// (og:image, og:url) are absolute and picked up by the absolute-URL sweep.
const attrRef = /(?:href|src|poster)="([^"]+)"/g;
const absoluteUrl = /(?:href|src|poster|content)="(https?:\/\/[^"]+)"/g;
const externalUrls = new Set();

/** Resolve a page-relative reference to a repo path, or null if it is off-site. */
function resolveLocal(page, ref) {
  if (/^(https?:)?\/\//.test(ref)) return null;
  if (/^(mailto:|tel:|data:|javascript:|#)/.test(ref)) return null;

  const [path] = ref.split(/[?#]/);
  if (!path) return null;

  const target = path.startsWith('/')
    ? join(ROOT, path.slice(1))
    : normalize(join(ROOT, dirname(page), path));

  return target;
}

for (const page of pages) {
  const html = readFileSync(join(ROOT, page), 'utf8');

  // --- head essentials -----------------------------------------------------
  if (!/<title>[^<]+<\/title>/.test(html)) fail(page, 'missing a <title>.');

  const description = html.match(/<meta\s+name="description"\s+content="([^"]*)"/i);
  if (!description || !description[1].trim()) fail(page, 'missing a meta description.');

  const canonical = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i);
  if (!canonical) {
    fail(page, 'missing a canonical link.');
  } else {
    const expected = page === 'index.html' ? `${SITE}/` : `${SITE}/${dirname(page)}/`;
    if (canonical[1] !== expected) {
      fail(page, `canonical is "${canonical[1]}", expected "${expected}".`);
    }
  }

  // preconnect and dns-prefetch name a host to warm a connection to; the bare
  // origin is not a page and legitimately 404s, so they are not links to check.
  const linkable = html.replace(/<link[^>]+rel="(?:preconnect|dns-prefetch)"[^>]*>/g, '');
  for (const [, url] of linkable.matchAll(absoluteUrl)) externalUrls.add(url.split('#')[0]);

  // --- every image says what it is, or says it says nothing ----------------
  // Bing flags a bare `alt=""` the same way it flags a missing attribute, and
  // it cannot tell a decorative image from a content one. Neither can a checker,
  // so the convention here is that empty alt has to be declared: `alt=""` is
  // only allowed alongside `aria-hidden="true"`, which is a decision someone
  // made rather than a field left blank. A JS-built alt (`alt="${…}"`) counts.
  for (const tag of html.match(/<img\b[^>]*>/g) ?? []) {
    const alt = tag.match(/\salt="([^"]*)"/);
    const src = tag.match(/\ssrc="([^"]*)"/)?.[1] ?? tag.slice(0, 60);
    if (!alt) {
      fail(page, `<img src="${src}"> has no alt attribute.`);
    } else if (!alt[1].trim() && !/\saria-hidden="true"/.test(tag)) {
      fail(
        page,
        `<img src="${src}"> has an empty alt. Describe it, or add aria-hidden="true" if it is decorative.`,
      );
    }
  }

  // --- every local reference points at a file that exists ------------------
  for (const [, ref] of html.matchAll(attrRef)) {
    // Built at runtime from assets/data.js — checked separately below.
    if (ref.includes('${')) continue;

    const target = resolveLocal(page, ref);
    if (!target) continue;

    // A directory reference (/blog/foo/) is served by its index.html.
    const candidates = existsSync(target) && statSync(target).isDirectory()
      ? [join(target, 'index.html')]
      : [target];

    const hit = candidates.find(existsSync);
    if (!hit) {
      fail(page, `broken reference "${ref}" -> ${relative(ROOT, target)} does not exist.`);
      continue;
    }

    const hitPage = relative(ROOT, hit);
    if (hitPage !== page) {
      if (!inboundLinks.has(hitPage)) inboundLinks.set(hitPage, new Set());
      inboundLinks.get(hitPage).add(page);
    }
  }
}

// --- every blog article has real in-body inbound links, not just the index -
// The blog listing and the sitemap both link every article by construction,
// so neither counts as evidence the article is actually woven into the site.
// The routine's own practice (content/ledger.md) is to add 2-3 cross-links
// from sibling articles when shipping a new one; this makes that a checked
// requirement instead of a habit that can be skipped under time pressure.
const MIN_INBOUND = 2;
for (const page of pages) {
  if (page === 'blog/index.html' || dirname(page) === '.') continue; // homepage, blog index
  if (!page.startsWith('blog/')) continue;

  const sources = [...(inboundLinks.get(page) ?? [])].filter((p) => p !== 'blog/index.html');
  if (sources.length < MIN_INBOUND) {
    fail(
      page,
      `only ${sources.length} in-body inbound link(s) (${sources.join(', ') || 'none'}) besides the blog index — needs at least ${MIN_INBOUND} cross-links from sibling articles or the homepage to avoid shipping an orphan.`,
    );
  }
}

// --- assets referenced by the shared data file exist ------------------------
const dataPath = join(ROOT, 'assets/data.js');
if (!existsSync(dataPath)) {
  problems.push('assets/data.js: missing.');
} else {
  const data = readFileSync(dataPath, 'utf8');
  for (const [, ref] of data.matchAll(/(?:img|src|poster|video)\s*:\s*"([^"]+)"/g)) {
    if (/^https?:\/\//.test(ref)) continue;
    if (!existsSync(join(ROOT, ref.split(/[?#]/)[0]))) {
      problems.push(`assets/data.js: references "${ref}", which does not exist.`);
    }
  }
}

// --- the course stays off sale ---------------------------------------------
// The course was taken off sale on 30 Nov 2026. Nothing served may sell it: no
// checkout or offer link, no enrol button, no price card, no Offer in the
// Course schema and no checkout tracking. Most of this came back on its own
// once before (a price edited in four places), so a reintroduction has to be
// deliberate: delete this check in the same change that puts a price back.
{
  const selling = [
    [/\/offers\/[A-Za-z0-9_-]+/, 'links to a checkout offer'],
    [/data-cta="[a-z-]*enrol"/, 'carries an enrol CTA'],
    [/class="(?:nav-cta|price-card|btn-big)"/, 'has an enrol button or price card'],
    [/\bEnrol(?:\s+now)?\s*[\u2014\u2013-]\s*\$/i, 'shows an "Enrol — $" button'],
    [/\b(?:begin_checkout|InitiateCheckout)\b/, 'fires checkout tracking'],
    [/id="pricing"|href="[^"]*#pricing"/, 'has a pricing section or links to one'],
  ];

  for (const page of pages) {
    const html = readFileSync(join(ROOT, page), 'utf8');
    for (const [pattern, what] of selling) {
      if (pattern.test(html)) fail(page, `${what}, but the course is off sale.`);
    }
    for (const [, raw] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed['@type'] === 'Course' && parsed.offers) {
          fail(page, 'the Course schema still has an Offer, but the course is off sale.');
        }
      } catch {
        fail(page, 'a JSON-LD block does not parse as JSON.');
      }
    }
  }

  const data = existsSync(dataPath) ? readFileSync(dataPath, 'utf8') : '';
  if (/price(?:Current|Old)\s*:/.test(data) || /\/offers\/[A-Za-z0-9_-]+/.test(data)) {
    problems.push('assets/data.js: declares a price or an offer link, but the course is off sale.');
  }
}

// --- sitemap covers exactly the pages that exist ---------------------------
const sitemapPath = join(ROOT, 'sitemap.xml');
if (!existsSync(sitemapPath)) {
  problems.push('sitemap.xml: missing.');
} else {
  const sitemap = readFileSync(sitemapPath, 'utf8');
  const listed = new Set([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]));

  const expected = new Set(
    pages.map((p) => (p === 'index.html' ? `${SITE}/` : `${SITE}/${dirname(p)}/`)),
  );

  for (const url of expected) {
    if (!listed.has(url)) problems.push(`sitemap.xml: ${url} exists on disk but is not listed.`);
  }
  for (const url of listed) {
    if (!expected.has(url)) problems.push(`sitemap.xml: ${url} is listed but has no page on disk.`);
  }

  if (!readFileSync(join(ROOT, 'robots.txt'), 'utf8').includes(`${SITE}/sitemap.xml`)) {
    problems.push('robots.txt: does not point at the sitemap.');
  }
}

// --- off-site links respond (CI only; needs network egress) ----------------
if (checkExternal) {
  // Dedupe by origin + path. The blog carries ~150 Kajabi links that differ only
  // by UTM parameters and all resolve to two pages; probing each one separately
  // gets us rate-limited and tells us nothing extra.
  const byPage = new Map();
  for (const url of externalUrls) {
    if (url.startsWith(SITE)) continue;
    try {
      const u = new URL(url);
      byPage.set(u.origin + u.pathname, url);
    } catch {
      problems.push(`unparseable external URL: ${url}`);
    }
  }

  const targets = [...byPage.values()];
  console.log(`check-site: probing ${targets.length} distinct external pages…`);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function probe(url) {
    // A 429 means the host is up and throttling us, not that the link is broken,
    // so back off once and only report if it still will not answer.
    for (const [attempt, method] of [[0, 'HEAD'], [1, 'GET'], [2, 'GET']]) {
      if (attempt) await sleep(attempt * 3000);
      try {
        const res = await fetch(url, {
          method,
          redirect: 'follow',
          signal: AbortSignal.timeout(20_000),
          headers: { 'user-agent': 'oma-site-link-check' },
        });
        // 403 is routine for CDNs and bot filters hit by a CI runner.
        if (res.ok || res.status === 403) return null;
        if (res.status === 429) continue;
        if (attempt === 2) return `external link ${url} returned ${res.status}.`;
      } catch (err) {
        if (attempt === 2) return `external link ${url} failed: ${err.message}`;
      }
    }
    return null;
  }

  // Small worker pool rather than one burst, so a single host is never flooded.
  const queue = [...targets];
  const results = [];
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const url = queue.shift();
      results.push(await probe(url));
      await sleep(250);
    }
  });
  await Promise.all(workers);

  problems.push(...results.filter(Boolean));
}

if (problems.length) {
  console.error(`check-site: ${problems.length} problem(s) across ${pages.length} pages:\n`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  process.exit(1);
}

console.log(
  `check-site: ${pages.length} pages checked — links, assets, canonicals and sitemap all consistent.`,
);
