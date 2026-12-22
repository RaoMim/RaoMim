// Builds generated/stats-dark.svg and generated/stats-light.svg from the GitHub GraphQL API.
// Needs STATS_TOKEN: a token of the profile owner with `repo` + `read:user`, otherwise private
// repos and private contributions are invisible and the card shows public-only numbers.
// Prints only aggregates: no private repository name ever reaches the SVG.
import { mkdirSync, writeFileSync } from "node:fs";

const token = process.env.STATS_TOKEN;
if (!token) throw new Error("STATS_TOKEN is not set");

async function queryGitHubGraphQL(query, variables = {}) {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-stats-card" },
    body: JSON.stringify({ query, variables }),
  });
  const body = await response.json();
  if (!response.ok || body.errors) throw new Error(`GraphQL failed: ${response.status} ${JSON.stringify(body.errors ?? body)}`);
  return body.data;
}

async function fetchViewerProfile() {
  const data = await queryGitHubGraphQL(`{ viewer { login name createdAt } }`);
  return data.viewer;
}

// contributionsCollection accepts at most one year per call, so walk year by year since signup.
async function fetchContributionsForAllYears(createdAt) {
  const yearlyTotals = [];
  const allDays = [];
  let windowStart = new Date(createdAt);
  const now = new Date();
  while (windowStart < now) {
    const windowEnd = new Date(Math.min(now.getTime(), windowStart.getTime() + 365 * 86400000));
    const data = await queryGitHubGraphQL(
      `query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
        totalCommitContributions totalPullRequestContributions totalIssueContributions
        totalPullRequestReviewContributions restrictedContributionsCount
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } } } } }`,
      { from: windowStart.toISOString(), to: windowEnd.toISOString() },
    );
    const collection = data.viewer.contributionsCollection;
    yearlyTotals.push(collection);
    for (const week of collection.contributionCalendar.weeks) allDays.push(...week.contributionDays);
    windowStart = windowEnd;
  }
  return { yearlyTotals, allDays };
}

async function fetchAllAccessibleRepositories() {
  const repositories = new Map();
  let cursor = null;
  do {
    const data = await queryGitHubGraphQL(
      `query($cursor: String) { viewer { repositories(first: 100, after: $cursor,
        ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], isFork: false) {
        pageInfo { hasNextPage endCursor }
        nodes { id isPrivate stargazerCount
          languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } } } } } }`,
      { cursor },
    );
    const page = data.viewer.repositories;
    for (const repository of page.nodes) repositories.set(repository.id, repository);
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return [...repositories.values()];
}

function computeStreaks(allDays) {
  const countByDate = new Map();
  for (const day of allDays) countByDate.set(day.date, (countByDate.get(day.date) ?? 0) + day.contributionCount);
  const dates = [...countByDate.keys()].sort();
  let longestStreak = 0;
  let runningStreak = 0;
  for (const date of dates) {
    runningStreak = countByDate.get(date) > 0 ? runningStreak + 1 : 0;
    longestStreak = Math.max(longestStreak, runningStreak);
  }
  // Today with zero contributions does not break the current streak yet: the day is not over.
  let currentStreak = 0;
  let index = dates.length - 1;
  if (index >= 0 && countByDate.get(dates[index]) === 0) index -= 1;
  while (index >= 0 && countByDate.get(dates[index]) > 0) { currentStreak += 1; index -= 1; }
  return { currentStreak, longestStreak };
}

function aggregateLanguagesBySize(repositories, topCount) {
  const sizeByLanguage = new Map();
  for (const repository of repositories) {
    for (const edge of repository.languages.edges) {
      const entry = sizeByLanguage.get(edge.node.name) ?? { name: edge.node.name, color: edge.node.color ?? "#8b949e", size: 0 };
      entry.size += edge.size;
      sizeByLanguage.set(edge.node.name, entry);
    }
  }
  const sorted = [...sizeByLanguage.values()].sort((a, b) => b.size - a.size);
  const totalSize = sorted.reduce((sum, entry) => sum + entry.size, 0) || 1;
  return sorted.slice(0, topCount).map((entry) => ({ ...entry, percent: (entry.size / totalSize) * 100 }));
}

const formatNumber = (value) => value.toLocaleString("en-US");
const escapeXml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

const cardThemes = {
  dark: { background: "#0d1117", border: "#30363d", title: "#58a6ff", label: "#c9d1d9", value: "#ffffff", muted: "#8b949e", track: "#21262d" },
  light: { background: "#ffffff", border: "#d0d7de", title: "#0969da", label: "#24292f", value: "#1f2328", muted: "#57606a", track: "#eaeef2" },
};

function renderStatsCardSvg(stats, languages, theme) {
  const colors = cardThemes[theme];
  const width = 820;
  const height = 250;
  // With the owner's own `repo` token GitHub itemises private work, so the per-type rows are real.
  // With a weaker token it returns private work only as restrictedContributionsCount: then that
  // lump gets its own row instead of reading as zero commits.
  const statRows = [
    ["Total contributions", stats.totalContributions],
    ["Commits", stats.totalCommits],
    ["Pull requests", stats.totalPullRequests],
    ["Code reviews", stats.totalReviews],
    ...(stats.restrictedContributions > 0 ? [["Private, not itemised", stats.restrictedContributions]] : []),
    ["Repositories worked on", `${formatNumber(stats.repositoryCount)} (${formatNumber(stats.privateRepositoryCount)} private)`],
    ["Current / longest streak", `${stats.currentStreak} / ${stats.longestStreak} days`],
  ];
  const statsMarkup = statRows.map(([label, value], row) => {
    const y = 70 + row * 24;
    const shown = typeof value === "number" ? formatNumber(value) : value;
    return `<text x="25" y="${y}" class="label">${escapeXml(label)}</text><text x="330" y="${y}" class="value" text-anchor="end">${escapeXml(shown)}</text>`;
  }).join("");

  const barX = 380;
  const barWidth = 415;
  let offset = 0;
  const barSegments = languages.map((language) => {
    const segmentWidth = (language.percent / 100) * barWidth;
    const segment = `<rect x="${barX + offset}" y="62" width="${segmentWidth.toFixed(2)}" height="10" fill="${language.color}"/>`;
    offset += segmentWidth;
    return segment;
  }).join("");
  const languageLegend = languages.map((language, index) => {
    const column = index % 2;
    const row = Math.floor(index / 2);
    const x = barX + column * 210;
    const y = 100 + row * 24;
    return `<circle cx="${x + 6}" cy="${y - 4}" r="5" fill="${language.color}"/><text x="${x + 18}" y="${y}" class="label">${escapeXml(language.name)} <tspan class="muted">${language.percent.toFixed(1)}%</tspan></text>`;
  }).join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<style>
text { font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
.title { font-size: 18px; font-weight: 600; fill: ${colors.title}; }
.label { font-size: 14px; fill: ${colors.label}; }
.value { font-size: 14px; font-weight: 700; fill: ${colors.value}; }
.muted { font-size: 12px; fill: ${colors.muted}; }
</style>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="8" fill="${colors.background}" stroke="${colors.border}"/>
<text x="25" y="36" class="title">${escapeXml(stats.displayName)}'s GitHub activity</text>
<text x="${barX}" y="36" class="title">Most used languages</text>
${statsMarkup}
<clipPath id="languageBarClip"><rect x="${barX}" y="62" width="${barWidth}" height="10" rx="5"/></clipPath>
<rect x="${barX}" y="62" width="${barWidth}" height="10" rx="5" fill="${colors.track}"/>
<g clip-path="url(#languageBarClip)">${barSegments}</g>
${languageLegend}
<text x="${width - 25}" y="${height - 14}" class="muted" text-anchor="end">Private repositories included · since ${stats.sinceYear} · updated ${stats.updatedOn}</text>
</svg>
`;
}

const viewer = await fetchViewerProfile();
const { yearlyTotals, allDays } = await fetchContributionsForAllYears(viewer.createdAt);
const repositories = await fetchAllAccessibleRepositories();
const sumOf = (field) => yearlyTotals.reduce((sum, year) => sum + year[field], 0);
const stats = {
  displayName: viewer.name || viewer.login,
  totalContributions: yearlyTotals.reduce((sum, year) => sum + year.contributionCalendar.totalContributions, 0),
  totalCommits: sumOf("totalCommitContributions"),
  totalPullRequests: sumOf("totalPullRequestContributions"),
  totalReviews: sumOf("totalPullRequestReviewContributions"),
  restrictedContributions: sumOf("restrictedContributionsCount"),
  repositoryCount: repositories.length,
  privateRepositoryCount: repositories.filter((repository) => repository.isPrivate).length,
  ...computeStreaks(allDays),
  sinceYear: viewer.createdAt.slice(0, 4),
  updatedOn: new Date().toISOString().slice(0, 10),
};
const languages = aggregateLanguagesBySize(repositories, 8);

mkdirSync("generated", { recursive: true });
for (const theme of Object.keys(cardThemes)) writeFileSync(`generated/stats-${theme}.svg`, renderStatsCardSvg(stats, languages, theme));
console.log(JSON.stringify({ ...stats, languages: languages.map((l) => `${l.name} ${l.percent.toFixed(1)}%`) }, null, 1));
