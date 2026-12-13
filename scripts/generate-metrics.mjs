#!/usr/bin/env node
/**
 * Generates monochrome Xcode Instruments / Apple Hardware Spec Sheet SVGs
 * (light & dark) in SF Mono using live GitHub data (52-week contribution trace,
 * PR merge telemetry, repositories, and calibrated language bars).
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
      contributionCalendar {
        totalContributions
        weeks {
          firstDay
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
    allPRs: pullRequests {
      totalCount
    }
    mergedPRs: pullRequests(states: [MERGED]) {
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
            }
          }
        }
      }
    }
  }
}
`;

const MONTHS_ES = [
  "ENE", "FEB", "MAR", "ABR", "MAY", "JUN",
  "JUL", "AGO", "SEP", "OCT", "NOV", "DIC",
];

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

function formatDateEsUpper(date) {
  return `${date.getUTCDate()} ${MONTHS_ES[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function normalizeWeeks(rawWeeks) {
  // Keep exactly the last 52 weeks
  const slice = rawWeeks.slice(-52);
  while (slice.length < 52) {
    slice.unshift({ firstDay: "", count: 0 });
  }
  return slice;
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
  const commits =
    (cc.totalCommitContributions || 0) + (cc.restrictedContributionsCount || 0);
  const calendarWeeks = (cc.contributionCalendar?.weeks || []).map((w) => ({
    firstDay: w.firstDay,
    count: (w.contributionDays || []).reduce(
      (sum, d) => sum + (d.contributionCount || 0),
      0
    ),
  }));

  const totalPRs = user.allPRs?.totalCount || 0;
  const mergedPRs = user.mergedPRs?.totalCount || 0;
  const reposCount = user.repositories?.totalCount || 0;

  let stars = 0;
  const langBytes = new Map();

  for (const repo of user.repositories?.nodes || []) {
    stars += repo.stargazerCount || 0;
    for (const edge of repo.languages?.edges || []) {
      const name = edge.node.name;
      langBytes.set(name, (langBytes.get(name) || 0) + edge.size);
    }
  }

  const weeks = normalizeWeeks(calendarWeeks);
  const totalCalendar = cc.contributionCalendar?.totalContributions || 0;

  return {
    username,
    commits: commits || totalCalendar,
    totalPRs,
    mergedPRs,
    reposCount,
    stars,
    weeks,
    languages: buildLanguageBreakdown(langBytes),
    updatedAt: new Date(),
  };
}

async function fetchPublicContributionWeeks(username) {
  const res = await fetch(`https://github.com/users/${username}/contributions`, {
    headers: {
      Accept: "text/html",
      "User-Agent": `${username}-profile-metrics`,
    },
  });
  if (!res.ok) return [];

  const html = await res.text();

  // Map cell id -> date and data-level
  const cellMeta = new Map();
  const tdRegex = /<td[^>]*\bdata-date="(\d{4}-\d{2}-\d{2})"[^>]*>/g;
  let match;
  while ((match = tdRegex.exec(html)) !== null) {
    const tag = match[0];
    const date = match[1];
    const idMatch = tag.match(/\bid="([^"]+)"/);
    const levelMatch = tag.match(/\bdata-level="(\d+)"/);
    cellMeta.set(idMatch ? idMatch[1] : date, {
      date,
      level: levelMatch ? Number(levelMatch[1]) : 0,
      count: null,
    });
  }

  // Parse exact tooltip counts: <tool-tip for="contribution-day-component-...">12 contributions on ...
  const tipRegex =
    /<tool-tip[^>]*\bfor="([^"]+)"[^>]*>([^<]+)<\/tool-tip>/g;
  while ((match = tipRegex.exec(html)) !== null) {
    const id = match[1];
    const text = match[2].trim();
    const meta = cellMeta.get(id);
    if (!meta) continue;
    const numMatch = text.match(/^(\d+)\s+contribution/i);
    if (numMatch) {
      meta.count = Number(numMatch[1]);
    } else if (/^No\s+contributions/i.test(text)) {
      meta.count = 0;
    }
  }

  const days = [...cellMeta.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (days.length === 0) return [];

  // Group into Sunday-based 7-day weeks
  const weeksMap = new Map();
  for (const d of days) {
    const dt = new Date(`${d.date}T00:00:00Z`);
    const dayOfWeek = dt.getUTCDay();
    const sunday = new Date(dt);
    sunday.setUTCDate(dt.getUTCDate() - dayOfWeek);
    const key = sunday.toISOString().slice(0, 10);
    const count = d.count !== null ? d.count : d.level;
    const prev = weeksMap.get(key) || { firstDay: key, count: 0 };
    prev.count += count;
    weeksMap.set(key, prev);
  }

  return [...weeksMap.values()].sort((a, b) => a.firstDay.localeCompare(b.firstDay));
}

async function fetchViaPublicREST(username) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": `${username}-profile-metrics`,
  };

  const [userRes, reposRes, allPrRes, mergedPrRes, rawWeeks] = await Promise.all([
    fetch(`https://api.github.com/users/${username}`, { headers }),
    fetch(
      `https://api.github.com/users/${username}/repos?per_page=100&type=owner&sort=pushed`,
      { headers }
    ),
    fetch(`https://api.github.com/search/issues?q=author:${username}+type:pr`, {
      headers,
    }),
    fetch(
      `https://api.github.com/search/issues?q=author:${username}+type:pr+is:merged`,
      { headers }
    ),
    fetchPublicContributionWeeks(username),
  ]);

  if (!userRes.ok) throw new Error(`REST user HTTP ${userRes.status}`);

  const user = await userRes.json();
  const repos = reposRes.ok ? await reposRes.json() : [];
  const allPrData = allPrRes.ok ? await allPrRes.json() : { total_count: 0 };
  const mergedPrData = mergedPrRes.ok
    ? await mergedPrRes.json()
    : { total_count: 0 };

  const ownedNonFork = Array.isArray(repos) ? repos.filter((r) => !r.fork) : [];
  let stars = 0;
  const langBytes = new Map();

  const langFetches = ownedNonFork.slice(0, 20).map(async (repo) => {
    stars += repo.stargazers_count || 0;
    if (!repo.languages_url) return;
    const r = await fetch(repo.languages_url, { headers });
    if (!r.ok) return;
    const langs = await r.json();
    for (const [name, size] of Object.entries(langs)) {
      langBytes.set(name, (langBytes.get(name) || 0) + size);
    }
  });
  for (const repo of ownedNonFork.slice(20)) {
    stars += repo.stargazers_count || 0;
  }
  await Promise.all(langFetches);

  const since = new Date();
  since.setUTCFullYear(since.getUTCFullYear() - 1);
  const sinceStr = since.toISOString().slice(0, 10);
  const commitsRes = await fetch(
    `https://api.github.com/search/commits?q=author:${username}+committer-date:>=${sinceStr}`,
    {
      headers: {
        ...headers,
        Accept: "application/vnd.github.cloak-preview+json",
      },
    }
  );
  const commitsData = commitsRes.ok
    ? await commitsRes.json()
    : { total_count: 0 };

  const weeks = normalizeWeeks(rawWeeks);
  const calendarTotal = weeks.reduce((s, w) => s + w.count, 0);

  return {
    username,
    commits: commitsData.total_count || calendarTotal,
    totalPRs: allPrData.total_count || 0,
    mergedPRs: mergedPrData.total_count || 0,
    reposCount: ownedNonFork.length || user.public_repos || 0,
    stars,
    weeks,
    languages: buildLanguageBreakdown(langBytes),
    updatedAt: new Date(),
  };
}

function buildLanguageBreakdown(langBytesMap) {
  const entries = [...langBytesMap.entries()]
    .map(([name, size]) => ({ name, size }))
    .filter((l) => l.size > 0)
    .sort((a, b) => b.size - a.size);

  const totalSize = entries.reduce((sum, l) => sum + l.size, 0);
  if (totalSize === 0) return [];

  return entries.slice(0, 4).map((l) => {
    const pct = (l.size / totalSize) * 100;
    return {
      name: l.name,
      pct,
      labelPct: `${pct.toFixed(1)}%`,
    };
  });
}

function buildMonthLabels(weeks, chartX, step) {
  const labels = [];
  let lastMonth = -1;
  let lastLabelX = -100;

  for (let i = 0; i < weeks.length; i++) {
    const d = weeks[i].firstDay;
    if (!d) continue;
    const month = Number(d.slice(5, 7)) - 1;
    if (month !== lastMonth) {
      const x = chartX + i * step;
      if (x - lastLabelX >= 56 && x <= chartX + 51 * step - 12) {
        labels.push({ x, label: MONTHS_ES[month] });
        lastLabelX = x;
      }
      lastMonth = month;
    }
  }
  return labels;
}

function renderSvg(metrics, mode) {
  const isDark = mode === "dark";

  const p = isDark
    ? {
        bg: "#111214",
        border: "#26272B",
        hairline: "#222327",
        gridline: "#1D1E22",
        ink: "#F4F4F5",
        inkSecondary: "#A1A1AA",
        inkMuted: "#71717A",
        barBase: "#E4E4E7",
        barIdle: "#2C2D33",
        track: "#1F2024",
        accent: "#2997FF",
        tickOn: "#F4F4F5",
        tickOff: "#2A2B30",
      }
    : {
        bg: "#FBFBFD",
        border: "#E5E5EA",
        hairline: "#EAEAEF",
        gridline: "#EFEFF4",
        ink: "#111113",
        inkSecondary: "#52525B",
        inkMuted: "#71717A",
        barBase: "#18181B",
        barIdle: "#DCDCE2",
        track: "#ECECF0",
        accent: "#0071E3",
        tickOn: "#18181B",
        tickOff: "#DCDCE2",
      };

  const fontMono =
    "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Monaco, Consolas, monospace";

  // 52-week Instruments telemetry trace geometry
  const chartX = 28;
  const chartTop = 64;
  const chartBottom = 148;
  const chartH = chartBottom - chartTop; // 84px
  const chartW = 766; // leaves right room x=798..832 for scale ticks
  const step = chartW / 52;
  const barW = 7.5;

  const counts = metrics.weeks.map((w) => w.count);
  const maxWeek = Math.max(1, ...counts);
  const peakIdx = counts.lastIndexOf(Math.max(...counts));
  const activeWeeks = counts.filter((c) => c > 0).length;
  const hasTrace = Math.max(...counts) > 0;

  const midScale = Math.round(maxWeek / 2);

  const barsMarkup = metrics.weeks
    .map((w, idx) => {
      const x = chartX + idx * step;
      if (w.count <= 0) {
        return `<rect x="${x.toFixed(1)}" y="${(chartBottom - 2).toFixed(1)}" width="${barW}" height="2" rx="1" fill="${p.barIdle}"/>`;
      }
      const ratio = w.count / maxWeek;
      const h = Math.max(4, ratio * chartH);
      const y = chartBottom - h;
      const isPeak = idx === peakIdx && hasTrace;
      const fill = isPeak ? p.accent : p.barBase;
      const opacity = isPeak ? "1" : (0.28 + ratio * 0.64).toFixed(2);
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW}" height="${h.toFixed(1)}" rx="2" fill="${fill}" fill-opacity="${opacity}"/>`;
    })
    .join("\n    ");

  // Subtle peak callout positioned safely inside chart bounds
  let peakAnnotation = "";
  if (hasTrace) {
    const px = chartX + peakIdx * step + barW / 2;
    const anchor = px > 730 ? "end" : px < 90 ? "start" : "middle";
    const clampedX = Math.max(chartX, Math.min(790, px));
    peakAnnotation = `<text x="${clampedX.toFixed(1)}" y="${chartTop - 7}" text-anchor="${anchor}" font-family="${fontMono}" font-size="9.5" font-weight="600" fill="${p.accent}">MAX ${formatNumber(maxWeek)}/SEM</text>`;
  }

  const monthLabels = buildMonthLabels(metrics.weeks, chartX, step)
    .map(
      (m) =>
        `<text x="${m.x.toFixed(1)}" y="164" font-family="${fontMono}" font-size="9" font-weight="500" letter-spacing="0.6" fill="${p.inkMuted}">${m.label}</text>`
    )
    .join("\n    ");

  // Merge rate precision 10-tick meter
  const mergePct =
    metrics.totalPRs > 0
      ? Math.round((metrics.mergedPRs / metrics.totalPRs) * 100)
      : null;
  const mergeDisplay = mergePct !== null ? `${mergePct}%` : "--";
  const litTicks = mergePct !== null ? Math.round(mergePct / 10) : 0;

  const mergeTicksMarkup = Array.from({ length: 10 }, (_, i) => {
    const tx = 28 + i * 11;
    const isLit = i < litTicks;
    return `<rect x="${tx}" y="286" width="7" height="4" rx="1.2" fill="${isLit ? p.tickOn : p.tickOff}"/>`;
  }).join("");

  // Monochrome calibrated language meters (top 4)
  const langOpacities = ["0.95", "0.62", "0.42", "0.28"];
  const langBarX = 564;
  const langBarW = 204;

  const langsMarkup =
    metrics.languages.length > 0
      ? metrics.languages
          .map((lang, idx) => {
            const y = 216 + idx * 23;
            const fillW = Math.max(3, (lang.pct / 100) * langBarW);
            const op = langOpacities[idx] || "0.25";
            return `
    <text x="462" y="${y}" font-family="${fontMono}" font-size="11" font-weight="600" fill="${p.ink}">${escapeXml(lang.name)}</text>
    <rect x="${langBarX}" y="${y - 6.5}" width="${langBarW}" height="5" rx="2.5" fill="${p.track}"/>
    <rect x="${langBarX}" y="${y - 6.5}" width="${fillW.toFixed(1)}" height="5" rx="2.5" fill="${p.barBase}" fill-opacity="${op}"/>
    <text x="832" y="${y}" text-anchor="end" font-family="${fontMono}" font-size="10.5" font-weight="500" fill="${p.inkSecondary}">${escapeXml(lang.labelPct)}</text>`;
          })
          .join("")
      : `<text x="462" y="220" font-family="${fontMono}" font-size="11" fill="${p.inkMuted}">Sin datos de lenguajes</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 310" width="860" height="310" role="img" aria-labelledby="metrics-title metrics-desc">
  <title id="metrics-title">Telemetría de GitHub — @${escapeXml(metrics.username)}</title>
  <desc id="metrics-desc">Commits últimos 12 meses: ${metrics.commits}, Pull Requests: ${metrics.totalPRs}, Tasa de merge: ${mergeDisplay}, Repositorios: ${metrics.reposCount}, Semanas activas: ${activeWeeks} de 52.</desc>

  <!-- Crisp hardware instrument frame -->
  <rect x="0.5" y="0.5" width="859" height="309" rx="12" fill="${p.bg}" stroke="${p.border}" stroke-width="1"/>

  <!-- Instrument header -->
  <text x="28" y="27" font-family="${fontMono}" font-size="10" font-weight="600" letter-spacing="1.2" fill="${p.inkSecondary}">ACTIVIDAD / 52 SEMANAS</text>
  <text x="832" y="27" text-anchor="end" font-family="${fontMono}" font-size="9.5" font-weight="500" letter-spacing="0.8" fill="${p.inkMuted}">ACTUALIZADO ${escapeXml(formatDateEsUpper(metrics.updatedAt))}</text>

  <line x1="28" y1="40" x2="832" y2="40" stroke="${p.hairline}" stroke-width="1"/>

  <!-- Calibrated horizontal scale lines -->
  <line x1="${chartX}" y1="${chartTop}" x2="${chartX + chartW}" y2="${chartTop}" stroke="${p.gridline}" stroke-width="1"/>
  <line x1="${chartX}" y1="${chartTop + chartH / 2}" x2="${chartX + chartW}" y2="${chartTop + chartH / 2}" stroke="${p.gridline}" stroke-width="1"/>
  <line x1="${chartX}" y1="${chartBottom}" x2="${chartX + chartW}" y2="${chartBottom}" stroke="${p.hairline}" stroke-width="1"/>

  <!-- Right-aligned scale ticks -->
  <text x="832" y="${chartTop + 3}" text-anchor="end" font-family="${fontMono}" font-size="9" fill="${p.inkMuted}">${formatNumber(maxWeek)}</text>
  <text x="832" y="${chartTop + chartH / 2 + 3}" text-anchor="end" font-family="${fontMono}" font-size="9" fill="${p.inkMuted}">${formatNumber(midScale)}</text>
  <text x="832" y="${chartBottom + 3}" text-anchor="end" font-family="${fontMono}" font-size="9" fill="${p.inkMuted}">0</text>

  <!-- Peak annotation -->
  ${peakAnnotation}

  <!-- 52-week precision bars -->
  <g>
    ${barsMarkup}
  </g>

  <!-- Month baseline labels -->
  <g>
    ${monthLabels}
  </g>

  <line x1="28" y1="178" x2="832" y2="178" stroke="${p.hairline}" stroke-width="1"/>

  <!-- Lower spec grid: Left (Metrics) | Right (Languages) -->
  <line x1="438" y1="190" x2="438" y2="294" stroke="${p.hairline}" stroke-width="1"/>

  <!-- Row 1 Left: Commits & PRs -->
  <text x="28" y="198" font-family="${fontMono}" font-size="9.5" font-weight="500" letter-spacing="0.8" fill="${p.inkMuted}">COMMITS (12M)</text>
  <text x="28" y="226" font-family="${fontMono}" font-size="24" font-weight="700" letter-spacing="-0.8" fill="${p.ink}">${escapeXml(formatNumber(metrics.commits))}</text>

  <text x="234" y="198" font-family="${fontMono}" font-size="9.5" font-weight="500" letter-spacing="0.8" fill="${p.inkMuted}">PULL REQUESTS</text>
  <text x="234" y="226" font-family="${fontMono}" font-size="24" font-weight="700" letter-spacing="-0.8" fill="${p.ink}">${escapeXml(formatNumber(metrics.totalPRs))}</text>

  <!-- Row 2 Left: PR Merge Rate & Repos / Active Weeks -->
  <text x="28" y="254" font-family="${fontMono}" font-size="9.5" font-weight="500" letter-spacing="0.8" fill="${p.inkMuted}">TASA DE MERGE</text>
  <text x="28" y="278" font-family="${fontMono}" font-size="20" font-weight="700" letter-spacing="-0.6" fill="${p.ink}">${escapeXml(mergeDisplay)}</text>
  <text x="86" y="278" font-family="${fontMono}" font-size="10.5" font-weight="400" fill="${p.inkMuted}">${metrics.totalPRs > 0 ? `${formatNumber(metrics.mergedPRs)}/${formatNumber(metrics.totalPRs)}` : "SIN PRS"}</text>
  ${mergeTicksMarkup}

  <text x="234" y="254" font-family="${fontMono}" font-size="9.5" font-weight="500" letter-spacing="0.8" fill="${p.inkMuted}">REPOSITORIOS</text>
  <text x="234" y="278" font-family="${fontMono}" font-size="20" font-weight="700" letter-spacing="-0.6" fill="${p.ink}">${escapeXml(formatNumber(metrics.reposCount))}</text>
  <text x="234" y="294" font-family="${fontMono}" font-size="9.5" font-weight="400" fill="${p.inkMuted}">${activeWeeks}/52 SEMANAS ACTIVAS</text>

  <!-- Right spec panel: Calibrated monochrome language meters -->
  <text x="462" y="198" font-family="${fontMono}" font-size="9.5" font-weight="500" letter-spacing="0.8" fill="${p.inkMuted}">LENGUAJES</text>
  <text x="832" y="198" text-anchor="end" font-family="${fontMono}" font-size="9" font-weight="400" letter-spacing="0.6" fill="${p.inkMuted}">REPOS PROPIOS</text>
  ${langsMarkup}
</svg>
`;
}

async function main() {
  const metrics = TOKEN
    ? await fetchViaGraphQL(USERNAME, TOKEN)
    : await fetchViaPublicREST(USERNAME);

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(
    resolve(OUT_DIR, "metrics-light.svg"),
    renderSvg(metrics, "light"),
    "utf8"
  );
  writeFileSync(
    resolve(OUT_DIR, "metrics-dark.svg"),
    renderSvg(metrics, "dark"),
    "utf8"
  );

  const activeWeeks = metrics.weeks.filter((w) => w.count > 0).length;
  const maxWeek = Math.max(...metrics.weeks.map((w) => w.count));
  console.log(
    `Generated Instruments SVG for @${metrics.username}: commits=${metrics.commits}, PRs=${metrics.totalPRs} (merged=${metrics.mergedPRs}), repos=${metrics.reposCount}, activeWeeks=${activeWeeks}/52, maxWeek=${maxWeek}, langs=${metrics.languages.map((l) => `${l.name}:${l.labelPct}`).join(", ")}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
