#!/usr/bin/env node
/**
 * Generates minimalist Apple / macOS-inspired GitHub metrics SVGs (light & dark)
 * using real data from the GitHub GraphQL API (with public REST fallback).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const USERNAME = process.env.GITHUB_USERNAME || "menchaca-andres";
const TOKEN = process.env.METRICS_TOKEN || process.env.GITHUB_TOKEN || "";
const OUT_DIR = resolve(process.cwd(), "assets");

const GRAPHQL_QUERY = `
query ($login: String!) {
  user(login: $login) {
    contributionsCollection {
      totalCommitContributions
      restrictedContributionsCount
      totalPullRequestContributions
      totalPullRequestReviewContributions
    }
    allPRs: pullRequests {
      totalCount
    }
    mergedPRs: pullRequests(states: [MERGED]) {
      totalCount
    }
    openPRs: pullRequests(states: [OPEN]) {
      totalCount
    }
    repositories(first: 100, ownerAffiliations: OWNER, isFork: false, orderBy: { field: PUSHED_AT, direction: DESC }) {
      totalCount
      nodes {
        stargazerCount
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges {
            size
            node {
              name
              color
            }
          }
        }
      }
    }
  }
}
`;

const FALLBACK_LANG_COLORS = {
  TypeScript: "#3178C6",
  JavaScript: "#F1E05A",
  Python: "#3572A5",
  Java: "#B07219",
  Go: "#00ADD8",
  Swift: "#F05138",
  HTML: "#E34C26",
  CSS: "#563D7C",
  SCSS: "#C6538C",
  Shell: "#89E051",
  SQL: "#E38C00",
  PLpgSQL: "#336790",
  Kotlin: "#A97BFF",
  Rust: "#DEA584",
  C: "#555555",
  "C++": "#F34B7D",
};

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatNumber(n) {
  return new Intl.NumberFormat("es-BO").format(n);
}

function formatDateEs(date) {
  const months = [
    "ene", "feb", "mar", "abr", "may", "jun",
    "jul", "ago", "sep", "oct", "nov", "dic",
  ];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

async function fetchViaGraphQL(username, token) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": `${username}-profile-metrics`,
    },
    body: JSON.stringify({ query: GRAPHQL_QUERY, variables: { login: username } }),
  });

  if (!res.ok) {
    throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
  }

  const user = json.data?.user;
  if (!user) throw new Error(`User '${username}' not found`);

  const cc = user.contributionsCollection;
  const commits = (cc.totalCommitContributions || 0) + (cc.restrictedContributionsCount || 0);
  const totalPRs = user.allPRs?.totalCount || 0;
  const mergedPRs = user.mergedPRs?.totalCount || 0;
  const openPRs = user.openPRs?.totalCount || 0;
  const reviews = cc.totalPullRequestReviewContributions || 0;
  const reposCount = user.repositories?.totalCount || 0;

  let stars = 0;
  const langBytes = new Map();

  for (const repo of user.repositories?.nodes || []) {
    stars += repo.stargazerCount || 0;
    for (const edge of repo.languages?.edges || []) {
      const name = edge.node.name;
      const color = edge.node.color || FALLBACK_LANG_COLORS[name] || "#8E8E93";
      const prev = langBytes.get(name) || { name, color, size: 0 };
      prev.size += edge.size;
      langBytes.set(name, prev);
    }
  }

  return {
    username,
    commits,
    totalPRs,
    mergedPRs,
    openPRs,
    reviews,
    reposCount,
    stars,
    languages: buildLanguageBreakdown(langBytes),
    updatedAt: new Date(),
  };
}

async function fetchViaPublicREST(username) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": `${username}-profile-metrics`,
  };

  const [userRes, reposRes, allPrRes, mergedPrRes] = await Promise.all([
    fetch(`https://api.github.com/users/${username}`, { headers }),
    fetch(`https://api.github.com/users/${username}/repos?per_page=100&type=owner&sort=pushed`, { headers }),
    fetch(`https://api.github.com/search/issues?q=author:${username}+type:pr`, { headers }),
    fetch(`https://api.github.com/search/issues?q=author:${username}+type:pr+is:merged`, { headers }),
  ]);

  if (!userRes.ok) throw new Error(`REST user HTTP ${userRes.status}`);

  const user = await userRes.json();
  const repos = reposRes.ok ? await reposRes.json() : [];
  const allPrData = allPrRes.ok ? await allPrRes.json() : { total_count: 0 };
  const mergedPrData = mergedPrRes.ok ? await mergedPrRes.json() : { total_count: 0 };

  const ownedNonFork = Array.isArray(repos) ? repos.filter((r) => !r.fork) : [];
  let stars = 0;
  const langBytes = new Map();

  // Fetch per-repo language bytes for top 20 recently pushed non-fork repos
  const langFetches = ownedNonFork.slice(0, 20).map(async (repo) => {
    stars += repo.stargazers_count || 0;
    if (!repo.languages_url) return;
    const r = await fetch(repo.languages_url, { headers });
    if (!r.ok) return;
    const langs = await r.json();
    for (const [name, size] of Object.entries(langs)) {
      const color = FALLBACK_LANG_COLORS[name] || "#8E8E93";
      const prev = langBytes.get(name) || { name, color, size: 0 };
      prev.size += size;
      langBytes.set(name, prev);
    }
  });
  for (const repo of ownedNonFork.slice(20)) {
    stars += repo.stargazers_count || 0;
  }
  await Promise.all(langFetches);

  // Estimate commits via public search API (author commits in last 12 months)
  const since = new Date();
  since.setUTCFullYear(since.getUTCFullYear() - 1);
  const sinceStr = since.toISOString().slice(0, 10);
  const commitsRes = await fetch(
    `https://api.github.com/search/commits?q=author:${username}+committer-date:>=${sinceStr}`,
    { headers: { ...headers, Accept: "application/vnd.github.cloak-preview+json" } }
  );
  const commitsData = commitsRes.ok ? await commitsRes.json() : { total_count: 0 };

  return {
    username,
    commits: commitsData.total_count || 0,
    totalPRs: allPrData.total_count || 0,
    mergedPRs: mergedPrData.total_count || 0,
    openPRs: 0,
    reviews: 0,
    reposCount: ownedNonFork.length || user.public_repos || 0,
    stars,
    languages: buildLanguageBreakdown(langBytes),
    updatedAt: new Date(),
  };
}

function buildLanguageBreakdown(langBytesMap) {
  const entries = [...langBytesMap.values()].filter((l) => l.size > 0);
  entries.sort((a, b) => b.size - a.size);

  const totalSize = entries.reduce((sum, l) => sum + l.size, 0);
  if (totalSize === 0) return [];

  const top = entries.slice(0, 5);
  const rest = entries.slice(5);
  const restSize = rest.reduce((sum, l) => sum + l.size, 0);

  const items = top.map((l) => ({
    name: l.name,
    color: l.color,
    pct: (l.size / totalSize) * 100,
  }));

  if (restSize > 0 && (restSize / totalSize) * 100 >= 0.5) {
    items.push({
      name: "Otros",
      color: "#8E8E93",
      pct: (restSize / totalSize) * 100,
    });
  }

  // Normalize percentages cleanly to 1 decimal place
  return items.map((item) => ({
    ...item,
    labelPct: `${item.pct.toFixed(1)}%`,
  }));
}

function renderSvg(metrics, mode) {
  const isDark = mode === "dark";

  const palette = isDark
    ? {
        bg: "#161617",
        border: "rgba(255,255,255,0.09)",
        divider: "rgba(255,255,255,0.08)",
        inkPrimary: "#F5F5F7",
        inkSecondary: "#A1A1A6",
        inkTertiary: "#86868B",
        trackBg: "#2C2C2E",
        otherColor: "#636366",
      }
    : {
        bg: "#F5F5F7",
        border: "rgba(0,0,0,0.06)",
        divider: "rgba(0,0,0,0.07)",
        inkPrimary: "#1D1D1F",
        inkSecondary: "#5E5E63",
        inkTertiary: "#6E6E73",
        trackBg: "#E5E5EA",
        otherColor: "#AEAEB2",
      };

  const fontDisplay =
    "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Helvetica Neue', system-ui, sans-serif";
  const fontText =
    "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', system-ui, sans-serif";

  const mergeRateDisplay =
    metrics.totalPRs > 0
      ? `${Math.round((metrics.mergedPRs / metrics.totalPRs) * 100)}%`
      : "—";

  const mergeSublabel =
    metrics.totalPRs > 0
      ? `${formatNumber(metrics.mergedPRs)} de ${formatNumber(metrics.totalPRs)} mergeados`
      : "Sin PRs públicos";

  const repoSublabel =
    metrics.stars > 0
      ? `${formatNumber(metrics.stars)} ${metrics.stars === 1 ? "estrella" : "estrellas"}`
      : "Propios (sin forks)";

  const prSublabel =
    metrics.reviews > 0
      ? `${formatNumber(metrics.reviews)} code reviews`
      : "Total histórico";

  const kpis = [
    {
      label: "Commits (12 meses)",
      value: formatNumber(metrics.commits),
      sub: "Contribuciones",
    },
    {
      label: "Pull Requests",
      value: formatNumber(metrics.totalPRs),
      sub: prSublabel,
    },
    {
      label: "Tasa de merge",
      value: mergeRateDisplay,
      sub: mergeSublabel,
    },
    {
      label: "Repositorios",
      value: formatNumber(metrics.reposCount),
      sub: repoSublabel,
    },
  ];

  const colWidth = 804 / 4; // 201px per column inside x=28..832
  const kpiMarkup = kpis
    .map((kpi, idx) => {
      const x = 28 + idx * colWidth;
      const divider =
        idx > 0
          ? `<line x1="${x - 16}" y1="74" x2="${x - 16}" y2="132" stroke="${palette.divider}" stroke-width="1"/>`
          : "";
      return `
    ${divider}
    <text x="${x}" y="86" font-family="${fontText}" font-size="11.5" font-weight="500" fill="${palette.inkSecondary}">${escapeXml(kpi.label)}</text>
    <text x="${x}" y="118" font-family="${fontDisplay}" font-size="28" font-weight="700" letter-spacing="-0.8" fill="${palette.inkPrimary}">${escapeXml(kpi.value)}</text>
    <text x="${x}" y="136" font-family="${fontText}" font-size="11" font-weight="400" fill="${palette.inkTertiary}">${escapeXml(kpi.sub)}</text>`;
    })
    .join("");

  // macOS Storage-style segmented bar (x=28, width=804, height=11, rx=5.5)
  const barX = 28;
  const barY = 186;
  const barW = 804;
  const barH = 11;
  const gap = 2;

  let segmentsMarkup = "";
  let legendMarkup = "";

  if (metrics.languages.length > 0) {
    const totalPct = metrics.languages.reduce((s, l) => s + l.pct, 0) || 100;
    const totalGaps = gap * Math.max(0, metrics.languages.length - 1);
    const usableW = barW - totalGaps;
    let cursorX = barX;

    segmentsMarkup = metrics.languages
      .map((lang, idx) => {
        const isLast = idx === metrics.languages.length - 1;
        const rawW = (lang.pct / totalPct) * usableW;
        const segW = isLast ? Math.max(2, barX + barW - cursorX) : Math.max(4, rawW);
        const fill = lang.name === "Otros" ? palette.otherColor : lang.color;
        const rect = `<rect x="${cursorX.toFixed(1)}" y="${barY}" width="${segW.toFixed(1)}" height="${barH}" fill="${fill}"/>`;
        cursorX += segW + gap;
        return rect;
      })
      .join("\n      ");

    // Evenly distributed clean macOS Storage legend row (rounded 8x8 squares)
    const count = metrics.languages.length;
    const step = barW / Math.min(6, Math.max(count, 1));
    legendMarkup = metrics.languages
      .map((lang, idx) => {
        const lx = barX + idx * step;
        const fill = lang.name === "Otros" ? palette.otherColor : lang.color;
        return `
    <rect x="${lx.toFixed(1)}" y="213" width="8" height="8" rx="2.2" fill="${fill}"/>
    <text x="${(lx + 14).toFixed(1)}" y="220.5" font-family="${fontText}" font-size="11.5" font-weight="600" fill="${palette.inkPrimary}">${escapeXml(lang.name)}</text>
    <text x="${(lx + 14).toFixed(1)}" y="235" font-family="${fontText}" font-size="10.5" font-weight="400" fill="${palette.inkTertiary}">${escapeXml(lang.labelPct)}</text>`;
      })
      .join("");
  } else {
    legendMarkup = `
    <text x="${barX}" y="222" font-family="${fontText}" font-size="11.5" fill="${palette.inkTertiary}">Sin repositorios públicos con código detectado aún.</text>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 258" width="860" height="258" role="img" aria-labelledby="metrics-title metrics-desc">
  <title id="metrics-title">Actividad en GitHub — @${escapeXml(metrics.username)}</title>
  <desc id="metrics-desc">Commits: ${metrics.commits}, Pull Requests: ${metrics.totalPRs}, Tasa de merge: ${mergeRateDisplay}, Repositorios: ${metrics.reposCount}.</desc>
  <defs>
    <clipPath id="storage-bar">
      <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="5.5"/>
    </clipPath>
  </defs>

  <!-- Base macOS Settings surface -->
  <rect x="0.5" y="0.5" width="859" height="257" rx="18" fill="${palette.bg}" stroke="${palette.border}" stroke-width="1"/>

  <!-- Header row -->
  <text x="28" y="34" font-family="${fontText}" font-size="13" font-weight="600" letter-spacing="-0.1" fill="${palette.inkPrimary}">Actividad en GitHub</text>
  <text x="832" y="34" text-anchor="end" font-family="${fontText}" font-size="11.5" font-weight="400" fill="${palette.inkTertiary}">@${escapeXml(metrics.username)} · Actualizado ${escapeXml(formatDateEs(metrics.updatedAt))}</text>

  <line x1="28" y1="52" x2="832" y2="52" stroke="${palette.divider}" stroke-width="1"/>

  <!-- KPI row -->
  ${kpiMarkup}

  <line x1="28" y1="154" x2="832" y2="154" stroke="${palette.divider}" stroke-width="1"/>

  <!-- macOS Storage-style language bar -->
  <text x="28" y="175" font-family="${fontText}" font-size="12" font-weight="600" fill="${palette.inkPrimary}">Lenguajes</text>
  <text x="832" y="175" text-anchor="end" font-family="${fontText}" font-size="11" font-weight="400" fill="${palette.inkTertiary}">Distribución por código en repositorios propios</text>

  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="5.5" fill="${palette.trackBg}"/>
  <g clip-path="url(#storage-bar)">
      ${segmentsMarkup}
  </g>

  <!-- Legend -->
  ${legendMarkup}
</svg>
`;
}

async function main() {
  const metrics = TOKEN
    ? await fetchViaGraphQL(USERNAME, TOKEN)
    : await fetchViaPublicREST(USERNAME);

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(resolve(OUT_DIR, "metrics-light.svg"), renderSvg(metrics, "light"), "utf8");
  writeFileSync(resolve(OUT_DIR, "metrics-dark.svg"), renderSvg(metrics, "dark"), "utf8");

  console.log(
    `Generated metrics for @${metrics.username}: commits=${metrics.commits}, PRs=${metrics.totalPRs} (merged=${metrics.mergedPRs}), repos=${metrics.reposCount}, langs=${metrics.languages.map((l) => `${l.name}:${l.labelPct}`).join(", ")}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
