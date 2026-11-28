// PortWatch's own scoring model, mirrored from the site so the launcher shows
// the same number and the same order the race does.
//
// Source: https://portwatch-vi.xyz/assets/js/scoring.js
// A project's score is "how close is it to playing GTA VI on PC, start to
// finish", 0-100. Getting in is a ladder (each step needs the one before, and it
// ends at Playable = 50%). Playing well is four tracks side by side (story,
// rendering, performance, stability) that fill the other 50% once Playable.
//
// This file is dependency-free on purpose: the server imports it and the page
// loads it, so there is one model, not two.

export const MILESTONES = [
  { key: "groundwork", label: "Groundwork", at: 0 },
  { key: "loads", label: "Exe runs", at: 10 },
  { key: "boots", label: "First frame", at: 20 },
  { key: "menu", label: "Main menu", at: 30 },
  { key: "world", label: "In the world", at: 40 },
  { key: "playable", label: "Playable", at: 50 },
  { key: "complete", label: "Complete", at: 100 }
];

// Past Playable: four tracks, each 0 to 1, that together fill 50 to 100%.
export const TRACKS = [
  { key: "story", label: "Story progress", weight: 0.35 },
  { key: "render", label: "Rendering", weight: 0.25 },
  { key: "perf", label: "Performance", weight: 0.2 },
  { key: "stability", label: "Stability", weight: 0.2 }
];

// Groundwork parts and their share of the first 10%.
export const GROUNDWORK = [
  { key: "loader", weight: 0.2 },
  { key: "shaders", weight: 0.28 },
  { key: "graphics", weight: 0.32 },
  { key: "proven", weight: 0.2 }
];

export const STABILITY = {
  unknown: { label: "Unknown", value: 0 },
  constant: { label: "Crashes constantly", value: 0 },
  often: { label: "Crashes often", value: 0.25 },
  sometimes: { label: "Crashes sometimes", value: 0.55 },
  rarely: { label: "Rarely crashes", value: 0.8 },
  stable: { label: "Stable", value: 1 }
};

const LADDER = ["loads", "boots", "menu", "world", "playable"];
const TICK = Object.fromEntries(MILESTONES.map((m) => [m.key, m.at]));

const clamp01 = (v) => (Number.isFinite(+v) ? Math.min(1, Math.max(0, +v)) : 0);

export function ladderValue(v) {
  if (v === true) return 1;
  if (v === false || v == null) return 0;
  return clamp01(v);
}

export function groundworkFraction(gw) {
  return GROUNDWORK.reduce((sum, g) => sum + g.weight * clamp01(gw?.[g.key]), 0);
}

export function trackValues(gta = {}) {
  return {
    story: clamp01(gta.story),
    render: clamp01(gta.render),
    perf: clamp01((+gta.fps || 0) / 30),
    stability:
      typeof gta.stability === "number"
        ? clamp01(gta.stability)
        : (STABILITY[gta.stability] || STABILITY.unknown).value
  };
}

// The label to show for a stored stability value: the label itself, or for a
// number the nearest label (a tie goes to the steadier one).
export function stabilityKey(v) {
  if (typeof v !== "number") return STABILITY[v] ? v : "unknown";
  let best = "constant";
  for (const [key, s] of Object.entries(STABILITY)) {
    if (key === "unknown") continue;
    if (Math.abs(s.value - v) <= Math.abs(STABILITY[best].value - v) + 1e-9) best = key;
  }
  return best;
}

export function scoreEffort(effort) {
  const gw = groundworkFraction(effort.groundwork);
  const gta = effort.gta || {};
  let score = TICK.loads * gw;
  let reached = "groundwork";
  let prevTick = score;

  for (const key of LADDER) {
    const v = ladderValue(gta[key]);
    if (v >= 1) {
      score = TICK[key];
      prevTick = score;
      reached = key;
      continue;
    }
    if (v > 0) score = Math.max(score, prevTick + v * (TICK[key] - prevTick));
    break;
  }

  // The tracks only count once a build is Playable.
  const tracks = trackValues(gta);
  const quality = TRACKS.reduce((sum, tr) => sum + tr.weight * tracks[tr.key], 0);
  if (reached === "playable") {
    score = TICK.playable + quality * (TICK.complete - TICK.playable);
    if (quality >= 1) reached = "complete";
  }

  // An owner's call the ladder cannot express: the score is set by hand.
  if (Number.isFinite(effort.manualScore)) score = Math.min(100, Math.max(0, effort.manualScore));

  return {
    score: Math.round(score * 10) / 10,
    groundwork: gw,
    reached,
    reachedLabel: MILESTONES.find((m) => m.key === reached).label,
    tracks,
    playable: reached === "playable" || reached === "complete"
  };
}

// Equal scores rank the effort with more GitHub stars first.
export const byStars = (a, b) => (b.stats?.stars || 0) - (a.stats?.stars || 0);

// A private build has no public code, so the race lists it without a rank.
export const isPrivateBuild = (e) => !(typeof e.repo === "string" && e.repo.includes("/"));

// Nuked efforts leave the headline unless the owner kept the progress made.
export const countsInHeadline = (e) => !e.nuked || e.nuked.keepScore === true;
